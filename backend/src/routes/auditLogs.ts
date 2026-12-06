import { Router, type Request, type Response } from "express";
import type { QueryDocumentSnapshot } from "firebase-admin/firestore";
import { db } from "../firebase.js";
import { writeRateLimit } from "../middleware/rateLimit.js";
import {
    AUDIT_CATEGORIES,
    AUDIT_MAX_EVENTS,
    AUDIT_RETENTION_DAYS,
    backfillTwilioEventsToAuditLogs,
    pruneAuditLogs,
    recordAuditLog,
    scheduleThrottledPrune,
    type AuditCategory,
    type AuditSeverity
} from "../auditLog.js";

const CLIENT_ALLOWED_CATEGORIES = new Set<AuditCategory>([
    "account",
    "organization",
    "member",
    "event",
    "phone",
    "invite",
    "contact"
]);

function toIsoString(value: unknown): string {
    if (value instanceof Date) return value.toISOString();
    if (
        value &&
        typeof value === "object" &&
        "toDate" in value &&
        typeof (value as { toDate: () => Date }).toDate === "function"
    ) {
        return (value as { toDate: () => Date }).toDate().toISOString();
    }
    if (typeof value === "string") {
        const d = new Date(value);
        if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    return new Date().toISOString();
}

export const clientAuditRouter = Router();

// POST /api/audit-logs - Record authenticated client-initiated audit events
clientAuditRouter.post("/", writeRateLimit, async (req: Request, res: Response) => {
    try {
        const uid = res.locals.user.uid as string;
        const tokenEmail = typeof res.locals.user.email === "string" ? res.locals.user.email : null;
        const tokenName = typeof res.locals.user.name === "string" ? res.locals.user.name : null;

        const { category, action, summary, severity, tenantId, tenantName, targetId, metadata } = req.body ?? {};

        if (typeof category !== "string" || !CLIENT_ALLOWED_CATEGORIES.has(category as AuditCategory)) {
            res.status(400).json({ error: "Invalid audit log category." });
            return;
        }
        if (typeof action !== "string" || !action.trim() || action.trim().length > 100) {
            res.status(400).json({ error: "Valid audit action is required." });
            return;
        }
        if (typeof summary !== "string" || !summary.trim() || summary.trim().length > 400) {
            res.status(400).json({ error: "Valid audit summary is required." });
            return;
        }

        const cleanSeverity: AuditSeverity = severity === "warning" || severity === "error" ? severity : "info";

        await recordAuditLog({
            category: category as AuditCategory,
            action: action.trim(),
            summary: summary.trim(),
            severity: cleanSeverity,
            actorUid: uid,
            actorEmail: tokenEmail,
            actorName: tokenName,
            tenantId: typeof tenantId === "string" && tenantId.trim() ? tenantId.trim().slice(0, 128) : null,
            tenantName: typeof tenantName === "string" && tenantName.trim() ? tenantName.trim().slice(0, 150) : null,
            targetId: typeof targetId === "string" && targetId.trim() ? targetId.trim().slice(0, 150) : null,
            source: "web-client",
            metadata: metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {}
        });

        res.status(201).json({ recorded: true });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to record audit log." });
    }
});

export const adminAuditRouter = Router();

// GET /admin/audit-logs - List, filter, and summarize audit logs (Admin only)
adminAuditRouter.get("/", async (req: Request, res: Response) => {
    try {
        scheduleThrottledPrune();

        let snap = await db.collection("audit_logs").orderBy("createdAt", "desc").limit(AUDIT_MAX_EVENTS).get();

        // Automatically import recent Twilio events once if none exist yet in audit_logs
        const hasAnyTwilio = snap.docs.some((d: QueryDocumentSnapshot) => d.data().category === "twilio");
        if (!hasAnyTwilio) {
            const { imported } = await backfillTwilioEventsToAuditLogs();
            if (imported > 0) {
                snap = await db.collection("audit_logs").orderBy("createdAt", "desc").limit(AUDIT_MAX_EVENTS).get();
            }
        }

        const byCategory: Record<string, number> = {};
        for (const cat of AUDIT_CATEGORIES) byCategory[cat] = 0;

        const bySeverity: Record<AuditSeverity, number> = {
            info: 0,
            warning: 0,
            error: 0
        };

        const tenantsSeen = new Map<string, string>();
        let oldestAt: string | null = null;

        const allEntries = snap.docs.map((docSnap: QueryDocumentSnapshot) => {
            const d = docSnap.data();
            const cat = typeof d.category === "string" ? d.category : "admin";
            const sev: AuditSeverity = d.severity === "warning" || d.severity === "error" ? d.severity : "info";
            const createdAtIso = toIsoString(d.createdAt);

            byCategory[cat] = (byCategory[cat] ?? 0) + 1;
            bySeverity[sev] = (bySeverity[sev] ?? 0) + 1;
            oldestAt = createdAtIso;

            if (typeof d.tenantId === "string" && d.tenantId) {
                tenantsSeen.set(
                    d.tenantId,
                    typeof d.tenantName === "string" && d.tenantName ? d.tenantName : d.tenantId
                );
            }

            return {
                id: docSnap.id,
                category: cat,
                action: String(d.action ?? ""),
                summary: String(d.summary ?? ""),
                severity: sev,
                actorUid: typeof d.actorUid === "string" ? d.actorUid : null,
                actorEmail: typeof d.actorEmail === "string" ? d.actorEmail : null,
                actorName: typeof d.actorName === "string" ? d.actorName : null,
                tenantId: typeof d.tenantId === "string" ? d.tenantId : null,
                tenantName: typeof d.tenantName === "string" ? d.tenantName : null,
                targetId: typeof d.targetId === "string" ? d.targetId : null,
                source: typeof d.source === "string" ? d.source : "backend",
                metadata: d.metadata && typeof d.metadata === "object" ? d.metadata : {},
                createdAt: createdAtIso,
                expiresAt: toIsoString(d.expiresAt)
            };
        });

        // Apply filters
        const categoryFilter = typeof req.query.category === "string" ? req.query.category.trim() : "";
        const severityFilter = typeof req.query.severity === "string" ? req.query.severity.trim() : "";
        const tenantFilter = typeof req.query.tenantId === "string" ? req.query.tenantId.trim() : "";
        const sourceFilter = typeof req.query.source === "string" ? req.query.source.trim() : "";
        const searchFilter = typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : "";
        const sinceHours = Number(req.query.sinceHours ?? 0);
        const rawLimit = Number(req.query.limit ?? 300);
        const limit = Number.isFinite(rawLimit) ? Math.min(AUDIT_MAX_EVENTS, Math.max(1, Math.floor(rawLimit))) : 300;
        const sinceCutoff = Number.isFinite(sinceHours) && sinceHours > 0 ? Date.now() - sinceHours * 3600 * 1000 : 0;

        const filtered = allEntries.filter((entry) => {
            if (categoryFilter && categoryFilter !== "all" && entry.category !== categoryFilter) return false;
            if (severityFilter && severityFilter !== "all" && entry.severity !== severityFilter) return false;
            if (tenantFilter && tenantFilter !== "all" && entry.tenantId !== tenantFilter) return false;
            if (sourceFilter && sourceFilter !== "all" && entry.source !== sourceFilter) return false;
            if (sinceCutoff && Date.parse(entry.createdAt) < sinceCutoff) return false;

            if (searchFilter) {
                const haystack = [
                    entry.action,
                    entry.summary,
                    entry.actorEmail ?? "",
                    entry.actorName ?? "",
                    entry.actorUid ?? "",
                    entry.tenantName ?? "",
                    entry.tenantId ?? "",
                    entry.targetId ?? "",
                    JSON.stringify(entry.metadata)
                ]
                    .join(" ")
                    .toLowerCase();
                if (!haystack.includes(searchFilter)) return false;
            }
            return true;
        });

        res.json({
            logs: filtered.slice(0, limit),
            totalMatched: filtered.length,
            stats: {
                totalStored: allEntries.length,
                maxEvents: AUDIT_MAX_EVENTS,
                retentionDays: AUDIT_RETENTION_DAYS,
                byCategory,
                bySeverity,
                oldestAt,
                tenants: [...tenantsSeen.entries()].map(([id, name]) => ({ id, name }))
            }
        });
    } catch (error) {
        console.error("Failed to fetch admin audit logs:", error);
        res.status(500).json({ error: error instanceof Error ? error.message : "Unable to load audit logs." });
    }
});

// POST /admin/audit-logs/prune - Manually enforce 30-day & 1,000-event retention
adminAuditRouter.post("/prune", async (_req: Request, res: Response) => {
    try {
        const result = await pruneAuditLogs();
        await recordAuditLog({
            category: "admin",
            action: "admin.audit_pruned",
            summary: `Retention cleanup removed ${result.deletedByAge} expired and ${result.deletedByCap} overflow events (${result.remaining} remaining).`,
            actorUid: res.locals.user?.uid ?? null,
            actorEmail: res.locals.user?.email ?? null,
            source: "admin-api",
            metadata: result
        });
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : "Unable to prune audit logs." });
    }
});

// POST /admin/audit-logs/backfill-twilio - Import recent (< 30d) twilio_events into audit_logs
adminAuditRouter.post("/backfill-twilio", async (_req: Request, res: Response) => {
    try {
        const result = await backfillTwilioEventsToAuditLogs();
        res.json(result);
    } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : "Unable to sync Twilio events." });
    }
});
