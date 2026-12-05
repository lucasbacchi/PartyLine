import { Router, type Request, type Response } from "express";
import type { QueryDocumentSnapshot } from "firebase-admin/firestore";
import { auth, db, type TenantRole } from "../firebase.js";
import { writeRateLimit } from "../middleware/rateLimit.js";
import { recordAuditLog } from "../auditLog.js";

const router = Router();

// POST /invites/join - Join organization using invite code
router.post("/join", writeRateLimit, async (req: Request, res: Response) => {
    try {
        const uid = res.locals.user.uid;
        const { code } = req.body ?? {};

        if (!code || typeof code !== "string" || !code.trim()) {
            res.status(400).json({ error: "Invite code is required." });
            return;
        }

        const cleanCode = code.trim().toUpperCase();

        // 1. Check global invites index
        let tenantId = "";
        let assignedRole: TenantRole = "member";

        const inviteDoc = await db.collection("invites").doc(cleanCode).get();
        if (inviteDoc.exists) {
            const inviteData = inviteDoc.data()!;
            tenantId = String(inviteData.tenantId ?? "");
            assignedRole = (inviteData.role as TenantRole) ?? "member";

            // Check deleted or inactive
            if (inviteData.isDeleted || inviteData.status === "deleted") {
                res.status(400).json({ error: "This invite code is no longer active." });
                return;
            }

            // Check expiration
            if (inviteData.expiresAt) {
                const exp =
                    typeof inviteData.expiresAt === "object" &&
                    "toDate" in inviteData.expiresAt &&
                    typeof inviteData.expiresAt.toDate === "function"
                        ? inviteData.expiresAt.toDate()
                        : new Date(inviteData.expiresAt as string | number | Date);
                if (exp < new Date()) {
                    res.status(400).json({ error: "This invite code has expired." });
                    return;
                }
            }
        } else {
            // Check if matches a tenant's master inviteCode
            const tenantMatchSnap = await db.collection("tenants").where("inviteCode", "==", cleanCode).limit(1).get();
            if (!tenantMatchSnap.empty) {
                const matchDoc = tenantMatchSnap.docs[0];
                tenantId = matchDoc.id;
                assignedRole = "member";
            } else {
                res.status(404).json({ error: "Invalid invite code. Please check with your administrator." });
                return;
            }
        }

        // 2. Fetch tenant
        const tenantDoc = await db.collection("tenants").doc(tenantId).get();
        if (!tenantDoc.exists) {
            res.status(404).json({ error: "Organization not found." });
            return;
        }

        const tenantData = tenantDoc.data()!;
        if (tenantData.isDeleted) {
            res.status(404).json({ error: "This organization has been deactivated." });
            return;
        }
        const now = new Date();

        // 3. Fetch user details to seed member record (preserving any existing unverified member phone)
        const memberRef = db.collection("tenants").doc(tenantId).collection("members").doc(uid);
        const [authUser, userDoc, existingMemberDoc] = await Promise.all([
            auth.getUser(uid).catch(() => null),
            db.collection("users").doc(uid).get(),
            memberRef.get()
        ]);
        const userData = userDoc.exists ? userDoc.data() : null;
        const existingMemberData = existingMemberDoc.exists ? existingMemberDoc.data() : null;
        const resolvedPhone =
            authUser?.phoneNumber ||
            (typeof userData?.phoneNumber === "string" ? userData.phoneNumber.trim() : "") ||
            (typeof existingMemberData?.phoneNumber === "string" ? existingMemberData.phoneNumber.trim() : "");
        const resolvedPhoneVerified = Boolean(
            (authUser?.phoneNumber && authUser.phoneNumber === resolvedPhone) ||
            userData?.phoneVerified === true ||
            existingMemberData?.phoneVerified === true
        );

        const memberData = {
            uid,
            displayName:
                authUser?.displayName ?? userData?.displayName ?? existingMemberData?.displayName ?? "Team Member",
            email: authUser?.email ?? userData?.email ?? existingMemberData?.email ?? "",
            phoneNumber: resolvedPhone || existingMemberData?.phoneNumber || "",
            phoneVerified: resolvedPhone ? resolvedPhoneVerified : false,
            role: assignedRole,
            active: existingMemberData?.active !== false,
            joinedAt: existingMemberData?.joinedAt ?? now,
            updatedAt: now
        };

        const batch = db.batch();

        // Add to tenant members
        batch.set(memberRef, memberData, { merge: true });

        // Add to user memberships
        const userMembershipRef = db.collection("users").doc(uid).collection("memberships").doc(tenantId);
        batch.set(userMembershipRef, {
            tenantId,
            tenantName: tenantData.name,
            role: assignedRole,
            joinedAt: now
        });

        await batch.commit();
        void recordAuditLog({
            category: "invite",
            action: "invite.joined",
            summary: `${memberData.displayName} joined ${String(tenantData.name)} via invite ${cleanCode} (${assignedRole})`,
            actorUid: uid,
            actorEmail: memberData.email || null,
            actorName: memberData.displayName || null,
            tenantId,
            tenantName: String(tenantData.name ?? ""),
            targetId: cleanCode,
            metadata: { role: assignedRole }
        });

        res.json({
            success: true,
            tenant: {
                id: tenantId,
                name: tenantData.name,
                userRole: assignedRole
            }
        });
    } catch (error) {
        console.error("Join organization failed", error);
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to join organization." });
    }
});

// GET /invites/user - List invites sent to current user's email
router.get("/user", async (_req: Request, res: Response) => {
    try {
        const email = res.locals.user.email;
        if (!email) {
            res.json({ invites: [] });
            return;
        }

        const snapshot = await db
            .collectionGroup("invites")
            .where("targetEmail", "==", email.toLowerCase().trim())
            .where("status", "==", "active")
            .get();

        type UserInviteDoc = {
            id: string;
            expiresAt?: { toDate?: () => Date } | string | Date;
            [key: string]: unknown;
        };

        const now = new Date();
        const invites = snapshot.docs
            .map((d: QueryDocumentSnapshot): UserInviteDoc => ({
                id: d.id,
                ...d.data()
            }))
            .filter((inv: UserInviteDoc) => {
                const exp =
                    typeof inv.expiresAt === "object" &&
                    inv.expiresAt &&
                    "toDate" in inv.expiresAt &&
                    typeof inv.expiresAt.toDate === "function"
                        ? inv.expiresAt.toDate()
                        : new Date(inv.expiresAt as string | number | Date);
                return exp >= now;
            });

        res.json({ invites });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to fetch invites." });
    }
});

export default router;
