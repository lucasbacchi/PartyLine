import type { User } from "firebase/auth";
import { getFirebaseAppCheckToken } from "../firebase";
import { getApiBaseUrl } from "./apiUrl";

export type ClientAuditCategory = "account" | "organization" | "member" | "event" | "phone" | "invite" | "contact";
export type ClientAuditSeverity = "info" | "warning" | "error";

export async function logClientAuditEvent(
    user: User | null | undefined,
    params: {
        category: ClientAuditCategory;
        action: string;
        summary: string;
        severity?: ClientAuditSeverity;
        tenantId?: string | null;
        tenantName?: string | null;
        targetId?: string | null;
        metadata?: Record<string, unknown>;
    }
): Promise<void> {
    if (!user) return;
    try {
        const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
        await fetch(`${getApiBaseUrl()}/api/audit-logs`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${idToken}`,
                "X-Firebase-AppCheck": appCheckToken
            },
            body: JSON.stringify(params)
        });
    } catch {
        // Best-effort client audit logging; never fail primary user action
    }
}
