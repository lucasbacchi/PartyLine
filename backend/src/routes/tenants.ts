import { Router, type Request, type Response } from "express";
import type { QueryDocumentSnapshot, DocumentSnapshot } from "firebase-admin/firestore";
import { db, auth } from "../firebase.js";
import {
    getTenantIdParam,
    requireTenantAdmin,
    requireTenantMember,
    requireTenantOwner
} from "../middleware/tenantAuth.js";
import { writeRateLimit } from "../middleware/rateLimit.js";
import { normalizePhoneNumber } from "../utils/phone.js";
import { recordAuditLog } from "../auditLog.js";

const router = Router();

interface BatchedOperation {
    ref: FirebaseFirestore.DocumentReference;
    data: Record<string, unknown>;
    merge?: boolean;
}

async function commitBatchedUpdates(operations: BatchedOperation[]): Promise<void> {
    const CHUNK_SIZE = 400;
    for (let i = 0; i < operations.length; i += CHUNK_SIZE) {
        const chunk = operations.slice(i, i + CHUNK_SIZE);
        const batch = db.batch();
        for (const op of chunk) {
            batch.set(op.ref, op.data, { merge: op.merge ?? true });
        }
        await batch.commit();
    }
}

// GET /tenants - List all organizations the user belongs to
router.get("/", async (_req: Request, res: Response) => {
    try {
        const uid = res.locals.user.uid;
        const includeDeleted = _req.query.includeDeleted === "true";

        // If system admin, option to list all tenants or user's tenants
        if (res.locals.user.admin === true && _req.query.all === "true") {
            const allTenantsSnap = await db.collection("tenants").limit(50).get();
            const tenants = allTenantsSnap.docs
                .filter((d: QueryDocumentSnapshot) => includeDeleted || !d.data().isDeleted)
                .map((d: QueryDocumentSnapshot) => ({
                    id: d.id,
                    ...d.data()
                }));
            res.json({ tenants });
            return;
        }

        // Read from user's memberships
        const membershipsSnap = await db.collection("users").doc(uid).collection("memberships").get();
        const activeMemberships = membershipsSnap.docs.filter(
            (d: QueryDocumentSnapshot) => includeDeleted || (!d.data().isDeleted && d.data().status !== "deleted")
        );
        const tenantIds = activeMemberships.map((d: QueryDocumentSnapshot) => d.id);

        if (tenantIds.length === 0) {
            res.json({ tenants: [] });
            return;
        }

        // Fetch corresponding tenant details
        const tenantDocs = await Promise.all(tenantIds.map((id: string) => db.collection("tenants").doc(id).get()));

        const tenants = tenantDocs
            .filter((d: DocumentSnapshot) => d.exists && (includeDeleted || !d.data()?.isDeleted))
            .map((d: DocumentSnapshot) => {
                const membership = activeMemberships.find((m: QueryDocumentSnapshot) => m.id === d.id)?.data();
                return {
                    id: d.id,
                    ...d.data(),
                    userRole: membership?.role ?? "member"
                };
            });

        res.json({ tenants });
    } catch (error) {
        console.error("Failed to list tenants", error);
        res.status(500).json({ error: error instanceof Error ? error.message : "Unable to list organizations." });
    }
});

// POST /tenants - Create a new organization
router.post("/", writeRateLimit, async (req: Request, res: Response) => {
    try {
        const uid = res.locals.user.uid;
        const { name, phoneNumber, settings } = req.body ?? {};

        if (!name || typeof name !== "string" || name.trim().length === 0) {
            res.status(400).json({ error: "Organization name is required." });
            return;
        }

        const trimmedName = name.trim().slice(0, 100);
        const tenantId = `org-${trimmedName
            .toLowerCase()
            .replace(/[^a-z0-9]/g, "-")
            .slice(0, 30)}-${Math.floor(100 + Math.random() * 900)}`;
        const masterInviteCode = `${trimmedName
            .slice(0, 4)
            .toUpperCase()
            .replace(/[^A-Z]/g, "ORG")}-${Math.floor(1000 + Math.random() * 9000)}`;

        interface TenantPhoneNumber {
            id: string;
            number: string;
            label: string;
            isPrimary: boolean;
        }
        const phoneNumbersList: TenantPhoneNumber[] = [];
        if (typeof phoneNumber === "string" && phoneNumber.trim()) {
            const normalizedOrgPhone = normalizePhoneNumber(phoneNumber) ?? phoneNumber.trim();
            phoneNumbersList.push({
                id: `pn-${Date.now()}`,
                number: normalizedOrgPhone,
                label: "Main Rental Line",
                isPrimary: true
            });
        }

        const defaultSettings = {
            routingStrategy: settings?.routingStrategy ?? "sequential",
            ringTimeoutSeconds: Number(settings?.ringTimeoutSeconds ?? 20),
            answerMessage:
                settings?.answerMessage ??
                "Thank you for calling PartyLine. Connecting your call to our on-duty team member...",
            fallbackAction: settings?.fallbackAction ?? "voicemail",
            fallbackPhone: settings?.fallbackPhone ?? "",
            fallbackMemberUid: settings?.fallbackMemberUid ?? "",
            smsAutoReplyEnabled: settings?.smsAutoReplyEnabled !== false,
            smsAutoReplyMessage:
                settings?.smsAutoReplyMessage ??
                "Thank you for reaching out to PartyLine! A host on duty has received your message and will reply shortly.",
            timezone: settings?.timezone ?? "America/New_York",
            enableWebCalls: settings?.enableWebCalls !== false
        };

        const now = new Date();
        const tenantData = {
            id: tenantId,
            name: trimmedName,
            ownerUid: uid,
            inviteCode: masterInviteCode,
            phoneNumbers: phoneNumbersList,
            settings: defaultSettings,
            createdAt: now,
            updatedAt: now
        };

        const batch = db.batch();

        // 1. Create tenant doc
        const tenantRef = db.collection("tenants").doc(tenantId);
        batch.set(tenantRef, tenantData);

        // 2. Fetch user's display details to seed owner member
        const authUser = await auth.getUser(uid).catch(() => null);
        const userDoc = await db.collection("users").doc(uid).get();
        const userData = userDoc.exists ? userDoc.data() : null;

        const memberData = {
            uid,
            displayName: authUser?.displayName ?? userData?.displayName ?? "Admin",
            email: authUser?.email ?? userData?.email ?? "",
            phoneNumber: authUser?.phoneNumber ?? userData?.phoneNumber ?? "",
            role: "owner",
            active: true,
            joinedAt: now,
            updatedAt: now
        };

        // 3. Add creator as owner member in tenant subcollection
        const memberRef = tenantRef.collection("members").doc(uid);
        batch.set(memberRef, memberData);

        // 4. Record membership under user's profile
        const userMembershipRef = db.collection("users").doc(uid).collection("memberships").doc(tenantId);
        batch.set(userMembershipRef, {
            tenantId,
            tenantName: trimmedName,
            role: "owner",
            joinedAt: now
        });

        // 5. Index invite code for easy O(1) lookup
        const inviteIndexRef = db.collection("invites").doc(masterInviteCode);
        batch.set(inviteIndexRef, {
            tenantId,
            tenantName: trimmedName,
            role: "member",
            createdBy: uid,
            status: "active",
            createdAt: now
        });

        await batch.commit();
        void recordAuditLog({
            category: "organization",
            action: "org.created",
            summary: `Created organization "${trimmedName}"`,
            actorUid: uid,
            tenantId,
            tenantName: trimmedName,
            targetId: tenantId
        });

        res.status(201).json({
            tenant: {
                ...tenantData,
                userRole: "owner"
            }
        });
    } catch (error) {
        console.error("Organization creation failed", error);
        res.status(500).json({ error: error instanceof Error ? error.message : "Unable to create organization." });
    }
});

// GET /tenants/:tenantId - Get organization details
router.get("/:tenantId", requireTenantMember, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const tenantDoc = await db.collection("tenants").doc(tenantId).get();

        if (!tenantDoc.exists) {
            res.status(404).json({ error: "Organization not found." });
            return;
        }

        const data = tenantDoc.data() ?? {};
        if (data.isDeleted && req.query.includeDeleted !== "true") {
            res.status(404).json({ error: "Organization has been deleted." });
            return;
        }

        res.json({
            tenant: {
                id: tenantDoc.id,
                ...data,
                userRole: res.locals.tenantRole
            }
        });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to read organization." });
    }
});

// PATCH /tenants/:tenantId - Update organization profile and settings
router.patch("/:tenantId", requireTenantAdmin, writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const { name, settings } = req.body ?? {};

        const updates: Record<string, unknown> = {
            updatedAt: new Date()
        };

        if (typeof name === "string" && name.trim()) {
            updates.name = name.trim().slice(0, 100);
        }

        if (settings && typeof settings === "object") {
            const tenantDoc = await db.collection("tenants").doc(tenantId).get();
            const currentSettings = tenantDoc.data()?.settings ?? {};

            const validFallbackActions = new Set(["voicemail", "member", "forward", "hangup"]);
            let cleanFallbackPhone: string | undefined;
            if (typeof settings.fallbackPhone === "string") {
                const trimmed = settings.fallbackPhone.trim();
                if (!trimmed) {
                    cleanFallbackPhone = "";
                } else {
                    const normalized = normalizePhoneNumber(trimmed);
                    if (!normalized) {
                        res.status(400).json({ error: "Fallback forwarding phone number must be valid." });
                        return;
                    }
                    cleanFallbackPhone = normalized;
                }
            }

            updates.settings = {
                ...currentSettings,
                ...(typeof settings.routingStrategy === "string" && { routingStrategy: settings.routingStrategy }),
                ...(settings.ringTimeoutSeconds !== undefined && {
                    ringTimeoutSeconds: Math.max(10, Math.min(60, Number(settings.ringTimeoutSeconds)))
                }),
                ...(typeof settings.answerMessage === "string" && {
                    answerMessage: settings.answerMessage.trim().slice(0, 1000)
                }),
                ...(typeof settings.fallbackAction === "string" &&
                    validFallbackActions.has(settings.fallbackAction) && {
                        fallbackAction: settings.fallbackAction
                    }),
                ...(cleanFallbackPhone !== undefined && { fallbackPhone: cleanFallbackPhone }),
                ...(typeof settings.fallbackMemberUid === "string" && {
                    fallbackMemberUid: settings.fallbackMemberUid.trim().slice(0, 128)
                }),
                ...(typeof settings.enableWebCalls === "boolean" && { enableWebCalls: settings.enableWebCalls }),
                ...(typeof settings.smsAutoReplyEnabled === "boolean" && {
                    smsAutoReplyEnabled: settings.smsAutoReplyEnabled
                }),
                ...(typeof settings.smsAutoReplyMessage === "string" && {
                    smsAutoReplyMessage: settings.smsAutoReplyMessage.trim().slice(0, 1000)
                }),
                ...(typeof settings.timezone === "string" && { timezone: settings.timezone.trim() })
            };
        }

        await db.collection("tenants").doc(tenantId).update(updates);

        // If organization name changed, update user membership records
        if (updates.name) {
            const membersSnap = await db.collection("tenants").doc(tenantId).collection("members").get();
            const memberUids = membersSnap.docs.map((d: QueryDocumentSnapshot) => d.id);
            const batch = db.batch();
            for (const memberUid of memberUids) {
                const membershipRef = db.collection("users").doc(memberUid).collection("memberships").doc(tenantId);
                batch.set(membershipRef, { tenantName: updates.name }, { merge: true });
            }
            await batch.commit().catch((err: unknown) => console.warn("Failed to propagate tenant name update:", err));
        }

        const updatedDoc = await db.collection("tenants").doc(tenantId).get();
        void recordAuditLog({
            category: "organization",
            action: "org.updated",
            summary: `Updated organization "${String(updatedDoc.data()?.name ?? tenantId)}"`,
            actorUid: res.locals.user?.uid ?? null,
            tenantId,
            tenantName: typeof updatedDoc.data()?.name === "string" ? updatedDoc.data()!.name : null,
            targetId: tenantId,
            metadata: { updatedName: updates.name ?? null, updatedSettings: Boolean(settings) }
        });
        res.json({
            tenant: {
                id: updatedDoc.id,
                ...updatedDoc.data(),
                userRole: res.locals.tenantRole
            }
        });
    } catch (error) {
        console.error("Organization update failed", error);
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to update organization." });
    }
});

// DELETE /tenants/:tenantId - Soft-delete organization and its records (Owner only)
router.delete("/:tenantId", requireTenantOwner, writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const uid = res.locals.user.uid;
        const tenantRef = db.collection("tenants").doc(tenantId);
        const tenantDoc = await tenantRef.get();

        if (!tenantDoc.exists) {
            res.status(404).json({ error: "Organization not found." });
            return;
        }

        const tenantData = tenantDoc.data() ?? {};
        if (tenantData.isDeleted) {
            res.status(400).json({ error: "Organization is already deleted." });
            return;
        }

        const now = new Date();
        const operations: BatchedOperation[] = [];

        // 1. Soft-delete tenant doc
        operations.push({
            ref: tenantRef,
            data: {
                isDeleted: true,
                status: "deleted",
                deletedAt: now,
                deletedBy: uid,
                updatedAt: now
            }
        });

        // 2. Soft-delete members and user memberships
        const membersSnap = await tenantRef.collection("members").get();
        for (const memberDoc of membersSnap.docs) {
            operations.push({
                ref: memberDoc.ref,
                data: {
                    isDeleted: true,
                    status: "deleted",
                    deletedAt: now,
                    updatedAt: now
                }
            });
            const userMembershipRef = db.collection("users").doc(memberDoc.id).collection("memberships").doc(tenantId);
            operations.push({
                ref: userMembershipRef,
                data: {
                    isDeleted: true,
                    status: "deleted",
                    deletedAt: now,
                    updatedAt: now
                }
            });
        }

        // 3. Soft-delete events
        const eventsSnap = await tenantRef.collection("events").get();
        for (const eventDoc of eventsSnap.docs) {
            operations.push({
                ref: eventDoc.ref,
                data: {
                    isDeleted: true,
                    deletedAt: now,
                    updatedAt: now
                }
            });
        }

        // 4. Soft-delete invites in tenant subcollection and global invites index
        const invitesSnap = await tenantRef.collection("invites").get();
        for (const inviteDoc of invitesSnap.docs) {
            operations.push({
                ref: inviteDoc.ref,
                data: {
                    isDeleted: true,
                    status: "deleted",
                    deletedAt: now,
                    updatedAt: now
                }
            });
            const code = inviteDoc.data()?.code;
            if (code && typeof code === "string") {
                operations.push({
                    ref: db.collection("invites").doc(code),
                    data: {
                        isDeleted: true,
                        status: "deleted",
                        deletedAt: now,
                        updatedAt: now
                    }
                });
            }
        }

        if (tenantData.inviteCode && typeof tenantData.inviteCode === "string") {
            operations.push({
                ref: db.collection("invites").doc(tenantData.inviteCode),
                data: {
                    isDeleted: true,
                    status: "deleted",
                    deletedAt: now,
                    updatedAt: now
                }
            });
        }

        // 5. Soft-delete recordings
        const recordingsSnap = await db.collection("recordings").where("tenantId", "==", tenantId).get();
        for (const recordingDoc of recordingsSnap.docs) {
            operations.push({
                ref: recordingDoc.ref,
                data: {
                    isDeleted: true,
                    deletedAt: now,
                    updatedAt: now
                }
            });
        }

        // 6. Soft-delete twilio_events
        const twilioEventsSnap = await db.collection("twilio_events").where("tenantId", "==", tenantId).get();
        for (const eventDoc of twilioEventsSnap.docs) {
            operations.push({
                ref: eventDoc.ref,
                data: {
                    isDeleted: true,
                    deletedAt: now,
                    updatedAt: now
                }
            });
        }

        await commitBatchedUpdates(operations);
        void recordAuditLog({
            category: "organization",
            action: "org.soft_deleted",
            summary: `Soft-deleted organization "${String(tenantData.name ?? tenantId)}"`,
            severity: "warning",
            actorUid: uid,
            tenantId,
            tenantName: typeof tenantData.name === "string" ? tenantData.name : null,
            targetId: tenantId
        });

        res.json({
            success: true,
            message: "Organization and all related records have been soft-deleted successfully.",
            tenantId,
            deletedAt: now.toISOString()
        });
    } catch (error) {
        console.error("Organization soft deletion failed", error);
        res.status(500).json({ error: error instanceof Error ? error.message : "Unable to delete organization." });
    }
});

// POST /tenants/:tenantId/restore - Restore a soft-deleted organization and its records
router.post("/:tenantId/restore", writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const uid = res.locals.user.uid;
        const tenantRef = db.collection("tenants").doc(tenantId);
        const tenantDoc = await tenantRef.get();

        if (!tenantDoc.exists) {
            res.status(404).json({ error: "Organization not found." });
            return;
        }

        const tenantData = tenantDoc.data() ?? {};
        const isOwner = tenantData.ownerUid === uid;
        const isSystemAdmin = res.locals.user?.admin === true;

        if (!isOwner && !isSystemAdmin) {
            res.status(403).json({
                error: "Only the organization owner or system administrator can restore this organization."
            });
            return;
        }

        if (!tenantData.isDeleted) {
            res.status(400).json({ error: "Organization is not deleted." });
            return;
        }

        const now = new Date();
        const operations: BatchedOperation[] = [];

        // 1. Restore tenant doc
        operations.push({
            ref: tenantRef,
            data: {
                isDeleted: false,
                status: "active",
                deletedAt: null,
                deletedBy: null,
                restoredAt: now,
                restoredBy: uid,
                updatedAt: now
            }
        });

        // 2. Restore members and user memberships
        const membersSnap = await tenantRef.collection("members").get();
        for (const memberDoc of membersSnap.docs) {
            operations.push({
                ref: memberDoc.ref,
                data: {
                    isDeleted: false,
                    status: "active",
                    deletedAt: null,
                    updatedAt: now
                }
            });
            const userMembershipRef = db.collection("users").doc(memberDoc.id).collection("memberships").doc(tenantId);
            operations.push({
                ref: userMembershipRef,
                data: {
                    isDeleted: false,
                    status: "active",
                    deletedAt: null,
                    updatedAt: now
                }
            });
        }

        // 3. Restore events
        const eventsSnap = await tenantRef.collection("events").get();
        for (const eventDoc of eventsSnap.docs) {
            operations.push({
                ref: eventDoc.ref,
                data: {
                    isDeleted: false,
                    deletedAt: null,
                    updatedAt: now
                }
            });
        }

        // 4. Restore invites
        const invitesSnap = await tenantRef.collection("invites").get();
        for (const inviteDoc of invitesSnap.docs) {
            operations.push({
                ref: inviteDoc.ref,
                data: {
                    isDeleted: false,
                    status: "active",
                    deletedAt: null,
                    updatedAt: now
                }
            });
            const code = inviteDoc.data()?.code;
            if (code && typeof code === "string") {
                operations.push({
                    ref: db.collection("invites").doc(code),
                    data: {
                        isDeleted: false,
                        status: "active",
                        deletedAt: null,
                        updatedAt: now
                    }
                });
            }
        }

        if (tenantData.inviteCode && typeof tenantData.inviteCode === "string") {
            operations.push({
                ref: db.collection("invites").doc(tenantData.inviteCode),
                data: {
                    isDeleted: false,
                    status: "active",
                    deletedAt: null,
                    updatedAt: now
                }
            });
        }

        // 5. Restore recordings
        const recordingsSnap = await db.collection("recordings").where("tenantId", "==", tenantId).get();
        for (const recordingDoc of recordingsSnap.docs) {
            operations.push({
                ref: recordingDoc.ref,
                data: {
                    isDeleted: false,
                    deletedAt: null,
                    updatedAt: now
                }
            });
        }

        // 6. Restore twilio_events
        const twilioEventsSnap = await db.collection("twilio_events").where("tenantId", "==", tenantId).get();
        for (const eventDoc of twilioEventsSnap.docs) {
            operations.push({
                ref: eventDoc.ref,
                data: {
                    isDeleted: false,
                    deletedAt: null,
                    updatedAt: now
                }
            });
        }

        await commitBatchedUpdates(operations);
        void recordAuditLog({
            category: "organization",
            action: "org.restored",
            summary: `Restored organization "${String(tenantData.name ?? tenantId)}"`,
            actorUid: uid,
            tenantId,
            tenantName: typeof tenantData.name === "string" ? tenantData.name : null,
            targetId: tenantId
        });

        res.json({
            success: true,
            message: "Organization and all related records have been restored successfully.",
            tenantId,
            restoredAt: now.toISOString()
        });
    } catch (error) {
        console.error("Organization restoration failed", error);
        res.status(500).json({ error: error instanceof Error ? error.message : "Unable to restore organization." });
    }
});

export default router;
