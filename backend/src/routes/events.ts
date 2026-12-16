import { Router, type Request, type Response } from "express";
import type { QueryDocumentSnapshot } from "firebase-admin/firestore";
import { db } from "../firebase.js";
import { getTenantIdParam, getParam, requireTenantAdmin, requireTenantMember } from "../middleware/tenantAuth.js";
import { writeRateLimit } from "../middleware/rateLimit.js";
import { recordAuditLog } from "../auditLog.js";

const router = Router({ mergeParams: true });

function parseDate(value: unknown, fieldName: string): Date {
    if (!value) {
        throw new Error(`${fieldName} is required.`);
    }
    const d = new Date(value as string | number);
    if (isNaN(d.getTime())) {
        throw new Error(`${fieldName} must be a valid date.`);
    }
    return d;
}

const WEEKDAY_MAP: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6
};

function getZonedClockParts(
    date: Date,
    timeZone?: string
): { year: number; month: number; day: number; dayOfWeek: number; minutesOfDay: number } {
    if (timeZone) {
        try {
            const parts = new Intl.DateTimeFormat("en-US", {
                timeZone,
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
                weekday: "short",
                hour: "2-digit",
                minute: "2-digit",
                hour12: false
            }).formatToParts(date);
            const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
            const hourRaw = Number(get("hour"));
            const hour = hourRaw === 24 ? 0 : hourRaw;
            const minute = Number(get("minute"));
            const dayOfWeek = WEEKDAY_MAP[get("weekday")] ?? date.getDay();
            return {
                year: Number(get("year")),
                month: Number(get("month")),
                day: Number(get("day")),
                dayOfWeek,
                minutesOfDay: hour * 60 + minute
            };
        } catch {
            // Fall back to server local timezone if configured timezone is invalid
        }
    }

    return {
        year: date.getFullYear(),
        month: date.getMonth() + 1,
        day: date.getDate(),
        dayOfWeek: date.getDay(),
        minutesOfDay: date.getHours() * 60 + date.getMinutes()
    };
}

function toTimestampMs(value: unknown): number {
    if (!value) return 0;
    if (value instanceof Date) return value.getTime();
    if (
        typeof value === "object" &&
        value !== null &&
        "toDate" in value &&
        typeof (value as { toDate: () => Date }).toDate === "function"
    ) {
        return (value as { toDate: () => Date }).toDate().getTime();
    }
    const parsed = new Date(value as string | number).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
}

export function isEventCurrentlyActive(
    data: Record<string, unknown>,
    now: Date = new Date(),
    timeZone?: string
): boolean {
    const startDate =
        data.start && typeof (data.start as { toDate?: () => Date }).toDate === "function"
            ? (data.start as { toDate: () => Date }).toDate()
            : new Date(data.start as string | number);
    const endDate =
        data.end && typeof (data.end as { toDate?: () => Date }).toDate === "function"
            ? (data.end as { toDate: () => Date }).toDate()
            : new Date(data.end as string | number);

    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
        return false;
    }

    const recurrence = (data.recurrence as string) || "none";
    if (recurrence === "none") {
        return now >= startDate && now <= endDate;
    }

    const nowClock = getZonedClockParts(now, timeZone);
    const startClock = getZonedClockParts(startDate, timeZone);
    const endClock = getZonedClockParts(endDate, timeZone);

    const recEnd =
        data.recurrenceEndDate && typeof (data.recurrenceEndDate as { toDate?: () => Date }).toDate === "function"
            ? (data.recurrenceEndDate as { toDate: () => Date }).toDate()
            : data.recurrenceEndDate
              ? new Date(data.recurrenceEndDate as string | number)
              : null;

    if (recEnd && !Number.isNaN(recEnd.getTime())) {
        const recEndClock = getZonedClockParts(recEnd, timeZone);
        const nowKey = nowClock.year * 10000 + nowClock.month * 100 + nowClock.day;
        const recEndKey = recEndClock.year * 10000 + recEndClock.month * 100 + recEndClock.day;
        if (nowKey > recEndKey) return false;
    }

    const nowDateKey = nowClock.year * 10000 + nowClock.month * 100 + nowClock.day;
    const startDateKey = startClock.year * 10000 + startClock.month * 100 + startClock.day;
    if (nowDateKey < startDateKey) return false;

    if (recurrence === "weekly") {
        const days = Array.isArray(data.daysOfWeek) ? (data.daysOfWeek as number[]) : [];
        if (!days.includes(nowClock.dayOfWeek)) return false;
    } else if (recurrence === "weekdays") {
        if (nowClock.dayOfWeek === 0 || nowClock.dayOfWeek === 6) return false;
    }

    if (endClock.minutesOfDay >= startClock.minutesOfDay) {
        return nowClock.minutesOfDay >= startClock.minutesOfDay && nowClock.minutesOfDay <= endClock.minutesOfDay;
    } else {
        return nowClock.minutesOfDay >= startClock.minutesOfDay || nowClock.minutesOfDay <= endClock.minutesOfDay;
    }
}

export function selectActiveEventDoc(
    docs: QueryDocumentSnapshot[],
    now: Date = new Date(),
    timeZone?: string
): QueryDocumentSnapshot | null {
    const active = docs.filter((d) => !d.data().isDeleted && isEventCurrentlyActive(d.data(), now, timeZone));
    if (active.length === 0) return null;
    if (active.length === 1) return active[0];

    active.sort((a, b) => {
        const aData = a.data();
        const bData = b.data();
        const aOneTime = ((aData.recurrence as string) || "none") === "none" ? 1 : 0;
        const bOneTime = ((bData.recurrence as string) || "none") === "none" ? 1 : 0;
        if (aOneTime !== bOneTime) return bOneTime - aOneTime;
        const aUpdated = toTimestampMs(aData.updatedAt ?? aData.createdAt ?? aData.start);
        const bUpdated = toTimestampMs(bData.updatedAt ?? bData.createdAt ?? bData.start);
        return bUpdated - aUpdated;
    });

    return active[0];
}

// GET /tenants/:tenantId/events - List events
router.get("/", requireTenantMember, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const { status, filter } = req.query;

        const snapshot = await db
            .collection("tenants")
            .doc(tenantId)
            .collection("events")
            .orderBy("start", "asc")
            .get();

        interface EventListItem {
            id: string;
            status: "active" | "upcoming" | "past";
            [key: string]: unknown;
        }

        const now = new Date();
        const events = snapshot.docs
            .filter((doc: QueryDocumentSnapshot) => !doc.data().isDeleted)
            .map((doc: QueryDocumentSnapshot): EventListItem => {
                const data = doc.data();
                const startDate = data.start?.toDate ? data.start.toDate() : new Date(data.start);
                const endDate = data.end?.toDate ? data.end.toDate() : new Date(data.end);

                let eventStatus: "active" | "upcoming" | "past" = "past";
                if (isEventCurrentlyActive(data, now)) {
                    eventStatus = "active";
                } else if (data.recurrence && data.recurrence !== "none") {
                    const recEnd = data.recurrenceEndDate?.toDate
                        ? data.recurrenceEndDate.toDate()
                        : data.recurrenceEndDate
                          ? new Date(data.recurrenceEndDate)
                          : null;
                    if (recEnd) {
                        const endOfDay = new Date(recEnd);
                        endOfDay.setHours(23, 59, 59, 999);
                        eventStatus = now > endOfDay ? "past" : "upcoming";
                    } else {
                        eventStatus = "upcoming";
                    }
                } else if (now < startDate) {
                    eventStatus = "upcoming";
                }

                return {
                    id: doc.id,
                    ...data,
                    start: startDate.toISOString(),
                    end: endDate.toISOString(),
                    status: eventStatus
                };
            })
            .filter((e: EventListItem) => {
                const targetFilter = (status as string) || (filter as string);
                if (!targetFilter || targetFilter === "all") return true;
                if (targetFilter === "past") return e.status === "past";
                if (targetFilter === "upcoming") return e.status !== "past";
                if (targetFilter === "active") return e.status === "active";
                return true;
            });

        res.json({ events });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to list events." });
    }
});

// GET /tenants/:tenantId/events/current - Get active event & on-duty hosts right now
router.get("/current", requireTenantMember, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const now = new Date();

        const snapshot = await db.collection("tenants").doc(tenantId).collection("events").get();

        const activeEventDoc = snapshot.docs.find((doc: QueryDocumentSnapshot) => {
            if (doc.data().isDeleted) return false;
            return isEventCurrentlyActive(doc.data(), now);
        });

        if (!activeEventDoc) {
            res.json({ event: null, message: "No active event on duty right now." });
            return;
        }

        const data = activeEventDoc.data();
        res.json({
            event: {
                id: activeEventDoc.id,
                ...data,
                start: data.start?.toDate ? data.start.toDate().toISOString() : data.start,
                end: data.end?.toDate ? data.end.toDate().toISOString() : data.end,
                status: "active"
            }
        });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to determine current event." });
    }
});

// POST /tenants/:tenantId/events - Create an event
router.post("/", requireTenantAdmin, writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const {
            title,
            renterContactId,
            renterName,
            renterPhone,
            dayOfContactId,
            dayOfContactName,
            dayOfContactPhone,
            start,
            end,
            primaryUid,
            primaryName,
            primaryPhone,
            backupUid,
            backupName,
            backupPhone,
            notes,
            recurrence,
            daysOfWeek,
            recurrenceEndDate
        } = req.body ?? {};

        if (!title || typeof title !== "string" || !title.trim()) {
            res.status(400).json({ error: "Event title is required." });
            return;
        }

        const startDate = parseDate(start, "start");
        const endDate = parseDate(end, "end");

        if (endDate <= startDate) {
            res.status(400).json({ error: "Event end time must be after start time." });
            return;
        }

        if (!primaryName || typeof primaryName !== "string" || !primaryName.trim()) {
            res.status(400).json({ error: "Primary host name is required." });
            return;
        }

        if (!primaryPhone || typeof primaryPhone !== "string" || !primaryPhone.trim()) {
            res.status(400).json({ error: "Primary host phone is required." });
            return;
        }

        const now = new Date();
        const eventData = {
            title: title.trim().slice(0, 150),
            renterContactId:
                typeof renterContactId === "string" && renterContactId.trim() ? renterContactId.trim() : null,
            renterName: typeof renterName === "string" ? renterName.trim().slice(0, 100) : "",
            renterPhone: typeof renterPhone === "string" ? renterPhone.trim() : "",
            dayOfContactId: typeof dayOfContactId === "string" && dayOfContactId.trim() ? dayOfContactId.trim() : null,
            dayOfContactName: typeof dayOfContactName === "string" ? dayOfContactName.trim().slice(0, 100) : "",
            dayOfContactPhone: typeof dayOfContactPhone === "string" ? dayOfContactPhone.trim() : "",
            start: startDate,
            end: endDate,
            primaryUid: primaryUid ?? null,
            primaryName: primaryName.trim().slice(0, 100),
            primaryPhone: primaryPhone.trim(),
            backupUid: backupUid ?? null,
            backupName: typeof backupName === "string" ? backupName.trim().slice(0, 100) : "",
            backupPhone: typeof backupPhone === "string" ? backupPhone.trim() : "",
            notes: typeof notes === "string" ? notes.trim().slice(0, 1000) : "",
            recurrence: typeof recurrence === "string" ? recurrence : "none",
            daysOfWeek: Array.isArray(daysOfWeek) ? daysOfWeek : [],
            recurrenceEndDate: recurrenceEndDate ? new Date(recurrenceEndDate) : null,
            createdAt: now,
            updatedAt: now
        };

        const docRef = await db.collection("tenants").doc(tenantId).collection("events").add(eventData);
        void recordAuditLog({
            category: "event",
            action: "event.created",
            summary: `Created event "${eventData.title}"`,
            actorUid: res.locals.user?.uid ?? null,
            tenantId,
            targetId: docRef.id,
            metadata: { title: eventData.title, start: startDate.toISOString(), end: endDate.toISOString() }
        });

        res.status(201).json({
            event: {
                id: docRef.id,
                ...eventData,
                start: startDate.toISOString(),
                end: endDate.toISOString()
            }
        });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to create event." });
    }
});

// GET /tenants/:tenantId/events/:eventId - Get event
router.get("/:eventId", requireTenantMember, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const eventId = getParam(req, "eventId");

        const eventDoc = await db.collection("tenants").doc(tenantId).collection("events").doc(eventId).get();
        if (!eventDoc.exists) {
            res.status(404).json({ error: "Event not found." });
            return;
        }

        const data = eventDoc.data()!;
        res.json({
            event: {
                id: eventDoc.id,
                ...data,
                start: data.start?.toDate ? data.start.toDate().toISOString() : data.start,
                end: data.end?.toDate ? data.end.toDate().toISOString() : data.end
            }
        });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to read event." });
    }
});

// PATCH /tenants/:tenantId/events/:eventId - Update event
router.patch("/:eventId", requireTenantAdmin, writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const eventId = getParam(req, "eventId");
        const updates: Record<string, unknown> = { updatedAt: new Date() };

        const {
            title,
            renterContactId,
            renterName,
            renterPhone,
            dayOfContactId,
            dayOfContactName,
            dayOfContactPhone,
            start,
            end,
            primaryUid,
            primaryName,
            primaryPhone,
            backupUid,
            backupName,
            backupPhone,
            notes,
            recurrence,
            daysOfWeek,
            recurrenceEndDate
        } = req.body ?? {};

        if (title !== undefined) updates.title = String(title).trim().slice(0, 150);
        if (renterContactId !== undefined) updates.renterContactId = renterContactId || null;
        if (renterName !== undefined) updates.renterName = String(renterName).trim().slice(0, 100);
        if (renterPhone !== undefined) updates.renterPhone = String(renterPhone).trim();
        if (dayOfContactId !== undefined) updates.dayOfContactId = dayOfContactId || null;
        if (dayOfContactName !== undefined) updates.dayOfContactName = String(dayOfContactName).trim().slice(0, 100);
        if (dayOfContactPhone !== undefined) updates.dayOfContactPhone = String(dayOfContactPhone).trim();
        if (start !== undefined) updates.start = parseDate(start, "start");
        if (end !== undefined) updates.end = parseDate(end, "end");
        if (primaryUid !== undefined) updates.primaryUid = primaryUid;
        if (primaryName !== undefined) updates.primaryName = String(primaryName).trim().slice(0, 100);
        if (primaryPhone !== undefined) updates.primaryPhone = String(primaryPhone).trim();
        if (backupUid !== undefined) updates.backupUid = backupUid;
        if (backupName !== undefined) updates.backupName = String(backupName).trim().slice(0, 100);
        if (backupPhone !== undefined) updates.backupPhone = String(backupPhone).trim();
        if (notes !== undefined) updates.notes = String(notes).trim().slice(0, 1000);
        if (recurrence !== undefined) updates.recurrence = String(recurrence);
        if (daysOfWeek !== undefined) updates.daysOfWeek = Array.isArray(daysOfWeek) ? daysOfWeek : [];
        if (recurrenceEndDate !== undefined)
            updates.recurrenceEndDate = recurrenceEndDate ? new Date(recurrenceEndDate) : null;

        const eventRef = db.collection("tenants").doc(tenantId).collection("events").doc(eventId);
        const existing = await eventRef.get();
        if (!existing.exists) {
            res.status(404).json({ error: "Event not found." });
            return;
        }

        await eventRef.update(updates);
        void recordAuditLog({
            category: "event",
            action: "event.updated",
            summary: `Updated event "${String(updates.title ?? existing.data()?.title ?? eventId)}"`,
            actorUid: res.locals.user?.uid ?? null,
            tenantId,
            targetId: eventId,
            metadata: { updatedFields: Object.keys(updates).filter((k) => k !== "updatedAt") }
        });

        const updated = await eventRef.get();
        const data = updated.data()!;
        res.json({
            event: {
                id: updated.id,
                ...data,
                start: data.start?.toDate ? data.start.toDate().toISOString() : data.start,
                end: data.end?.toDate ? data.end.toDate().toISOString() : data.end
            }
        });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to update event." });
    }
});

// DELETE /tenants/:tenantId/events/:eventId - Delete event
router.delete("/:eventId", requireTenantAdmin, writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const eventId = getParam(req, "eventId");

        const eventRef = db.collection("tenants").doc(tenantId).collection("events").doc(eventId);
        const existing = await eventRef.get();
        if (!existing.exists) {
            res.status(404).json({ error: "Event not found." });
            return;
        }

        await eventRef.delete();
        void recordAuditLog({
            category: "event",
            action: "event.deleted",
            summary: `Deleted event "${String(existing.data()?.title ?? eventId)}"`,
            severity: "warning",
            actorUid: res.locals.user?.uid ?? null,
            tenantId,
            targetId: eventId
        });
        res.status(204).send();
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to delete event." });
    }
});

export default router;
