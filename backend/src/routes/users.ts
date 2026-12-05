import { Router, type Request, type Response } from "express";
import type { UserRecord } from "firebase-admin/auth";
import type { DocumentSnapshot, QueryDocumentSnapshot } from "firebase-admin/firestore";
import { auth, db, type TenantRole } from "../firebase.js";
import { getUidParam, ROLE_RANK } from "../middleware/tenantAuth.js";
import { writeRateLimit } from "../middleware/rateLimit.js";
import { normalizePhoneNumber } from "../utils/phone.js";
import { recordAuditLog } from "../auditLog.js";

const router = Router();

interface ConflictUser {
    uid: string;
    authUser: UserRecord | null;
    firestoreData?: Record<string, unknown>;
}

export interface ConflictSummary {
    maskedEmail: string | null;
    maskedPhone: string | null;
    providers: string[];
}

function maskEmail(email: string | null | undefined): string | null {
    if (!email) return null;
    const trimmed = email.trim();
    const atIndex = trimmed.indexOf("@");
    if (atIndex <= 0) return null;
    const local = trimmed.slice(0, atIndex);
    const domain = trimmed.slice(atIndex + 1);
    const visible = local.length <= 2 ? local[0] : `${local.slice(0, 2)}${"*".repeat(Math.min(5, local.length - 2))}`;
    return `${visible}@${domain}`;
}

function maskPhone(phone: string | null | undefined): string | null {
    if (!phone) return null;
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 4) return null;
    return `***-***-${digits.slice(-4)}`;
}

function getProviderIds(authUser: UserRecord | null, firestoreData?: Record<string, unknown>): string[] {
    const ids = new Set<string>();
    if (authUser) {
        for (const p of authUser.providerData) {
            if (p.providerId) ids.add(p.providerId);
        }
        if (authUser.phoneNumber) ids.add("phone");
        if (authUser.email && ids.size === 0) ids.add("password");
    } else if (firestoreData) {
        if (typeof firestoreData.email === "string" && firestoreData.email.trim()) ids.add("password");
        if (typeof firestoreData.phoneNumber === "string" && firestoreData.phoneNumber.trim()) ids.add("phone");
    }
    return [...ids];
}

function buildConflictSummary(conflict: ConflictUser): ConflictSummary {
    const email = conflict.authUser?.email ?? (conflict.firestoreData?.email as string | undefined) ?? null;
    const phone = conflict.authUser?.phoneNumber ?? (conflict.firestoreData?.phoneNumber as string | undefined) ?? null;
    return {
        maskedEmail: maskEmail(email),
        maskedPhone: maskPhone(phone),
        providers: getProviderIds(conflict.authUser, conflict.firestoreData)
    };
}

async function findConflictingUserByEmail(email: string, excludeUid: string): Promise<ConflictUser | null> {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail) return null;

    const authMatch = await auth.getUserByEmail(cleanEmail).catch(() => null);
    if (authMatch && authMatch.uid !== excludeUid) {
        const docSnap = await db.collection("users").doc(authMatch.uid).get();
        return {
            uid: authMatch.uid,
            authUser: authMatch,
            firestoreData: docSnap.exists ? docSnap.data() : undefined
        };
    }

    const exactSnap = await db.collection("users").where("email", "==", cleanEmail).get();
    for (const d of exactSnap.docs) {
        if (d.id !== excludeUid) {
            const u = await auth.getUser(d.id).catch(() => null);
            return { uid: d.id, authUser: u, firestoreData: d.data() };
        }
    }

    // Fallback check for legacy un-lowercased emails in Firestore
    const allUsersSnap = await db.collection("users").select("email", "phoneNumber", "displayName").get();
    for (const d of allUsersSnap.docs) {
        if (d.id === excludeUid) continue;
        const docEmail = d.data().email;
        if (typeof docEmail === "string" && docEmail.trim().toLowerCase() === cleanEmail) {
            const u = await auth.getUser(d.id).catch(() => null);
            return { uid: d.id, authUser: u, firestoreData: d.data() };
        }
    }

    return null;
}

async function findConflictingUserByPhone(rawPhone: string, excludeUid: string): Promise<ConflictUser | null> {
    const normalized = normalizePhoneNumber(rawPhone);
    if (!normalized) return null;

    const authMatch = await auth.getUserByPhoneNumber(normalized).catch(() => null);
    if (authMatch && authMatch.uid !== excludeUid) {
        const docSnap = await db.collection("users").doc(authMatch.uid).get();
        return {
            uid: authMatch.uid,
            authUser: authMatch,
            firestoreData: docSnap.exists ? docSnap.data() : undefined
        };
    }

    const exactSnap = await db.collection("users").where("phoneNumber", "==", normalized).get();
    for (const d of exactSnap.docs) {
        if (d.id !== excludeUid) {
            const u = await auth.getUser(d.id).catch(() => null);
            return { uid: d.id, authUser: u, firestoreData: d.data() };
        }
    }

    // Fallback check for legacy non-E.164 phone formats stored in Firestore
    const allUsersSnap = await db.collection("users").select("email", "phoneNumber", "displayName").get();
    for (const d of allUsersSnap.docs) {
        if (d.id === excludeUid) continue;
        const docPhone = d.data().phoneNumber;
        if (typeof docPhone === "string" && normalizePhoneNumber(docPhone) === normalized) {
            const u = await auth.getUser(d.id).catch(() => null);
            return { uid: d.id, authUser: u, firestoreData: d.data() };
        }
    }

    return null;
}

async function syncUserFieldsToMemberships(
    uid: string,
    updates: { displayName?: string; email?: string; phoneNumber?: string; phoneVerified?: boolean }
): Promise<void> {
    if (
        updates.displayName === undefined &&
        updates.email === undefined &&
        updates.phoneNumber === undefined &&
        updates.phoneVerified === undefined
    ) {
        return;
    }

    const membershipsSnap = await db.collection("users").doc(uid).collection("memberships").get();
    if (membershipsSnap.empty) return;

    const memberPayload: Record<string, unknown> = { updatedAt: new Date() };
    if (updates.displayName !== undefined) memberPayload.displayName = updates.displayName;
    if (updates.email !== undefined) memberPayload.email = updates.email;
    if (updates.phoneNumber !== undefined) memberPayload.phoneNumber = updates.phoneNumber;
    if (updates.phoneVerified !== undefined) memberPayload.phoneVerified = updates.phoneVerified;

    const batch = db.batch();
    for (const mDoc of membershipsSnap.docs) {
        const memberRef = db.collection("tenants").doc(mDoc.id).collection("members").doc(uid);
        batch.set(memberRef, memberPayload, { merge: true });
        if (updates.phoneVerified === true && updates.phoneNumber) {
            const smsContactRef = db
                .collection("sms_contacts")
                .doc(`${mDoc.id}__${updates.phoneNumber.replace(/[^+\d]/g, "")}`);
            batch.set(
                smsContactRef,
                {
                    tenantId: mDoc.id,
                    phone: updates.phoneNumber,
                    optedOut: false,
                    optedIn: true,
                    memberOptInPending: false,
                    optedInAt: new Date(),
                    updatedAt: new Date()
                },
                { merge: true }
            );
        }
    }
    await batch.commit();
}

function serializeUserResponse(uid: string, authUser: UserRecord | null, firestoreData: Record<string, unknown>) {
    return {
        uid,
        email:
            authUser?.email?.toLowerCase() ??
            (typeof firestoreData.email === "string" ? firestoreData.email.toLowerCase() : null),
        displayName: authUser?.displayName ?? firestoreData.displayName ?? null,
        phoneNumber: authUser?.phoneNumber ?? firestoreData.phoneNumber ?? null,
        photoURL: authUser?.photoURL ?? null,
        emailVerified: authUser?.emailVerified ?? false,
        providers: authUser
            ? authUser.providerData.map((p) => ({
                  providerId: p.providerId,
                  uid: p.uid,
                  email: p.email ?? null,
                  phoneNumber: p.phoneNumber ?? null,
                  displayName: p.displayName ?? null
              }))
            : [],
        doNotDisturb: firestoreData.doNotDisturb === true,
        notifySmsOnMissedCalls: firestoreData.notifySmsOnMissedCalls !== false,
        enableWebCalls: firestoreData.enableWebCalls !== false,
        webStatus: firestoreData.webStatus ?? "offline",
        webLastActiveAt: firestoreData.webLastActiveAt ?? null,
        createdAt: authUser?.metadata?.creationTime ?? firestoreData.createdAt ?? null
    };
}

// GET /users/me - Retrieve current user profile, linked providers, and organization memberships
router.get("/me", async (_req: Request, res: Response) => {
    try {
        const uid = res.locals.user.uid;
        const [authUser, userDoc, membershipsSnap] = await Promise.all([
            auth.getUser(uid).catch(() => null),
            db.collection("users").doc(uid).get(),
            db.collection("users").doc(uid).collection("memberships").get()
        ]);

        const firestoreData = userDoc.exists ? userDoc.data()! : {};
        const organizations = membershipsSnap.docs.map((d: QueryDocumentSnapshot) => ({
            tenantId: d.id,
            ...d.data()
        }));

        res.json({
            user: serializeUserResponse(uid, authUser, firestoreData),
            organizations
        });
    } catch (error) {
        console.error("Failed to load user profile", error);
        res.status(500).json({ error: error instanceof Error ? error.message : "Unable to retrieve user profile." });
    }
});

// POST /users/check-availability - Check if an email or phone number is already used by another account
router.post("/check-availability", async (req: Request, res: Response) => {
    try {
        const uid = res.locals.user.uid;
        const { email, phoneNumber } = req.body ?? {};

        let emailAvailable = true;
        let emailConflict: ConflictSummary | null = null;
        if (typeof email === "string" && email.trim()) {
            const cleanEmail = email.trim().toLowerCase();
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
                res.status(400).json({ error: "Please enter a valid email address." });
                return;
            }
            const conflict = await findConflictingUserByEmail(cleanEmail, uid);
            if (conflict) {
                emailAvailable = false;
                emailConflict = buildConflictSummary(conflict);
            }
        }

        let phoneAvailable = true;
        let phoneConflict: ConflictSummary | null = null;
        let normalizedPhone: string | null = null;
        if (typeof phoneNumber === "string" && phoneNumber.trim()) {
            normalizedPhone = normalizePhoneNumber(phoneNumber);
            if (!normalizedPhone) {
                res.status(400).json({
                    error: "Please enter a valid phone number (e.g. (978) 555-0142 or +19785550142)."
                });
                return;
            }
            const conflict = await findConflictingUserByPhone(normalizedPhone, uid);
            if (conflict) {
                phoneAvailable = false;
                phoneConflict = buildConflictSummary(conflict);
            }
        }

        res.json({
            emailAvailable,
            emailConflict,
            phoneAvailable,
            phoneConflict,
            normalizedPhone
        });
    } catch (error) {
        console.error("Availability check failed", error);
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to check availability." });
    }
});

// POST /users/reconcile-auth - Ensure sign-in does not silently create duplicate user records
router.post("/reconcile-auth", writeRateLimit, async (req: Request, res: Response) => {
    try {
        const uid = res.locals.user.uid;
        const { mode, displayName, phoneNumber, email, allowCreate } = req.body ?? {};

        const [authUser, userDoc, membershipsSnap] = await Promise.all([
            auth.getUser(uid),
            db.collection("users").doc(uid).get(),
            db.collection("users").doc(uid).collection("memberships").get()
        ]);

        const authEmail = authUser.email?.trim().toLowerCase() ?? "";
        const authPhone = authUser.phoneNumber ? normalizePhoneNumber(authUser.phoneNumber) : null;
        const providerIds = getProviderIds(authUser);

        // 1. Check for existing accounts claiming the same verified phone or email
        if (authPhone) {
            const phoneConflict = await findConflictingUserByPhone(authPhone, uid);
            if (phoneConflict) {
                res.json({
                    status: "conflict_existing_account",
                    conflictReason: "phone",
                    conflict: buildConflictSummary(phoneConflict)
                });
                return;
            }
        }

        if (authEmail) {
            const emailConflict = await findConflictingUserByEmail(authEmail, uid);
            if (emailConflict) {
                res.json({
                    status: "conflict_existing_account",
                    conflictReason: "email",
                    conflict: buildConflictSummary(emailConflict)
                });
                return;
            }
        }

        // 2. If signing in with a brand-new phone-only account that has never been registered,
        // pause before creating a Firestore document so the user can link to an existing account or explicitly sign up.
        const existingData = userDoc.exists ? userDoc.data()! : {};
        const hasInitializedUserDoc = userDoc.exists && (Boolean(existingData.uid) || Boolean(existingData.createdAt));
        const isPhoneOnly = providerIds.length === 1 && providerIds[0] === "phone";
        if (mode === "signin" && !allowCreate && !hasInitializedUserDoc && membershipsSnap.empty && isPhoneOnly) {
            res.json({
                status: "unregistered_phone",
                phoneNumber: authPhone
            });
            return;
        }

        // 3. Ensure Firestore user document exists and stays normalized/synced with Auth
        const now = new Date();

        // Fallback to any existing tenant member records so sign-in never wipes admin-entered details (e.g. unverified phone)
        let fallbackMemberPhone = "";
        let fallbackMemberName = "";
        let fallbackMemberEmail = "";
        let fallbackMemberPhoneVerified = false;
        if (!membershipsSnap.empty) {
            const memberDocs = await Promise.all(
                membershipsSnap.docs.map((mDoc) =>
                    db
                        .collection("tenants")
                        .doc(mDoc.id)
                        .collection("members")
                        .doc(uid)
                        .get()
                        .catch(() => null)
                )
            );
            for (const snap of memberDocs) {
                if (!snap || !snap.exists) continue;
                const mData = snap.data()!;
                if (!fallbackMemberPhone && typeof mData.phoneNumber === "string" && mData.phoneNumber.trim()) {
                    fallbackMemberPhone = normalizePhoneNumber(mData.phoneNumber) ?? mData.phoneNumber.trim();
                    if (mData.phoneVerified === true) fallbackMemberPhoneVerified = true;
                }
                if (!fallbackMemberName && typeof mData.displayName === "string" && mData.displayName.trim()) {
                    fallbackMemberName = mData.displayName.trim();
                }
                if (!fallbackMemberEmail && typeof mData.email === "string" && mData.email.trim()) {
                    fallbackMemberEmail = mData.email.trim().toLowerCase();
                }
            }
        }

        const requestedName = typeof displayName === "string" ? displayName.trim().slice(0, 100) : "";
        const resolvedName =
            requestedName || (existingData.displayName as string) || authUser.displayName || fallbackMemberName || "";

        let resolvedEmail =
            authEmail ||
            (typeof existingData.email === "string" ? existingData.email.trim().toLowerCase() : "") ||
            fallbackMemberEmail;
        if (!resolvedEmail && typeof email === "string" && email.trim()) {
            const candidateEmail = email.trim().toLowerCase();
            const emailConflict = await findConflictingUserByEmail(candidateEmail, uid);
            if (emailConflict) {
                res.json({
                    status: "conflict_existing_account",
                    conflictReason: "email",
                    conflict: buildConflictSummary(emailConflict)
                });
                return;
            }
            resolvedEmail = candidateEmail;
        }

        const existingDocPhone =
            typeof existingData.phoneNumber === "string" && existingData.phoneNumber.trim()
                ? (normalizePhoneNumber(existingData.phoneNumber) ?? existingData.phoneNumber.trim())
                : "";
        let resolvedPhone = authPhone || existingDocPhone || fallbackMemberPhone || "";
        if (!resolvedPhone && typeof phoneNumber === "string" && phoneNumber.trim()) {
            const candidatePhone = normalizePhoneNumber(phoneNumber);
            if (candidatePhone) {
                const phoneConflict = await findConflictingUserByPhone(candidatePhone, uid);
                if (phoneConflict) {
                    res.json({
                        status: "conflict_existing_account",
                        conflictReason: "phone",
                        conflict: buildConflictSummary(phoneConflict)
                    });
                    return;
                }
                resolvedPhone = candidatePhone;
            }
        }

        if (requestedName && requestedName !== authUser.displayName) {
            await auth.updateUser(uid, { displayName: requestedName }).catch(() => {});
        }

        const hasVerifiedAuthPhone = Boolean(
            authUser.phoneNumber && resolvedPhone && authUser.phoneNumber === resolvedPhone
        );
        const preservedPhoneVerified = Boolean(
            hasVerifiedAuthPhone ||
            (resolvedPhone &&
                (existingData.phoneVerified === true || fallbackMemberPhoneVerified) &&
                existingData.phoneVerified !== false)
        );
        const docPayload: Record<string, unknown> = {
            uid,
            displayName: resolvedName,
            email: resolvedEmail,
            ...(resolvedPhone ? { phoneNumber: resolvedPhone, phoneVerified: preservedPhoneVerified } : {}),
            doNotDisturb: existingData.doNotDisturb === true,
            notifySmsOnMissedCalls: existingData.notifySmsOnMissedCalls !== false,
            enableWebCalls: existingData.enableWebCalls !== false,
            webStatus: existingData.webStatus ?? "active",
            webLastActiveAt: now,
            updatedAt: now
        };
        if (!existingData.createdAt) {
            docPayload.createdAt = authUser.metadata?.creationTime ? new Date(authUser.metadata.creationTime) : now;
        }

        await db.collection("users").doc(uid).set(docPayload, { merge: true });
        await syncUserFieldsToMemberships(uid, {
            ...(resolvedName ? { displayName: resolvedName } : {}),
            ...(resolvedEmail ? { email: resolvedEmail } : {}),
            ...(resolvedPhone ? { phoneNumber: resolvedPhone } : {}),
            ...(hasVerifiedAuthPhone ? { phoneVerified: true } : {})
        });

        const freshAuth = await auth.getUser(uid).catch(() => authUser);
        if (!hasInitializedUserDoc) {
            void recordAuditLog({
                category: "account",
                action: "account.created",
                summary: `New user account initialized (${resolvedEmail || resolvedPhone || uid})`,
                actorUid: uid,
                actorEmail: resolvedEmail || null,
                actorName: resolvedName || null,
                targetId: uid,
                metadata: { providers: providerIds, phoneNumber: resolvedPhone || null }
            });
        } else if (mode === "signin") {
            void recordAuditLog({
                category: "account",
                action: "account.signin",
                summary: `User signed in (${resolvedEmail || resolvedPhone || uid})`,
                actorUid: uid,
                actorEmail: resolvedEmail || null,
                actorName: resolvedName || null,
                targetId: uid,
                metadata: { providers: providerIds }
            });
        }
        res.json({
            status: "ok",
            isNewUser: !hasInitializedUserDoc,
            user: serializeUserResponse(uid, freshAuth, docPayload)
        });
    } catch (error) {
        console.error("Failed to reconcile auth session", error);
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to reconcile account." });
    }
});

// POST /users/cancel-temp-account - Clean up a brand-new unonboarded Auth stub if user cancels
router.post("/cancel-temp-account", writeRateLimit, async (_req: Request, res: Response) => {
    try {
        const uid = res.locals.user.uid;
        const [userDoc, membershipsSnap, ownedTenantsSnap] = await Promise.all([
            db.collection("users").doc(uid).get(),
            db.collection("users").doc(uid).collection("memberships").get(),
            db.collection("tenants").where("ownerUid", "==", uid).limit(1).get()
        ]);

        const userData = userDoc.exists ? userDoc.data()! : null;
        const hasEstablishedUserDoc = Boolean(userData && (userData.uid || userData.createdAt));

        if (hasEstablishedUserDoc || !membershipsSnap.empty || !ownedTenantsSnap.empty) {
            res.status(400).json({ error: "Cannot discard an established account." });
            return;
        }

        if (userDoc.exists) {
            await userDoc.ref.delete().catch(() => {});
        }
        await auth.deleteUser(uid);
        void recordAuditLog({
            category: "account",
            action: "account.temp_discarded",
            summary: `Discarded temporary unonboarded auth stub (${uid})`,
            actorUid: uid,
            targetId: uid
        });
        res.json({ deleted: true });
    } catch (error) {
        console.error("Failed to cancel temp account", error);
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to cancel temporary account." });
    }
});

// POST /users/merge-accounts - Verify two Firebase ID tokens and merge duplicate accounts into one UID
router.post("/merge-accounts", writeRateLimit, async (req: Request, res: Response) => {
    try {
        const currentUid = res.locals.user.uid;
        const { otherIdToken, preferKeep } = req.body ?? {};

        if (typeof otherIdToken !== "string" || !otherIdToken.trim()) {
            res.status(400).json({ error: "Verification token for the existing account is required." });
            return;
        }

        const decodedOther = await auth.verifyIdToken(otherIdToken.trim());
        const otherUid = decodedOther.uid;

        if (otherUid === currentUid) {
            res.json({
                success: true,
                survivingUid: currentUid,
                retiredUid: null,
                switchedAccount: false
            });
            return;
        }

        const [
            currentAuth,
            otherAuth,
            currentUserDoc,
            otherUserDoc,
            currentMemberships,
            otherMemberships,
            currentOwned,
            otherOwned
        ] = await Promise.all([
            auth.getUser(currentUid),
            auth.getUser(otherUid),
            db.collection("users").doc(currentUid).get(),
            db.collection("users").doc(otherUid).get(),
            db.collection("users").doc(currentUid).collection("memberships").get(),
            db.collection("users").doc(otherUid).collection("memberships").get(),
            db.collection("tenants").where("ownerUid", "==", currentUid).get(),
            db.collection("tenants").where("ownerUid", "==", otherUid).get()
        ]);

        // Choose which UID survives so org ownership, memberships, and password hashes are preserved
        const scoreAccount = (
            authRec: UserRecord,
            docSnap: DocumentSnapshot,
            membershipsCount: number,
            ownedCount: number
        ): number => {
            let score = 0;
            score += ownedCount * 200;
            score += membershipsCount * 100;
            if (docSnap.exists) score += 20;
            if (authRec.providerData.some((p) => p.providerId === "password")) score += 15;
            if (authRec.providerData.some((p) => p.providerId === "google.com")) score += 10;
            if (authRec.email) score += 5;
            return score;
        };

        let keepCurrent: boolean;
        if (preferKeep === "current") {
            keepCurrent = true;
        } else if (preferKeep === "other") {
            keepCurrent = false;
        } else {
            const currentScore = scoreAccount(currentAuth, currentUserDoc, currentMemberships.size, currentOwned.size);
            const otherScore = scoreAccount(otherAuth, otherUserDoc, otherMemberships.size, otherOwned.size);
            keepCurrent = currentScore > otherScore;
        }

        const survivingUid = keepCurrent ? currentUid : otherUid;
        const retiredUid = keepCurrent ? otherUid : currentUid;
        const survivingAuth = keepCurrent ? currentAuth : otherAuth;
        const retiredAuth = keepCurrent ? otherAuth : currentAuth;
        const survivingDoc = keepCurrent ? currentUserDoc : otherUserDoc;
        const retiredDoc = keepCurrent ? otherUserDoc : currentUserDoc;
        const survivingMemberships = keepCurrent ? currentMemberships : otherMemberships;
        const retiredMemberships = keepCurrent ? otherMemberships : currentMemberships;
        const retiredOwned = keepCurrent ? otherOwned : currentOwned;

        const survivingData = survivingDoc.exists ? survivingDoc.data()! : {};
        const retiredData = retiredDoc.exists ? retiredDoc.data()! : {};

        // 1. Merge memberships & migrate tenant member records
        const survivingMembershipMap = new Map<string, Record<string, unknown>>();
        for (const d of survivingMemberships.docs) {
            survivingMembershipMap.set(d.id, d.data());
        }

        const affectedTenantIds = new Set<string>();
        for (const d of survivingMemberships.docs) affectedTenantIds.add(d.id);
        for (const d of retiredMemberships.docs) affectedTenantIds.add(d.id);
        for (const d of retiredOwned.docs) affectedTenantIds.add(d.id);

        const mergedEmail =
            survivingAuth.email?.toLowerCase() ??
            retiredAuth.email?.toLowerCase() ??
            (typeof survivingData.email === "string" && survivingData.email
                ? survivingData.email.toLowerCase()
                : undefined) ??
            (typeof retiredData.email === "string" && retiredData.email ? retiredData.email.toLowerCase() : "") ??
            "";
        const mergedPhone =
            survivingAuth.phoneNumber ??
            retiredAuth.phoneNumber ??
            (typeof survivingData.phoneNumber === "string" && survivingData.phoneNumber
                ? (normalizePhoneNumber(survivingData.phoneNumber) ?? survivingData.phoneNumber)
                : undefined) ??
            (typeof retiredData.phoneNumber === "string" && retiredData.phoneNumber
                ? (normalizePhoneNumber(retiredData.phoneNumber) ?? retiredData.phoneNumber)
                : "") ??
            "";
        const mergedName =
            survivingAuth.displayName ||
            (survivingData.displayName as string) ||
            retiredAuth.displayName ||
            (retiredData.displayName as string) ||
            "";

        const now = new Date();
        const batch = db.batch();

        for (const mDoc of retiredMemberships.docs) {
            const tenantId = mDoc.id;
            const retiredM = mDoc.data();
            const existingM = survivingMembershipMap.get(tenantId);

            const retiredRole = (retiredM.role as TenantRole) ?? "member";
            const existingRole = (existingM?.role as TenantRole) ?? "viewer";
            const bestRole = existingM
                ? ROLE_RANK[existingRole] >= ROLE_RANK[retiredRole]
                    ? existingRole
                    : retiredRole
                : retiredRole;

            batch.set(
                db.collection("users").doc(survivingUid).collection("memberships").doc(tenantId),
                {
                    ...retiredM,
                    ...existingM,
                    tenantId,
                    role: bestRole
                },
                { merge: true }
            );
            batch.delete(mDoc.ref);

            // Migrate tenants/{tenantId}/members/{retiredUid} -> {survivingUid}
            const retiredMemberRef = db.collection("tenants").doc(tenantId).collection("members").doc(retiredUid);
            const survivingMemberRef = db.collection("tenants").doc(tenantId).collection("members").doc(survivingUid);
            const [retiredMemberSnap, survivingMemberSnap] = await Promise.all([
                retiredMemberRef.get(),
                survivingMemberRef.get()
            ]);

            if (retiredMemberSnap.exists) {
                const retiredMemberData = retiredMemberSnap.data()!;
                const survivingMemberData = survivingMemberSnap.exists ? survivingMemberSnap.data()! : {};
                batch.set(
                    survivingMemberRef,
                    {
                        ...retiredMemberData,
                        ...survivingMemberData,
                        uid: survivingUid,
                        role: bestRole,
                        displayName:
                            mergedName || survivingMemberData.displayName || retiredMemberData.displayName || "Member",
                        email: mergedEmail || survivingMemberData.email || retiredMemberData.email || "",
                        phoneNumber:
                            mergedPhone || survivingMemberData.phoneNumber || retiredMemberData.phoneNumber || "",
                        updatedAt: now
                    },
                    { merge: true }
                );
                batch.delete(retiredMemberRef);
            }

            // Migrate smsReadState if present
            const retiredReadRef = db.collection("tenants").doc(tenantId).collection("smsReadState").doc(retiredUid);
            const survivingReadRef = db
                .collection("tenants")
                .doc(tenantId)
                .collection("smsReadState")
                .doc(survivingUid);
            const [retiredReadSnap, survivingReadSnap] = await Promise.all([
                retiredReadRef.get(),
                survivingReadRef.get()
            ]);
            if (retiredReadSnap.exists) {
                const rMap = (retiredReadSnap.data()?.readUntilByContact as Record<string, number>) ?? {};
                const sMap = (survivingReadSnap.data()?.readUntilByContact as Record<string, number>) ?? {};
                const mergedReadMap: Record<string, number> = { ...rMap };
                for (const [k, v] of Object.entries(sMap)) {
                    mergedReadMap[k] = Math.max(mergedReadMap[k] ?? 0, v);
                }
                batch.set(survivingReadRef, { readUntilByContact: mergedReadMap, updatedAt: now }, { merge: true });
                batch.delete(retiredReadRef);
            }

            // Re-point any events referencing retiredUid
            const eventsSnap = await db.collection("tenants").doc(tenantId).collection("events").get();
            for (const evDoc of eventsSnap.docs) {
                const ev = evDoc.data();
                const evUpdates: Record<string, unknown> = {};
                if (ev.primaryUid === retiredUid) evUpdates.primaryUid = survivingUid;
                if (ev.backupUid === retiredUid) evUpdates.backupUid = survivingUid;
                if (ev.primaryHostUid === retiredUid) evUpdates.primaryHostUid = survivingUid;
                if (ev.backupHostUid === retiredUid) evUpdates.backupHostUid = survivingUid;
                if (Object.keys(evUpdates).length > 0) {
                    batch.update(evDoc.ref, evUpdates);
                }
            }
        }

        // 2. Re-point tenant ownership if retiredUid owned any tenants
        for (const ownedDoc of retiredOwned.docs) {
            batch.update(ownedDoc.ref, { ownerUid: survivingUid, updatedAt: now });
        }

        // 3. Merge user profile document & delete retired user doc
        const mergedUserDoc: Record<string, unknown> = {
            uid: survivingUid,
            displayName: mergedName,
            email: mergedEmail,
            phoneNumber: mergedPhone,
            doNotDisturb: survivingDoc.exists ? survivingData.doNotDisturb === true : retiredData.doNotDisturb === true,
            notifySmsOnMissedCalls: survivingDoc.exists
                ? survivingData.notifySmsOnMissedCalls !== false
                : retiredData.notifySmsOnMissedCalls !== false,
            enableWebCalls: survivingDoc.exists
                ? survivingData.enableWebCalls !== false
                : retiredData.enableWebCalls !== false,
            webStatus: (survivingData.webStatus as string) || "active",
            webLastActiveAt: now,
            updatedAt: now
        };
        if (!survivingData.createdAt) {
            mergedUserDoc.createdAt =
                retiredData.createdAt ??
                (survivingAuth.metadata?.creationTime ? new Date(survivingAuth.metadata.creationTime) : now);
        }
        batch.set(db.collection("users").doc(survivingUid), mergedUserDoc, { merge: true });
        if (retiredDoc.exists) {
            batch.delete(retiredDoc.ref);
        }

        await batch.commit();

        // 4. Delete retired Auth user FIRST so email/phone/Google provider can be attached to survivingUid
        const retiredGoogle = retiredAuth.providerData.find((p) => p.providerId === "google.com");
        const survivingHasGoogle = survivingAuth.providerData.some((p) => p.providerId === "google.com");
        const retiredPhone = retiredAuth.phoneNumber;
        const retiredEmail = retiredAuth.email;
        const retiredEmailVerified = retiredAuth.emailVerified;
        const retiredDisplayName = retiredAuth.displayName;
        const retiredPhotoUrl = retiredAuth.photoURL;

        await auth.deleteUser(retiredUid);

        const authUpdateProps: Record<string, unknown> = {};
        if (!survivingAuth.email && retiredEmail) {
            authUpdateProps.email = retiredEmail;
            authUpdateProps.emailVerified = retiredEmailVerified;
        } else if (
            survivingAuth.email &&
            retiredEmail &&
            survivingAuth.email.toLowerCase() === retiredEmail.toLowerCase() &&
            retiredEmailVerified &&
            !survivingAuth.emailVerified
        ) {
            authUpdateProps.emailVerified = true;
        }
        if (!survivingAuth.phoneNumber && retiredPhone) {
            authUpdateProps.phoneNumber = retiredPhone;
        }
        if (!survivingAuth.displayName && retiredDisplayName) {
            authUpdateProps.displayName = retiredDisplayName;
        }
        if (!survivingAuth.photoURL && retiredPhotoUrl) {
            authUpdateProps.photoURL = retiredPhotoUrl;
        }

        if (Object.keys(authUpdateProps).length > 0) {
            await auth.updateUser(survivingUid, authUpdateProps);
        }

        if (retiredGoogle && !survivingHasGoogle) {
            await auth.updateUser(survivingUid, {
                providerToLink: {
                    providerId: "google.com",
                    uid: retiredGoogle.uid,
                    email: retiredGoogle.email,
                    displayName: retiredGoogle.displayName,
                    photoURL: retiredGoogle.photoURL
                }
            });
        }

        // Sync surviving profile details across all affected tenant member records
        const mergedHasVerifiedAuthPhone = Boolean((survivingAuth.phoneNumber || retiredPhone) && mergedPhone);
        const mergedPhoneVerified =
            mergedHasVerifiedAuthPhone ||
            Boolean(mergedPhone && (survivingData.phoneVerified === true || retiredData.phoneVerified === true));
        if (mergedPhone) {
            await db.collection("users").doc(survivingUid).set({ phoneVerified: mergedPhoneVerified }, { merge: true });
        }
        await syncUserFieldsToMemberships(survivingUid, {
            ...(mergedName ? { displayName: mergedName } : {}),
            ...(mergedEmail ? { email: mergedEmail } : {}),
            ...(mergedPhone ? { phoneNumber: mergedPhone } : {}),
            ...(mergedHasVerifiedAuthPhone ? { phoneVerified: true } : {})
        });

        const updatedSurvivingAuth = await auth.getUser(survivingUid);
        void recordAuditLog({
            category: "account",
            action: "account.merged",
            summary: `Merged duplicate account ${retiredUid} into ${survivingUid} (${mergedEmail || mergedPhone || survivingUid})`,
            severity: "warning",
            actorUid: survivingUid,
            actorEmail: mergedEmail || null,
            actorName: mergedName || null,
            targetId: survivingUid,
            metadata: {
                survivingUid,
                retiredUid,
                migratedMemberships: retiredMemberships.size,
                migratedOwnedTenants: retiredOwned.size
            }
        });
        res.json({
            success: true,
            survivingUid,
            retiredUid,
            switchedAccount: survivingUid !== currentUid,
            user: serializeUserResponse(survivingUid, updatedSurvivingAuth, mergedUserDoc)
        });
    } catch (error) {
        console.error("Failed to merge accounts", error);
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to merge accounts." });
    }
});

// PATCH /users/me - Update current user's profile and preferences with strict uniqueness checks
router.patch("/me", writeRateLimit, async (req: Request, res: Response) => {
    try {
        const uid = res.locals.user.uid;
        const { displayName, email, phoneNumber, doNotDisturb, notifySmsOnMissedCalls, enableWebCalls, webStatus } =
            req.body ?? {};

        const [authUser, currentDoc] = await Promise.all([auth.getUser(uid), db.collection("users").doc(uid).get()]);
        const currentData = currentDoc.exists ? currentDoc.data()! : {};

        const now = new Date();
        const authUpdates: { displayName?: string; phoneNumber?: string | null; email?: string } = {};
        const firestoreUpdates: Record<string, unknown> = {
            uid,
            updatedAt: now
        };
        if (!currentData.createdAt) {
            firestoreUpdates.createdAt = authUser.metadata?.creationTime
                ? new Date(authUser.metadata.creationTime)
                : now;
        }
        if (currentData.displayName === undefined && authUser.displayName) {
            firestoreUpdates.displayName = authUser.displayName;
        }
        if (currentData.doNotDisturb === undefined) {
            firestoreUpdates.doNotDisturb = false;
        }
        if (currentData.notifySmsOnMissedCalls === undefined) {
            firestoreUpdates.notifySmsOnMissedCalls = true;
        }
        if (currentData.enableWebCalls === undefined) {
            firestoreUpdates.enableWebCalls = true;
        }
        const memberSync: {
            displayName?: string;
            email?: string;
            phoneNumber?: string;
            phoneVerified?: boolean;
        } = {};

        if (typeof displayName === "string") {
            const cleanName = displayName.trim().slice(0, 100);
            authUpdates.displayName = cleanName;
            firestoreUpdates.displayName = cleanName;
            memberSync.displayName = cleanName;
        }

        if (typeof email === "string") {
            const cleanEmail = email.trim().toLowerCase();
            const currentAuthEmail = authUser.email?.trim().toLowerCase() ?? "";
            const currentDocEmail = typeof currentData.email === "string" ? currentData.email.trim().toLowerCase() : "";

            if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
                res.status(400).json({ error: "Please enter a valid email address." });
                return;
            }

            if (cleanEmail && cleanEmail !== currentAuthEmail) {
                const emailConflict = await findConflictingUserByEmail(cleanEmail, uid);
                if (emailConflict) {
                    res.status(409).json({
                        code: "EMAIL_ALREADY_IN_USE",
                        error: "An account with this email address already exists. Verify that account to link them together.",
                        conflict: buildConflictSummary(emailConflict)
                    });
                    return;
                }

                // Require Auth-level verification/linking when changing away from an existing Auth email
                if (currentAuthEmail) {
                    res.status(400).json({
                        code: "EMAIL_CHANGE_REQUIRES_VERIFICATION",
                        error: "Please verify your new email address using the email verification flow in Sign-In Methods."
                    });
                    return;
                }
            }

            if (cleanEmail && cleanEmail !== currentDocEmail) {
                firestoreUpdates.email = cleanEmail;
                memberSync.email = cleanEmail;
            } else if (!cleanEmail && !currentAuthEmail) {
                firestoreUpdates.email = "";
                memberSync.email = "";
            }
        }

        if (typeof phoneNumber === "string") {
            const trimmedPhone = phoneNumber.trim();
            if (!trimmedPhone) {
                // Only clear Firestore forwarding phone if Auth doesn't require a phone provider
                if (!authUser.phoneNumber) {
                    firestoreUpdates.phoneNumber = "";
                    memberSync.phoneNumber = "";
                    firestoreUpdates.phoneVerified = false;
                    memberSync.phoneVerified = false;
                } else {
                    res.status(400).json({
                        error: "Your verified login phone number cannot be cleared here. Use Sign-In Methods to update or unlink it."
                    });
                    return;
                }
            } else {
                const normalizedPhone = normalizePhoneNumber(trimmedPhone);
                if (!normalizedPhone) {
                    res.status(400).json({
                        error: "Please enter a valid phone number (e.g. (978) 555-0142 or +19785550142)."
                    });
                    return;
                }

                const phoneConflict = await findConflictingUserByPhone(normalizedPhone, uid);
                if (phoneConflict) {
                    res.status(409).json({
                        code: "PHONE_ALREADY_IN_USE",
                        error: "An account with this phone number already exists. Verify that account to link them together.",
                        conflict: buildConflictSummary(phoneConflict)
                    });
                    return;
                }

                firestoreUpdates.phoneNumber = normalizedPhone;
                memberSync.phoneNumber = normalizedPhone;
                if (authUser.phoneNumber && authUser.phoneNumber === normalizedPhone) {
                    firestoreUpdates.phoneVerified = true;
                    memberSync.phoneVerified = true;
                } else {
                    firestoreUpdates.phoneVerified = false;
                    memberSync.phoneVerified = false;
                }
            }
        }

        if (typeof doNotDisturb === "boolean") {
            firestoreUpdates.doNotDisturb = doNotDisturb;
        }

        if (typeof notifySmsOnMissedCalls === "boolean") {
            firestoreUpdates.notifySmsOnMissedCalls = notifySmsOnMissedCalls;
        }

        if (typeof enableWebCalls === "boolean") {
            firestoreUpdates.enableWebCalls = enableWebCalls;
        }

        if (typeof webStatus === "string") {
            firestoreUpdates.webStatus = webStatus;
            firestoreUpdates.webLastActiveAt = new Date();
        }

        // Always keep Firestore email/phone synced if Auth already holds verified values and body didn't override
        if (
            authUser.email &&
            firestoreUpdates.email === undefined &&
            currentData.email !== authUser.email.toLowerCase()
        ) {
            firestoreUpdates.email = authUser.email.toLowerCase();
            memberSync.email = authUser.email.toLowerCase();
        }
        if (
            authUser.phoneNumber &&
            firestoreUpdates.phoneNumber === undefined &&
            currentData.phoneNumber !== authUser.phoneNumber
        ) {
            firestoreUpdates.phoneNumber = authUser.phoneNumber;
            memberSync.phoneNumber = authUser.phoneNumber;
            firestoreUpdates.phoneVerified = true;
            memberSync.phoneVerified = true;
        }

        if (Object.keys(authUpdates).length > 0) {
            await auth.updateUser(uid, authUpdates);
        }

        await db.collection("users").doc(uid).set(firestoreUpdates, { merge: true });
        await syncUserFieldsToMemberships(uid, memberSync);

        const changedFields = Object.keys(req.body ?? {}).filter((k) => k !== "webStatus");
        if (changedFields.length > 0) {
            void recordAuditLog({
                category: "account",
                action: "account.profile_updated",
                summary: `Updated profile (${changedFields.join(", ")})`,
                actorUid: uid,
                targetId: uid,
                metadata: { changedFields }
            });
        }

        const [updatedDoc, updatedAuth] = await Promise.all([
            db.collection("users").doc(uid).get(),
            auth.getUser(uid).catch(() => authUser)
        ]);
        res.json({
            user: serializeUserResponse(uid, updatedAuth, updatedDoc.data() ?? {})
        });
    } catch (error) {
        console.error("Failed to update user profile", error);
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to update profile." });
    }
});

// GET /users/:uid - Lookup user profile (for team member cards)
router.get("/:uid", async (req: Request, res: Response) => {
    try {
        const uid = getUidParam(req, "uid");
        const userDoc = await db.collection("users").doc(uid).get();

        if (!userDoc.exists) {
            try {
                const authUser = await auth.getUser(uid);
                res.json({
                    uid: authUser.uid,
                    displayName: authUser.displayName ?? null,
                    email: authUser.email ?? null,
                    phoneNumber: authUser.phoneNumber ?? null
                });
                return;
            } catch {
                res.status(404).json({ error: "User not found." });
                return;
            }
        }

        const data = userDoc.data()!;
        res.json({
            uid: userDoc.id,
            displayName: data.displayName ?? null,
            email: data.email ?? null,
            phoneNumber: data.phoneNumber ?? null
        });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to fetch user." });
    }
});

export default router;
