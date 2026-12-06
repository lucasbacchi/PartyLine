import type { User } from "firebase/auth";
import { getFirebaseAppCheckToken } from "./firebase";
import { getApiBaseUrl } from "./utils/apiUrl";

export type TwilioCallHistoryItem = {
    sid: string;
    from: string;
    to: string;
    status: string;
    direction: string;
    duration: number | null;
    createdAt: string | null;
    startedAt: string | null;
    recordingSid?: string | null;
    recordingUrl?: string | null;
    recordingDuration?: number | null;
    transcriptionText?: string | null;
    isVoicemail?: boolean;
    callerName?: string | null;
    eventId?: string | null;
};

export type TwilioTextHistoryItem = {
    sid: string;
    from: string;
    to: string;
    body: string;
    status: string;
    direction: string;
    createdAt: string | null;
    sentAt: string | null;
    sentByName?: string | null;
    via?: "web" | "sms-proxy" | "auto-reply" | null;
};

type HistoryResponse = {
    calls?: TwilioCallHistoryItem[];
    messages?: TwilioTextHistoryItem[];
    error?: string;
};

async function requestHistory(
    user: User,
    tenantId: string,
    resource: "calls" | "texts",
    signal?: AbortSignal
): Promise<HistoryResponse> {
    const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
    const response = await fetch(
        `${getApiBaseUrl()}/api/tenants/${encodeURIComponent(tenantId)}/${resource}?limit=50`,
        {
            headers: {
                Authorization: `Bearer ${idToken}`,
                "X-Firebase-AppCheck": appCheckToken
            },
            signal
        }
    );
    const body = (await response.json()) as HistoryResponse;
    if (!response.ok) {
        throw new Error(body.error ?? `Unable to load ${resource} from Twilio.`);
    }
    return body;
}

export async function fetchTwilioCalls(
    user: User,
    tenantId: string,
    signal?: AbortSignal
): Promise<TwilioCallHistoryItem[]> {
    const body = await requestHistory(user, tenantId, "calls", signal);
    if (!Array.isArray(body.calls)) throw new Error("The call history response was invalid.");
    return body.calls;
}

export async function fetchTwilioTexts(
    user: User,
    tenantId: string,
    signal?: AbortSignal
): Promise<TwilioTextHistoryItem[]> {
    const body = await requestHistory(user, tenantId, "texts", signal);
    if (!Array.isArray(body.messages)) throw new Error("The text history response was invalid.");
    return body.messages;
}

export async function sendTwilioText(
    user: User,
    tenantId: string,
    to: string,
    bodyText: string
): Promise<TwilioTextHistoryItem> {
    const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
    const response = await fetch(`${getApiBaseUrl()}/api/tenants/${encodeURIComponent(tenantId)}/texts`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${idToken}`,
            "X-Firebase-AppCheck": appCheckToken
        },
        body: JSON.stringify({ to, body: bodyText })
    });

    const data = await response.json();
    if (!response.ok) {
        throw new Error(data.error ?? "Failed to send text message.");
    }
    return data.message as TwilioTextHistoryItem;
}

export async function initiateTwilioCall(
    user: User,
    tenantId: string,
    to: string,
    memberPhone?: string
): Promise<{ sid: string; status: string }> {
    const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
    const response = await fetch(`${getApiBaseUrl()}/api/tenants/${encodeURIComponent(tenantId)}/calls`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${idToken}`,
            "X-Firebase-AppCheck": appCheckToken
        },
        body: JSON.stringify({ to, memberPhone })
    });

    const data = await response.json();
    if (!response.ok) {
        throw new Error(data.error ?? "Failed to initiate call back.");
    }
    return data.call;
}

export type TwilioVoiceTokenResponse = {
    token: string;
    identity: string;
    twimlAppSid: string;
    tenantPhoneNumber: string;
};

export async function fetchRecordingAudioBlobUrl(
    user: User,
    tenantId: string,
    recordingSid: string,
    signal?: AbortSignal
): Promise<string> {
    const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
    const response = await fetch(
        `${getApiBaseUrl()}/api/tenants/${encodeURIComponent(tenantId)}/recordings/${encodeURIComponent(recordingSid)}/audio`,
        {
            headers: {
                Authorization: `Bearer ${idToken}`,
                "X-Firebase-AppCheck": appCheckToken
            },
            signal
        }
    );
    if (!response.ok) {
        const errBody = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || "Unable to load voicemail audio.");
    }
    const blob = await response.blob();
    return URL.createObjectURL(blob);
}

export async function fetchTwilioVoiceToken(user: User, tenantId: string): Promise<TwilioVoiceTokenResponse> {
    const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
    const response = await fetch(`${getApiBaseUrl()}/api/tenants/${encodeURIComponent(tenantId)}/voice/token`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${idToken}`,
            "X-Firebase-AppCheck": appCheckToken
        }
    });

    const data = await response.json();
    if (!response.ok) {
        throw new Error(data.error ?? "Failed to acquire in-browser voice token.");
    }
    return data as TwilioVoiceTokenResponse;
}

export function formatHistoryTimestamp(value: string | null): string {
    if (!value) return "Date unavailable";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "Date unavailable" : date.toLocaleString();
}

export async function startAdHocCallRecording(
    user: User,
    tenantId: string,
    callSid: string
): Promise<{ sid: string; status: string }> {
    const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
    const response = await fetch(
        `${getApiBaseUrl()}/api/tenants/${encodeURIComponent(tenantId)}/calls/${encodeURIComponent(callSid)}/record`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${idToken}`,
                "X-Firebase-AppCheck": appCheckToken
            }
        }
    );
    const data = await response.json();
    if (!response.ok) {
        throw new Error(data.error ?? "Failed to start call recording.");
    }
    return data.recording as { sid: string; status: string };
}

export async function stopAdHocCallRecording(
    user: User,
    tenantId: string,
    callSid: string,
    recordingSid: string
): Promise<{ sid: string; status: string }> {
    const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
    const response = await fetch(
        `${getApiBaseUrl()}/api/tenants/${encodeURIComponent(tenantId)}/calls/${encodeURIComponent(callSid)}/recordings/${encodeURIComponent(recordingSid)}/stop`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${idToken}`,
                "X-Firebase-AppCheck": appCheckToken
            }
        }
    );
    const data = await response.json();
    if (!response.ok) {
        throw new Error(data.error ?? "Failed to stop call recording.");
    }
    return data.recording as { sid: string; status: string };
}
