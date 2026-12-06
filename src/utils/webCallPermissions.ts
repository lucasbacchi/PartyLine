export type IdlePermissionState = "granted" | "prompt" | "denied" | "unsupported";
export type NotificationPermissionState = "granted" | "default" | "denied" | "unsupported";
export type MicPermissionState = "granted" | "prompt" | "denied" | "unknown";

export interface IdleDetectorInstance extends EventTarget {
    userState: "active" | "idle" | null;
    screenState: "locked" | "unlocked" | null;
    start(options?: { threshold?: number; signal?: AbortSignal }): Promise<void>;
}

export interface IdleDetectorConstructor {
    new (): IdleDetectorInstance;
    requestPermission(): Promise<"granted" | "denied">;
}

export interface DocumentPictureInPictureController extends EventTarget {
    window: Window | null;
    requestWindow(options?: { width?: number; height?: number; disallowReturnToOpener?: boolean }): Promise<Window>;
}

declare global {
    interface Window {
        IdleDetector?: IdleDetectorConstructor;
        documentPictureInPicture?: DocumentPictureInPictureController;
    }
}

export function isIdleDetectionSupported(): boolean {
    return typeof window !== "undefined" && typeof window.IdleDetector === "function";
}

export function isNotificationsSupported(): boolean {
    return typeof window !== "undefined" && "Notification" in window;
}

export function isDocumentPipSupported(): boolean {
    return typeof window !== "undefined" && typeof window.documentPictureInPicture?.requestWindow === "function";
}

export async function queryIdleDetectionPermission(): Promise<IdlePermissionState> {
    if (!isIdleDetectionSupported()) return "unsupported";
    if (typeof navigator === "undefined" || !navigator.permissions?.query) {
        return "prompt";
    }
    try {
        const status = await navigator.permissions.query({
            name: "idle-detection" as PermissionName
        });
        if (status.state === "granted" || status.state === "denied" || status.state === "prompt") {
            return status.state;
        }
        return "prompt";
    } catch {
        return "prompt";
    }
}

export function queryNotificationPermission(): NotificationPermissionState {
    if (!isNotificationsSupported()) return "unsupported";
    return Notification.permission;
}

export async function queryMicPermission(): Promise<MicPermissionState> {
    if (typeof navigator === "undefined") return "unknown";
    if (!navigator.permissions?.query) return "unknown";
    try {
        const status = await navigator.permissions.query({
            name: "microphone" as PermissionName
        });
        if (status.state === "granted" || status.state === "denied" || status.state === "prompt") {
            return status.state;
        }
        return "unknown";
    } catch {
        return "unknown";
    }
}

export async function requestIdleDetectionPermission(): Promise<IdlePermissionState> {
    if (!isIdleDetectionSupported() || !window.IdleDetector) return "unsupported";
    try {
        const result = await window.IdleDetector.requestPermission();
        return result === "granted" ? "granted" : "denied";
    } catch {
        return await queryIdleDetectionPermission();
    }
}

export async function requestNotificationPermission(): Promise<NotificationPermissionState> {
    if (!isNotificationsSupported()) return "unsupported";
    try {
        return await Notification.requestPermission();
    } catch {
        return Notification.permission;
    }
}

export async function requestMicPermission(): Promise<MicPermissionState> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
        return "unknown";
    }
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
        return "granted";
    } catch (err) {
        const name = err instanceof DOMException ? err.name : "";
        if (name === "NotAllowedError" || name === "PermissionDeniedError") {
            return "denied";
        }
        return await queryMicPermission();
    }
}

const CALL_NOTIFICATION_TAG = "partyline-incoming-call";

let swRegistrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
let fallbackNotificationRef: Notification | null = null;

export function registerCallServiceWorker(): Promise<ServiceWorkerRegistration | null> {
    if (typeof window === "undefined" || typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
        return Promise.resolve(null);
    }
    if (!swRegistrationPromise) {
        swRegistrationPromise = navigator.serviceWorker
            .register("/sw.js")
            .then((reg) => reg)
            .catch(() => null);
    }
    return swRegistrationPromise;
}

export async function showIncomingCallNotification(params: {
    callerLabel: string;
    lineLabel: string;
    callSid?: string | null;
}): Promise<void> {
    if (!isNotificationsSupported() || Notification.permission !== "granted") {
        return;
    }

    const title = `Incoming Call: ${params.callerLabel}`;
    const body = `Line: ${params.lineLabel}. Click to open PartyLine and answer.`;

    try {
        const reg = await registerCallServiceWorker();
        if (reg && typeof reg.showNotification === "function") {
            const options: NotificationOptions & {
                renotify?: boolean;
                actions?: Array<{ action: string; title: string }>;
            } = {
                body,
                icon: "/apple-touch-icon.png",
                badge: "/favicon-32x32.png",
                tag: CALL_NOTIFICATION_TAG,
                renotify: true,
                requireInteraction: true,
                data: { callSid: params.callSid ?? null },
                actions: [
                    { action: "accept", title: "Accept Call" },
                    { action: "decline", title: "Decline" }
                ]
            };
            await reg.showNotification(title, options);
            return;
        }
    } catch {
        // Fall through to standard Notification API
    }

    try {
        if (fallbackNotificationRef) {
            fallbackNotificationRef.close();
        }
        const notif = new Notification(title, {
            body,
            icon: "/apple-touch-icon.png",
            tag: CALL_NOTIFICATION_TAG,
            requireInteraction: true
        });
        notif.onclick = () => {
            try {
                window.focus();
            } catch {
                // ignore
            }
            notif.close();
        };
        fallbackNotificationRef = notif;
    } catch {
        // ignore notification errors
    }
}

export async function closeIncomingCallNotification(): Promise<void> {
    if (fallbackNotificationRef) {
        try {
            fallbackNotificationRef.close();
        } catch {
            // ignore
        }
        fallbackNotificationRef = null;
    }

    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
        try {
            const reg = await navigator.serviceWorker.getRegistration("/sw.js");
            if (reg && typeof reg.getNotifications === "function") {
                const active = await reg.getNotifications({ tag: CALL_NOTIFICATION_TAG });
                active.forEach((n) => n.close());
            }
        } catch {
            // ignore
        }
    }
}
