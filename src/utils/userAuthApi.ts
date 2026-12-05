import type { User } from "firebase/auth";
import { getFirebaseAppCheckToken } from "../firebase";

const apiUrl = import.meta.env.VITE_API_URL ?? "https://api.partyline.lucasbacchi.com";

export type ConflictSummary = {
    maskedEmail: string | null;
    maskedPhone: string | null;
    providers: string[];
};

export class UserProfileConflictError extends Error {
    code: "EMAIL_ALREADY_IN_USE" | "PHONE_ALREADY_IN_USE";
    conflict: ConflictSummary;

    constructor(message: string, code: "EMAIL_ALREADY_IN_USE" | "PHONE_ALREADY_IN_USE", conflict: ConflictSummary) {
        super(message);
        this.name = "UserProfileConflictError";
        this.code = code;
        this.conflict = conflict;
    }
}

async function getAuthHeaders(user: User): Promise<Record<string, string>> {
    const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
    return {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`,
        "X-Firebase-AppCheck": appCheckToken
    };
}

export type ReconcileAuthResponse =
    | {
          status: "ok";
          isNewUser: boolean;
          user: Record<string, unknown>;
      }
    | {
          status: "unregistered_phone";
          phoneNumber: string | null;
      }
    | {
          status: "conflict_existing_account";
          conflictReason: "phone" | "email";
          conflict: ConflictSummary;
      };

export async function reconcileAuthSession(
    user: User,
    params: {
        mode: "signin" | "signup";
        displayName?: string;
        phoneNumber?: string;
        email?: string;
        allowCreate?: boolean;
    }
): Promise<ReconcileAuthResponse> {
    const headers = await getAuthHeaders(user);
    const res = await fetch(`${apiUrl}/api/users/reconcile-auth`, {
        method: "POST",
        headers,
        body: JSON.stringify(params)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.error || "Unable to reconcile account.");
    }
    return data as ReconcileAuthResponse;
}

export async function checkAccountAvailability(
    user: User,
    params: { email?: string; phoneNumber?: string }
): Promise<{
    emailAvailable: boolean;
    emailConflict: ConflictSummary | null;
    phoneAvailable: boolean;
    phoneConflict: ConflictSummary | null;
    normalizedPhone: string | null;
}> {
    const headers = await getAuthHeaders(user);
    const res = await fetch(`${apiUrl}/api/users/check-availability`, {
        method: "POST",
        headers,
        body: JSON.stringify(params)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.error || "Unable to verify email/phone availability.");
    }
    return data;
}

export async function mergeVerifiedAccounts(
    currentUser: User,
    otherIdToken: string,
    preferKeep: "current" | "other" | "auto" = "auto"
): Promise<{
    success: boolean;
    survivingUid: string;
    retiredUid: string | null;
    switchedAccount: boolean;
}> {
    const headers = await getAuthHeaders(currentUser);
    const res = await fetch(`${apiUrl}/api/users/merge-accounts`, {
        method: "POST",
        headers,
        body: JSON.stringify({ otherIdToken, preferKeep })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new Error(data.error || "Unable to merge accounts.");
    }
    return data;
}

export async function cancelTempAccount(user: User): Promise<void> {
    const headers = await getAuthHeaders(user);
    await fetch(`${apiUrl}/api/users/cancel-temp-account`, {
        method: "POST",
        headers
    }).catch(() => {});
}

export async function patchCurrentUserProfile(
    user: User,
    updates: Record<string, unknown>
): Promise<Record<string, unknown>> {
    const headers = await getAuthHeaders(user);
    const res = await fetch(`${apiUrl}/api/users/me`, {
        method: "PATCH",
        headers,
        body: JSON.stringify(updates)
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && (data.code === "EMAIL_ALREADY_IN_USE" || data.code === "PHONE_ALREADY_IN_USE")) {
        throw new UserProfileConflictError(
            data.error || "This contact is already used by another account.",
            data.code,
            data.conflict
        );
    }
    if (!res.ok) {
        throw new Error(data.error || "Unable to update profile.");
    }
    return data.user ?? data;
}
