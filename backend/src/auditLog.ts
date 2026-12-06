import type { QueryDocumentSnapshot } from "firebase-admin/firestore";
import { auth, db } from "./firebase.js";

export const AUDIT_CATEGORIES = [
    "twilio",
    "account",
    "organization",
    "member",
    "event",
    "phone",
    "invite",
    "contact",
    "admin"
] as const;

export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];
export type AuditSeverity = "info" | "warning" | "error";
export type AuditSource = "backend" | "twilio-webhook" | "web-client" | "admin-api";

export const AUDIT_RETENTION_DAYS = 30;
export const AUDIT_MAX_EVENTS = 1000;
const PRUNE_THROTTLE_MS = 15 * 60_000;

let lastPruneTimestamp = 0;
let activePrunePromise: Promise<{ deletedByAge: number; deletedByCap: number; remaining: number }> | null = null;

export interface AuditLogInput {
    category: AuditCategory;
    action: string;
    summary: string;
    severity?: AuditSeverity;
    actorUid?: string | null;
    actorEmail?: string | null;
    actorName?: string | null;
    tenantId?: string | null;
    tenantName?: string | null;
    targetId?: string | null;
    source?: AuditSource;
    metadata?: Record<string, unknown>;
    createdAt?: Date;
}

function sanitizeMetadata(value: unknown, depth = 0): unknown {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") return value.slice(0, 1000);
    if (typeof value === "number" || typeof value === "boolean") return value;
    if (value instanceof Date) return value.toISOString();
    if (depth >= 4) return "[truncated]";

    if (Array.isArray(value)) {
        return value.slice(0, 30).map((item) => sanitizeMetadata(item, depth + 1));
    }

    if (typeof value === "object") {
        const out: Record<string, unknown> = {};
        const entries = Object.entries(value as Record<string, unknown>).slice(0, 40);
        for (const [k, v] of entries) {
            if (v === undefined) continue;
            // Never accidentally persist secrets/tokens in audit logs
            const lowerKey = k.toLowerCase();
            if (lowerKey.includes("password") || lowerKey.includes("token") || lowerKey.includes("secret")) {
                out[k] = "[redacted]";
            } else {
                out[k] = sanitizeMetadata(v, depth + 1);
            }
        }
        return out;
    }

    return String(value).slice(0, 500);
}

async function resolveActorInfo(uid: string): Promise<{ email: string | null; name: string | null }> {
    try {
        const [userDoc, authUser] = await Promise.all([
            db.collection("users").doc(uid).get(),
            auth.getUser(uid).catch(() => null)
        ]);
        const data = userDoc.exists ? userDoc.data() : null;
        const email = (typeof data?.email === "string" && data.email.trim()) || authUser?.email?.toLowerCase() || null;
        const name =
            (typeof data?.displayName === "string" && data.displayName.trim()) || authUser?.displayName || null;
        return { email, name };
    } catch {
        return { email: null, name: null };
    }
}

async function resolveTenantName(tenantId: string): Promise<string | null> {
    try {
        const docSnap = await db.collection("tenants").doc(tenantId).get();
        const name = docSnap.data()?.name;
        return typeof name === "string" && name.trim() ? name.trim() : null;
    } catch {
        return null;
    }
}

async function deleteDocRefsInBatches(refs: FirebaseFirestore.DocumentReference[]): Promise<number> {
    if (refs.length === 0) return 0;
    const CHUNK = 400;
    let deleted = 0;
    for (let i = 0; i < refs.length; i += CHUNK) {
        const batch = db.batch();
        const slice = refs.slice(i, i + CHUNK);
        for (const ref of slice) {
            batch.delete(ref);
        }
        await batch.commit();
        deleted += slice.length;
    }
    return deleted;
}

/**
 * Deletes audit log entries older than 30 days and trims any entries beyond the newest 1,000.
 */
export async function pruneAuditLogs(): Promise<{ deletedByAge: number; deletedByCap: number; remaining: number }> {
    if (activePrunePromise) {
        return activePrunePromise;
    }

    activePrunePromise = (async () => {
        try {
            const now = Date.now();
            const cutoff = new Date(now - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000);

            // 1. Delete expired entries (> 30 days) in bounded batches
            const expiredSnap = await db.collection("audit_logs").where("createdAt", "<", cutoff).limit(400).get();
            const deletedByAge = await deleteDocRefsInBatches(
                expiredSnap.docs.map((d: QueryDocumentSnapshot) => d.ref)
            );

            // 2. Check total count cheaply (1 read per 1,000 entries) before fetching any overflow docs to delete
            const countSnap = await db.collection("audit_logs").count().get();
            const totalCount = countSnap.data().count;

            let deletedByCap = 0;
            if (totalCount > AUDIT_MAX_EVENTS) {
                const excess = Math.min(400, totalCount - AUDIT_MAX_EVENTS);
                const overflowSnap = await db
                    .collection("audit_logs")
                    .orderBy("createdAt", "asc")
                    .limit(excess)
                    .select("createdAt")
                    .get();
                deletedByCap = await deleteDocRefsInBatches(overflowSnap.docs.map((d: QueryDocumentSnapshot) => d.ref));
            }

            lastPruneTimestamp = Date.now();
            return {
                deletedByAge,
                deletedByCap,
                remaining: Math.max(0, totalCount - deletedByCap)
            };
        } finally {
            activePrunePromise = null;
        }
    })();

    return activePrunePromise;
}

export function scheduleThrottledPrune(): void {
    if (Date.now() - lastPruneTimestamp < PRUNE_THROTTLE_MS) return;
    pruneAuditLogs().catch((err) => console.warn("Background audit log prune warning:", err));
}

/**
 * Records an audit log event in Firestore `audit_logs` and triggers retention pruning.
 * Never throws so auditing never breaks primary request execution.
 */
export async function recordAuditLog(input: AuditLogInput): Promise<void> {
    try {
        const now = input.createdAt ?? new Date();
        const expiresAt = new Date(now.getTime() + AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000);

        let actorEmail = input.actorEmail ?? null;
        let actorName = input.actorName ?? null;
        if (input.actorUid && (!actorEmail || !actorName)) {
            const resolved = await resolveActorInfo(input.actorUid);
            actorEmail = actorEmail ?? resolved.email;
            actorName = actorName ?? resolved.name;
        }

        let tenantName = input.tenantName ?? null;
        if (input.tenantId && !tenantName) {
            tenantName = await resolveTenantName(input.tenantId);
        }

        const sanitizedMeta =
            input.metadata && typeof input.metadata === "object"
                ? (sanitizeMetadata(input.metadata) as Record<string, unknown>)
                : {};

        await db.collection("audit_logs").add({
            category: input.category,
            action: input.action.slice(0, 100),
            summary: input.summary.slice(0, 400),
            severity: input.severity ?? "info",
            actorUid: input.actorUid ?? null,
            actorEmail,
            actorName,
            tenantId: input.tenantId ?? null,
            tenantName,
            targetId: input.targetId ?? null,
            source: input.source ?? "backend",
            metadata: sanitizedMeta,
            createdAt: now,
            expiresAt
        });

        scheduleThrottledPrune();
    } catch (err) {
        console.warn("Failed to record audit log:", err);
    }
}

function toJsDate(value: unknown): Date {
    if (value instanceof Date) return value;
    if (
        value &&
        typeof value === "object" &&
        "toDate" in value &&
        typeof (value as { toDate: () => Date }).toDate === "function"
    ) {
        return (value as { toDate: () => Date }).toDate();
    }
    if (typeof value === "string" || typeof value === "number") {
        const parsed = new Date(value);
        if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    return new Date();
}

/**
 * Imports recent (< 30 days) entries from `twilio_events` that are not yet in `audit_logs`,
 * deduplicating by `metadata.twilioEventDocId`.
 */
export async function backfillTwilioEventsToAuditLogs(): Promise<{ imported: number }> {
    const cutoff = new Date(Date.now() - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const [twilioSnap, existingAuditSnap, tenantsSnap] = await Promise.all([
        db.collection("twilio_events").orderBy("receivedAt", "desc").limit(500).get(),
        db.collection("audit_logs").where("category", "==", "twilio").get(),
        db.collection("tenants").select("name").get()
    ]);

    const tenantNames = new Map<string, string>();
    for (const t of tenantsSnap.docs) {
        const name = t.data()?.name;
        if (typeof name === "string" && name.trim()) tenantNames.set(t.id, name.trim());
    }

    const existingDocIds = new Set<string>();
    const existingSids = new Set<string>();
    for (const d of existingAuditSnap.docs) {
        const meta = d.data()?.metadata as Record<string, unknown> | undefined;
        if (typeof meta?.twilioEventDocId === "string") existingDocIds.add(meta.twilioEventDocId);
        if (typeof d.data()?.targetId === "string") existingSids.add(d.data().targetId);
    }

    const toImport: Array<{ docId: string; data: Record<string, unknown>; createdAt: Date }> = [];
    for (const d of twilioSnap.docs) {
        const data = d.data();
        const createdAt = toJsDate(data.receivedAt);
        if (createdAt < cutoff) continue;
        if (existingDocIds.has(d.id)) continue;
        if (typeof data.sid === "string" && data.sid && existingSids.has(data.sid)) continue;
        toImport.push({ docId: d.id, data, createdAt });
    }

    if (toImport.length === 0) {
        return { imported: 0 };
    }

    const CHUNK = 400;
    let imported = 0;
    for (let i = 0; i < toImport.length; i += CHUNK) {
        const batch = db.batch();
        const slice = toImport.slice(i, i + CHUNK);
        for (const item of slice) {
            const d = item.data;
            const type = d.type === "call" ? "call" : "sms";
            const direction = typeof d.direction === "string" ? d.direction : "inbound";
            const from = typeof d.from === "string" ? d.from : "Unknown";
            const to = typeof d.to === "string" ? d.to : "Unknown";
            const tenantId = typeof d.tenantId === "string" ? d.tenantId : null;
            const proxyStatus = typeof d.proxyStatus === "string" ? d.proxyStatus : null;

            let action = `${type}.${direction}`;
            let summary = `${type.toUpperCase()} (${direction}): ${from} → ${to}`;
            if (type === "sms" && proxyStatus) {
                action = `sms.${proxyStatus}`;
                summary = `SMS (${proxyStatus.replaceAll("_", " ")}): ${from} → ${to}`;
            }

            const ref = db.collection("audit_logs").doc();
            batch.set(ref, {
                category: "twilio",
                action: action.slice(0, 100),
                summary: summary.slice(0, 400),
                severity: proxyStatus === "proxy_failed" ? "error" : "info",
                actorUid:
                    typeof d.sentByUid === "string"
                        ? d.sentByUid
                        : typeof d.proxiedFromHostUid === "string"
                          ? d.proxiedFromHostUid
                          : null,
                actorEmail: null,
                actorName:
                    typeof d.sentByName === "string"
                        ? d.sentByName
                        : typeof d.proxiedFromHostName === "string"
                          ? d.proxiedFromHostName
                          : null,
                tenantId,
                tenantName: tenantId ? (tenantNames.get(tenantId) ?? null) : null,
                targetId: typeof d.sid === "string" ? d.sid : item.docId,
                source: "twilio-webhook",
                metadata: sanitizeMetadata({
                    twilioEventDocId: item.docId,
                    type,
                    direction,
                    from,
                    to,
                    status: d.status ?? null,
                    proxyStatus,
                    proxiedTo: d.proxiedTo ?? null,
                    eventId: d.eventId ?? null,
                    isProxyRelay: d.isProxyRelay === true,
                    bodyPreview: typeof d.body === "string" ? d.body.slice(0, 160) : null
                }) as Record<string, unknown>,
                createdAt: item.createdAt,
                expiresAt: new Date(item.createdAt.getTime() + AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000)
            });
            imported++;
        }
        await batch.commit();
    }

    await pruneAuditLogs();
    return { imported };
}
