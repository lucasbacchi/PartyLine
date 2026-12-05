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

const router = Router({ mergeParams: true });

// GET /tenants/:tenantId/members - List members
router.get("/", requireTenantMember, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const snapshot = await db.collection("tenants").doc(tenantId).collection("members").get();

        const members = snapshot.docs
            .filter((doc: QueryDocumentSnapshot) => !doc.data().isDeleted)
            .map((doc: QueryDocumentSnapshot) => ({
                uid: doc.id,
                ...doc.data()
            }));

        res.json({ members });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to list members." });
    }
});

// POST /tenants/:tenantId/members - Add member directly (admin/owner)
router.post("/", requireTenantAdmin, writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const { email, displayName, phoneNumber, role, password, uid: providedUid } = req.body ?? {};

        const actorRole = (res.locals.tenantRole as TenantRole) ?? "member";
        const cleanRole = parseRole(role ?? "member");
        if (ROLE_RANK[cleanRole] > ROLE_RANK[actorRole]) {
            res.status(403).json({ error: "You cannot assign a role higher than your own." });
            return;
        }
        const cleanEmail = typeof email === "string" ? email.trim().toLowerCase() : undefined;
        const cleanName = typeof displayName === "string" ? displayName.trim().slice(0, 100) : undefined;
        const rawPhone = typeof phoneNumber === "string" ? phoneNumber.trim() : "";
        const cleanPhone = rawPhone ? normalizePhoneNumber(rawPhone) : undefined;
        if (rawPhone && !cleanPhone) {
            res.status(400).json({ error: "Please enter a valid phone number (e.g. (978) 555-0142 or +19785550142)." });
            return;
        }

        let targetUid = providedUid;
        let authUser: UserRecord | null = null;

        // 1. Resolve or create user in Firebase Auth
        if (targetUid) {
            authUser = await auth.getUser(targetUid).catch(() => null);
        } else if (cleanEmail) {
            authUser = await auth.getUserByEmail(cleanEmail).catch(() => null);
            if (authUser) {
                targetUid = authUser.uid;
            } else {
                // Create user in Firebase Auth
                const createdUser = await auth.createUser({
                    email: cleanEmail,
                    displayName: cleanName,
                    phoneNumber: cleanPhone || undefined,
                    password: password || undefined
                });
                targetUid = createdUser.uid;
                authUser = createdUser;
            }
        } else if (cleanPhone) {
            authUser = await auth.getUserByPhoneNumber(cleanPhone).catch(() => null);
            if (authUser) {
                targetUid = authUser.uid;
            } else {
                const createdUser = await auth.createUser({
                    phoneNumber: cleanPhone,
                    displayName: cleanName
                });
                targetUid = createdUser.uid;
                authUser = createdUser;
            }
        } else {
            res.status(400).json({ error: "Email or phone number is required to add a member." });
            return;
        }

        const now = new Date();
        const memberData = {
            uid: targetUid,
            displayName: cleanName ?? authUser?.displayName ?? "Team Member",
            email: cleanEmail ?? authUser?.email ?? "",
            phoneNumber: cleanPhone ?? authUser?.phoneNumber ?? "",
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
        const userDocRef = db.collection("users").doc(targetUid);
        const existingUserDoc = await userDocRef.get();
        const existingUserData = existingUserDoc.exists ? existingUserDoc.data()! : {};
        const userDocPayload: Record<string, unknown> = {
            uid: targetUid,
            displayName: memberData.displayName,
            email: memberData.email,
            phoneNumber: memberData.phoneNumber,
            updatedAt: now
        };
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
        void recordAuditLog({
            category: "member",
            action: "member.added",
            summary: `Added member ${memberData.displayName} (${cleanRole}) to ${tenantName}`,
            actorUid: res.locals.user?.uid ?? null,
            tenantId,
            tenantName,
            targetId: targetUid,
            metadata: { role: cleanRole, email: memberData.email, phoneNumber: memberData.phoneNumber }
        });

        res.status(201).json({ member: memberData });
    } catch (error) {
        console.error("Failed to add organization member", error);
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to add member." });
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

        res.json({ member: { uid: memberDoc.id, ...memberDoc.data() } });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to read member." });
    }
});

// PATCH /tenants/:tenantId/members/:uid - Update member role or active status
router.patch("/:uid", requireTenantAdmin, writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const uid = getUidParam(req);
        const { role, active, displayName, phoneNumber } = req.body ?? {};

        const memberRef = db.collection("tenants").doc(tenantId).collection("members").doc(uid);
        const existingDoc = await memberRef.get();

        if (!existingDoc.exists) {
            res.status(404).json({ error: "Member not found." });
            return;
        }

        const actorRole = (res.locals.tenantRole as TenantRole) ?? "member";
        const targetCurrentRole = (existingDoc.data()?.role as TenantRole) ?? "member";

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

        if (typeof phoneNumber === "string") {
            const trimmedPhone = phoneNumber.trim();
            if (!trimmedPhone) {
                updates.phoneNumber = "";
            } else {
                const normalizedPhone = normalizePhoneNumber(trimmedPhone);
                if (!normalizedPhone) {
                    res.status(400).json({ error: "Please enter a valid phone number." });
                    return;
                }
                updates.phoneNumber = normalizedPhone;
            }
        }

        const batch = db.batch();
        batch.update(memberRef, updates);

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
        res.json({ member: { uid, ...updated.data() } });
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
