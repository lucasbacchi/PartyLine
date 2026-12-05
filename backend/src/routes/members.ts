import { Router, type Request, type Response } from "express";
import type { QueryDocumentSnapshot } from "firebase-admin/firestore";
import type { UserRecord } from "firebase-admin/auth";
import { auth, db, type TenantRole } from "../firebase.js";
import {
    getTenantIdParam,
    getUidParam,
    parseRole,
    requireTenantAdmin,
    requireTenantMember,
    ROLE_RANK
} from "../middleware/tenantAuth.js";
import { writeRateLimit } from "../middleware/rateLimit.js";
import { normalizePhoneNumber } from "../utils/phone.js";
import { recordAuditLog } from "../auditLog.js";
import { computeMemberPhoneVerified, computeMemberSmsOptInStatus, sendMemberOptInSms } from "../smsProxy.js";

const router = Router({ mergeParams: true });

function contactDocId(tenantId: string, phone: string): string {
    return `${tenantId}__${phone.replace(/[^+\d]/g, "")}`;
}

async function enrichMemberRecord(
    tenantId: string,
    uid: string,
    memberData: Record<string, unknown>
): Promise<Record<string, unknown>> {
    const [authUser, userDoc] = await Promise.all([
        auth.getUser(uid).catch(() => null),
        db
            .collection("users")
            .doc(uid)
            .get()
            .catch(() => null)
    ]);
    const userData = userDoc?.exists ? userDoc.data()! : null;

    const rawPhone =
        (typeof memberData.phoneNumber === "string" && memberData.phoneNumber.trim()) ||
        (typeof userData?.phoneNumber === "string" && userData.phoneNumber.trim()) ||
        authUser?.phoneNumber ||
        "";
    const normalizedPhone = rawPhone ? (normalizePhoneNumber(rawPhone) ?? rawPhone) : "";

    let smsContactData: Record<string, unknown> | null = null;
    if (normalizedPhone) {
        const smsSnap = await db
            .collection("sms_contacts")
            .doc(contactDocId(tenantId, normalizedPhone))
            .get()
            .catch(() => null);
        smsContactData = smsSnap?.exists ? smsSnap.data()! : null;
    }

    const providers = authUser ? authUser.providerData.map((p) => p.providerId).filter(Boolean) : [];
    const googleLinked = providers.includes("google.com");
    const emailVerified = Boolean(authUser?.emailVerified);
    const phoneVerified = computeMemberPhoneVerified({
        normalizedPhone: normalizedPhone || null,
        memberData,
        userData,
        authUser,
        smsContactData
    });
    const smsOptInStatus = computeMemberSmsOptInStatus(smsContactData, phoneVerified);

    return {
        uid,
        ...memberData,
        phoneNumber: normalizedPhone,
        notes: typeof memberData.notes === "string" ? memberData.notes : "",
        hasAccount: Boolean(authUser),
        emailVerified,
        phoneVerified,
        googleLinked,
        providers,
        smsOptInStatus
    };
}

// GET /tenants/:tenantId/members - List members enriched with Auth & SMS verification status
router.get("/", requireTenantMember, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const snapshot = await db.collection("tenants").doc(tenantId).collection("members").get();

        const activeDocs = snapshot.docs.filter((doc: QueryDocumentSnapshot) => !doc.data().isDeleted);
        const members = await Promise.all(
            activeDocs.map((doc: QueryDocumentSnapshot) => enrichMemberRecord(tenantId, doc.id, doc.data()))
        );

        res.json({ members });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to list members." });
    }
});

// POST /tenants/:tenantId/members - Add member directly (admin/owner)
router.post("/", requireTenantAdmin, writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const {
            email,
            displayName,
            phoneNumber,
            role,
            password,
            uid: providedUid,
            notes,
            sendOptInInvite
        } = req.body ?? {};

        const actorRole = (res.locals.tenantRole as TenantRole) ?? "member";
        const cleanRole = parseRole(role ?? "member");
        if (ROLE_RANK[cleanRole] > ROLE_RANK[actorRole]) {
            res.status(403).json({ error: "You cannot assign a role higher than your own." });
            return;
        }
        const cleanEmail = typeof email === "string" ? email.trim().toLowerCase() : undefined;
        const cleanName = typeof displayName === "string" ? displayName.trim().slice(0, 100) : undefined;
        const cleanNotes = typeof notes === "string" ? notes.trim().slice(0, 2000) : "";
        const rawPhone = typeof phoneNumber === "string" ? phoneNumber.trim() : "";
        const cleanPhone = rawPhone ? normalizePhoneNumber(rawPhone) : undefined;
        if (rawPhone && !cleanPhone) {
            res.status(400).json({ error: "Please enter a valid phone number (e.g. (978) 555-0142 or +19785550142)." });
            return;
        }

        let targetUid = providedUid as string | undefined;
        let authUser: UserRecord | null = null;
        let createdBrandNewAuth = false;

        // 1. Resolve or create user in Firebase Auth (never pre-verify an admin-typed phone number)
        if (targetUid) {
            authUser = await auth.getUser(targetUid).catch(() => null);
        } else if (cleanEmail) {
            authUser = await auth.getUserByEmail(cleanEmail).catch(() => null);
            if (authUser) {
                targetUid = authUser.uid;
            } else {
                const createdUser = await auth.createUser({
                    email: cleanEmail,
                    displayName: cleanName,
                    password: password || undefined
                });
                targetUid = createdUser.uid;
                authUser = createdUser;
                createdBrandNewAuth = true;
            }
        } else if (cleanPhone) {
            authUser = await auth.getUserByPhoneNumber(cleanPhone).catch(() => null);
            if (authUser) {
                targetUid = authUser.uid;
            } else {
                const createdUser = await auth.createUser({
                    displayName: cleanName
                });
                targetUid = createdUser.uid;
                authUser = createdUser;
                createdBrandNewAuth = true;
            }
        } else {
            res.status(400).json({ error: "Email or phone number is required to add a member." });
            return;
        }

        if (!targetUid) {
            res.status(400).json({ error: "Unable to resolve user ID for member." });
            return;
        }

        const userDocRef = db.collection("users").doc(targetUid);
        const existingUserDoc = await userDocRef.get();
        const existingUserData = existingUserDoc.exists ? existingUserDoc.data()! : {};

        const finalPhone = cleanPhone ?? authUser?.phoneNumber ?? (existingUserData.phoneNumber as string) ?? "";
        const isExistingVerifiedPhone = Boolean(
            !createdBrandNewAuth &&
            finalPhone &&
            (existingUserData.phoneVerified === true ||
                (authUser?.phoneNumber === finalPhone && existingUserData.phoneVerified !== false))
        );

        const now = new Date();
        const memberData: Record<string, unknown> = {
            uid: targetUid,
            displayName: cleanName ?? authUser?.displayName ?? "Team Member",
            email: cleanEmail ?? authUser?.email?.toLowerCase() ?? "",
            phoneNumber: finalPhone,
            phoneVerified: finalPhone ? isExistingVerifiedPhone : false,
            notes: cleanNotes,
            role: cleanRole,
            active: req.body?.active !== false,
            joinedAt: now,
            updatedAt: now
        };

        const batch = db.batch();

        // 2. Set tenant member record
        const memberRef = db.collection("tenants").doc(tenantId).collection("members").doc(targetUid);
        batch.set(memberRef, memberData);

        // 3. Set user membership record
        const tenantDoc = await db.collection("tenants").doc(tenantId).get();
        const tenantName = tenantDoc.data()?.name ?? "Organization";

        const userMembershipRef = db.collection("users").doc(targetUid).collection("memberships").doc(tenantId);
        batch.set(userMembershipRef, {
            tenantId,
            tenantName,
            role: cleanRole,
            joinedAt: now
        });

        // 4. Ensure base user document exists with complete defaults
        const userDocPayload: Record<string, unknown> = {
            uid: targetUid,
            displayName: existingUserData.displayName || memberData.displayName,
            email: existingUserData.email || memberData.email,
            phoneNumber: existingUserData.phoneNumber || memberData.phoneNumber,
            updatedAt: now
        };
        if (existingUserData.phoneVerified === undefined || createdBrandNewAuth) {
            userDocPayload.phoneVerified = isExistingVerifiedPhone;
        }
        if (!existingUserData.createdAt) {
            userDocPayload.createdAt = authUser?.metadata?.creationTime
                ? new Date(authUser.metadata.creationTime)
                : now;
        }
        if (existingUserData.doNotDisturb === undefined) userDocPayload.doNotDisturb = false;
        if (existingUserData.notifySmsOnMissedCalls === undefined) userDocPayload.notifySmsOnMissedCalls = true;
        if (existingUserData.enableWebCalls === undefined) userDocPayload.enableWebCalls = true;
        if (existingUserData.webStatus === undefined) userDocPayload.webStatus = "offline";

        batch.set(userDocRef, userDocPayload, { merge: true });

        await batch.commit();

        let optInSmsSent = false;
        let optInSmsError: string | null = null;
        if (finalPhone && !isExistingVerifiedPhone && sendOptInInvite !== false) {
            try {
                const inviteResult = await sendMemberOptInSms({
                    tenantId,
                    memberUid: targetUid,
                    memberName: String(memberData.displayName || ""),
                    memberRole: cleanRole,
                    phoneNumber: finalPhone,
                    actorUid: res.locals.user?.uid ?? null
                });
                optInSmsSent = inviteResult.sent;
                if (!inviteResult.sent && inviteResult.reason) {
                    optInSmsError = inviteResult.reason;
                }
            } catch (smsErr) {
                optInSmsError = smsErr instanceof Error ? smsErr.message : "Failed to send opt-in SMS.";
                console.warn("Member opt-in invite SMS failed:", smsErr);
            }
        }

        void recordAuditLog({
            category: "member",
            action: "member.added",
            summary: `Added member ${String(memberData.displayName)} (${cleanRole}) to ${tenantName}`,
            actorUid: res.locals.user?.uid ?? null,
            tenantId,
            tenantName,
            targetId: targetUid,
            metadata: {
                role: cleanRole,
                email: memberData.email,
                phoneNumber: memberData.phoneNumber,
                phoneVerified: isExistingVerifiedPhone,
                optInSmsSent
            }
        });

        const enriched = await enrichMemberRecord(tenantId, targetUid, memberData);
        res.status(201).json({ member: enriched, optInSmsSent, optInSmsError });
    } catch (error) {
        console.error("Failed to add organization member", error);
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to add member." });
    }
});

// POST /tenants/:tenantId/members/:uid/resend-optin - Send/resend initial A2P 10DLC opt-in & sign-in SMS
router.post("/:uid/resend-optin", requireTenantAdmin, writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const uid = getUidParam(req);

        const memberRef = db.collection("tenants").doc(tenantId).collection("members").doc(uid);
        const memberDoc = await memberRef.get();
        if (!memberDoc.exists) {
            res.status(404).json({ error: "Member not found." });
            return;
        }

        const data = memberDoc.data()!;
        const phone = typeof data.phoneNumber === "string" ? data.phoneNumber.trim() : "";
        if (!phone) {
            res.status(400).json({ error: "This team member does not have a phone number saved." });
            return;
        }

        const result = await sendMemberOptInSms({
            tenantId,
            memberUid: uid,
            memberName: typeof data.displayName === "string" ? data.displayName : "",
            memberRole: typeof data.role === "string" ? data.role : "member",
            phoneNumber: phone,
            actorUid: res.locals.user?.uid ?? null
        });

        if (!result.sent) {
            res.status(400).json({ error: result.reason || "Unable to send opt-in SMS." });
            return;
        }

        res.json({ sent: true, sid: result.sid });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to send opt-in SMS." });
    }
});

// GET /tenants/:tenantId/members/:uid - Get single member
router.get("/:uid", requireTenantMember, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const uid = getUidParam(req);

        const memberDoc = await db.collection("tenants").doc(tenantId).collection("members").doc(uid).get();
        if (!memberDoc.exists) {
            res.status(404).json({ error: "Member not found in this organization." });
            return;
        }

        const enriched = await enrichMemberRecord(tenantId, memberDoc.id, memberDoc.data()!);
        res.json({ member: enriched });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to read member." });
    }
});

// PATCH /tenants/:tenantId/members/:uid - Update member details, role, notes, or active status
router.patch("/:uid", requireTenantAdmin, writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const uid = getUidParam(req);
        const { role, active, displayName, phoneNumber, notes } = req.body ?? {};

        const memberRef = db.collection("tenants").doc(tenantId).collection("members").doc(uid);
        const existingDoc = await memberRef.get();

        if (!existingDoc.exists) {
            res.status(404).json({ error: "Member not found." });
            return;
        }

        const existingData = existingDoc.data()!;
        const actorRole = (res.locals.tenantRole as TenantRole) ?? "member";
        const targetCurrentRole = (existingData.role as TenantRole) ?? "member";

        if (ROLE_RANK[targetCurrentRole] > ROLE_RANK[actorRole]) {
            res.status(403).json({ error: "You cannot modify a team member with a higher role than your own." });
            return;
        }

        const updates: Record<string, unknown> = {
            updatedAt: new Date()
        };

        if (role !== undefined) {
            const parsedNewRole = parseRole(role);
            if (ROLE_RANK[parsedNewRole] > ROLE_RANK[actorRole]) {
                res.status(403).json({ error: "You cannot assign a role higher than your own." });
                return;
            }
            if (targetCurrentRole === "owner" && parsedNewRole !== "owner") {
                const ownersSnap = await db
                    .collection("tenants")
                    .doc(tenantId)
                    .collection("members")
                    .where("role", "==", "owner")
                    .get();
                if (ownersSnap.size <= 1) {
                    res.status(400).json({
                        error: "Cannot demote the only owner of this organization. Promote another member first."
                    });
                    return;
                }
            }
            updates.role = parsedNewRole;
        }

        if (active !== undefined) {
            updates.active = Boolean(active);
        }

        if (typeof displayName === "string" && displayName.trim()) {
            updates.displayName = displayName.trim().slice(0, 100);
        }

        if (typeof notes === "string") {
            updates.notes = notes.trim().slice(0, 2000);
        }

        const userDocRef = db.collection("users").doc(uid);
        const [authUser, userDoc] = await Promise.all([
            auth.getUser(uid).catch(() => null),
            userDocRef.get().catch(() => null)
        ]);
        const userDocData = userDoc?.exists ? userDoc.data()! : null;
        const userProfileUpdates: Record<string, unknown> = {};

        if (typeof phoneNumber === "string") {
            const trimmedPhone = phoneNumber.trim();
            const prevNormalized =
                typeof existingData.phoneNumber === "string"
                    ? (normalizePhoneNumber(existingData.phoneNumber) ?? existingData.phoneNumber)
                    : "";

            if (!trimmedPhone) {
                updates.phoneNumber = "";
                updates.phoneVerified = false;
                if (!authUser?.phoneNumber) {
                    userProfileUpdates.phoneNumber = "";
                    userProfileUpdates.phoneVerified = false;
                }
            } else {
                const normalizedPhone = normalizePhoneNumber(trimmedPhone);
                if (!normalizedPhone) {
                    res.status(400).json({ error: "Please enter a valid phone number." });
                    return;
                }
                updates.phoneNumber = normalizedPhone;
                if (normalizedPhone !== prevNormalized) {
                    const matchesVerifiedAuth = Boolean(
                        authUser?.phoneNumber === normalizedPhone && userDocData?.phoneVerified !== false
                    );
                    updates.phoneVerified = matchesVerifiedAuth;
                    if (!authUser?.phoneNumber) {
                        userProfileUpdates.phoneNumber = normalizedPhone;
                        userProfileUpdates.phoneVerified = matchesVerifiedAuth;
                    }
                }
            }
        }

        const batch = db.batch();
        batch.update(memberRef, updates);

        if (Object.keys(userProfileUpdates).length > 0 && (userDoc?.exists || authUser)) {
            const extraInit: Record<string, unknown> = userDoc?.exists
                ? {}
                : {
                      uid,
                      createdAt: authUser?.metadata?.creationTime
                          ? new Date(authUser.metadata.creationTime)
                          : new Date()
                  };
            batch.set(userDocRef, { ...extraInit, ...userProfileUpdates, updatedAt: new Date() }, { merge: true });
        }

        // If role changed, update user's membership reference as well
        if (updates.role) {
            const userMembershipRef = db.collection("users").doc(uid).collection("memberships").doc(tenantId);
            batch.set(userMembershipRef, { role: updates.role }, { merge: true });
        }

        await batch.commit();

        const updated = await memberRef.get();
        void recordAuditLog({
            category: "member",
            action: updates.role ? "member.role_changed" : "member.updated",
            summary: `Updated member ${String(updated.data()?.displayName ?? uid)}`,
            actorUid: res.locals.user?.uid ?? null,
            tenantId,
            targetId: uid,
            metadata: {
                updatedFields: Object.keys(updates).filter((k) => k !== "updatedAt"),
                role: updates.role ?? null
            }
        });
        const enriched = await enrichMemberRecord(tenantId, uid, updated.data() ?? {});
        res.json({ member: enriched });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to update member." });
    }
});

// DELETE /tenants/:tenantId/members/:uid - Remove member or leave
router.delete("/:uid", writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const targetUid = getUidParam(req);
        const requesterUid = res.locals.user.uid;
        const isSystemAdmin = res.locals.user.admin === true;

        const memberRef = db.collection("tenants").doc(tenantId).collection("members").doc(targetUid);
        const memberDoc = await memberRef.get();

        if (!memberDoc.exists) {
            res.status(404).json({ error: "Member not found." });
            return;
        }

        const targetData = memberDoc.data()!;

        // Check if requester is removing self (leaving) OR is an admin/owner with >= target's role
        if (requesterUid !== targetUid && !isSystemAdmin) {
            const requesterDoc = await db
                .collection("tenants")
                .doc(tenantId)
                .collection("members")
                .doc(requesterUid)
                .get();
            const requesterRole = requesterDoc.data()?.role as TenantRole | undefined;
            if (!requesterRole || (requesterRole !== "admin" && requesterRole !== "owner")) {
                res.status(403).json({ error: "Permission denied. Admin access required." });
                return;
            }
            const targetRole = (targetData.role as TenantRole) ?? "member";
            if (ROLE_RANK[targetRole] > ROLE_RANK[requesterRole]) {
                res.status(403).json({ error: "You cannot remove a team member with a higher role than your own." });
                return;
            }
        }

        // Prevent removing the sole owner
        if (targetData.role === "owner") {
            const ownersSnap = await db
                .collection("tenants")
                .doc(tenantId)
                .collection("members")
                .where("role", "==", "owner")
                .get();

            if (ownersSnap.size <= 1) {
                res.status(400).json({
                    error: "Cannot remove the only owner of this organization. Promote another member first."
                });
                return;
            }
        }

        const batch = db.batch();
        batch.delete(memberRef);

        const userMembershipRef = db.collection("users").doc(targetUid).collection("memberships").doc(tenantId);
        batch.delete(userMembershipRef);

        await batch.commit();
        void recordAuditLog({
            category: "member",
            action: requesterUid === targetUid ? "member.left" : "member.removed",
            summary:
                requesterUid === targetUid
                    ? `Member ${String(targetData.displayName ?? targetUid)} left organization`
                    : `Removed member ${String(targetData.displayName ?? targetUid)} from organization`,
            severity: "warning",
            actorUid: requesterUid,
            tenantId,
            targetId: targetUid
        });

        res.status(204).send();
    } catch (error) {
        console.error("Failed to delete member", error);
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to delete member." });
    }
});

export default router;
