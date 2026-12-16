import { Router, type Request, type Response } from "express";
import twilio from "twilio";
import { auth, db, storage } from "../firebase.js";
import { requireTenantMember, requireTenantNonViewer, getTenantIdParam } from "../middleware/tenantAuth.js";
import { writeRateLimit } from "../middleware/rateLimit.js";
import {
    getTwilioClient,
    getTwilioConfig,
    getTwilioTwimlAppSid,
    getTwilioWebhookAuthToken,
    getPhoneNumbers,
    validateTwilioPhoneNumber
} from "../twilio.js";
import {
    checkSmsSendAllowedForRecipient,
    prepareExternalOutboundSms,
    resolveActiveEventAndHost,
    syncWebReplyToHostSms
} from "../smsProxy.js";
import { normalizePhoneNumber } from "../utils/phone.js";
import { recordAuditLog } from "../auditLog.js";

const router = Router({ mergeParams: true });

type CallHistoryItem = {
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

type TextHistoryItem = {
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

function isLegacyProxyMessageBody(body: string): boolean {
    return (
        body.startsWith("[PartyLine - ") ||
        body.startsWith("[PartyLine Voicemail Alert]") ||
        body.startsWith("Welcome to PartyLine (") ||
        body.startsWith("PartyLine Host Commands") ||
        body.startsWith("↳ ") ||
        body.startsWith("-> ")
    );
}

function parseLimit(value: unknown): number {
    if (value === undefined) return 50;
    if (typeof value !== "string" || !/^\d+$/.test(value)) {
        throw new Error("limit must be an integer between 1 and 100.");
    }

    const limit = Number(value);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new Error("limit must be an integer between 1 and 100.");
    }
    return limit;
}

function timestamp(value: string | null): number {
    return value ? Date.parse(value) || 0 : 0;
}

function handleInvalidQuery(error: unknown, res: Response): boolean {
    if (!(error instanceof Error)) return false;
    res.status(400).json({ error: error.message });
    return true;
}

type SmsEventMeta = {
    isProxyRelay: boolean;
    direction?: string;
    sentByName?: string | null;
    proxyStatus?: string;
};

const SMS_META_POSITIVE_TTL_MS = 10 * 60_000;
const SMS_META_NEGATIVE_TTL_MS = 20_000;
const SMS_META_CACHE_MAX = 5000;
const smsEventMetaCache = new Map<string, { meta: SmsEventMeta | null; expiresAt: number }>();

function cacheSmsEventMeta(tenantId: string, sid: string, meta: SmsEventMeta | null): void {
    if (!sid) return;
    if (smsEventMetaCache.size >= SMS_META_CACHE_MAX) {
        smsEventMetaCache.clear();
    }
    const ttl = meta ? SMS_META_POSITIVE_TTL_MS : SMS_META_NEGATIVE_TTL_MS;
    smsEventMetaCache.set(`${tenantId}::${sid}`, { meta, expiresAt: Date.now() + ttl });
}

async function resolveSmsEventMetaBySids(tenantId: string, sids: string[]): Promise<Map<string, SmsEventMeta>> {
    const out = new Map<string, SmsEventMeta>();
    const missing: string[] = [];
    const now = Date.now();

    for (const sid of sids) {
        if (!sid) continue;
        const cached = smsEventMetaCache.get(`${tenantId}::${sid}`);
        if (cached && cached.expiresAt > now) {
            if (cached.meta) out.set(sid, cached.meta);
        } else {
            missing.push(sid);
        }
    }

    if (missing.length === 0) return out;

    const CHUNK = 30; // Firestore 'in' operator supports up to 30 values
    const queries: Array<Promise<FirebaseFirestore.QuerySnapshot>> = [];
    for (let i = 0; i < missing.length; i += CHUNK) {
        const slice = missing.slice(i, i + CHUNK);
        queries.push(db.collection("twilio_events").where("sid", "in", slice).get());
    }

    const snapshots = await Promise.all(queries);
    const foundSids = new Set<string>();
    for (const snap of snapshots) {
        for (const docSnap of snap.docs) {
            const d = docSnap.data();
            if (d.tenantId !== tenantId || d.type !== "sms" || typeof d.sid !== "string" || !d.sid) continue;
            foundSids.add(d.sid);
            const meta: SmsEventMeta = {
                isProxyRelay: d.isProxyRelay === true,
                direction: typeof d.direction === "string" ? d.direction : undefined,
                sentByName:
                    typeof d.proxiedFromHostName === "string"
                        ? d.proxiedFromHostName
                        : typeof d.sentByName === "string"
                          ? d.sentByName
                          : null,
                proxyStatus: typeof d.proxyStatus === "string" ? d.proxyStatus : undefined
            };
            out.set(d.sid, meta);
            cacheSmsEventMeta(tenantId, d.sid, meta);
        }
    }

    for (const sid of missing) {
        if (!foundSids.has(sid)) {
            cacheSmsEventMeta(tenantId, sid, null);
        }
    }

    return out;
}

type CallEventMeta = {
    answered?: boolean;
    outcome?: string;
    status?: string;
};

async function resolveCallEventMetaBySids(tenantId: string, sids: string[]): Promise<Map<string, CallEventMeta>> {
    const out = new Map<string, CallEventMeta>();
    const uniqueSids = [...new Set(sids.filter(Boolean))];
    if (uniqueSids.length === 0) return out;

    const CHUNK = 30;
    const queries: Array<Promise<FirebaseFirestore.QuerySnapshot>> = [];
    for (let i = 0; i < uniqueSids.length; i += CHUNK) {
        const slice = uniqueSids.slice(i, i + CHUNK);
        queries.push(db.collection("twilio_events").where("sid", "in", slice).get());
    }

    const snapshots = await Promise.all(queries);
    for (const snap of snapshots) {
        for (const docSnap of snap.docs) {
            const d = docSnap.data();
            if (d.tenantId !== tenantId || d.type !== "call" || typeof d.sid !== "string" || !d.sid) continue;
            out.set(d.sid, {
                answered: typeof d.answered === "boolean" ? d.answered : undefined,
                outcome: typeof d.outcome === "string" ? d.outcome : undefined,
                status: typeof d.status === "string" ? d.status : undefined
            });
        }
    }

    return out;
}

async function loadTenantNumbers(
    tenantId: string,
    cachedTenantData?: Record<string, unknown>
): Promise<{ exists: boolean; numbers: string[]; name?: string }> {
    if (cachedTenantData) {
        return {
            exists: cachedTenantData.isDeleted !== true,
            numbers: getPhoneNumbers(cachedTenantData.phoneNumbers),
            name: typeof cachedTenantData.name === "string" ? cachedTenantData.name : undefined
        };
    }
    const tenant = await db.collection("tenants").doc(tenantId).get();
    const data = tenant.data();
    return {
        exists: tenant.exists && data?.isDeleted !== true,
        numbers: getPhoneNumbers(data?.phoneNumbers),
        name: typeof data?.name === "string" ? data.name : undefined
    };
}

router.get("/calls", requireTenantMember, async (req: Request, res: Response) => {
    let tenantId: string;
    let limit: number;
    try {
        tenantId = getTenantIdParam(req);
        limit = parseLimit(req.query.limit);
    } catch (error) {
        if (!handleInvalidQuery(error, res)) {
            res.status(400).json({ error: "Invalid call history request." });
        }
        return;
    }

    try {
        const tenant = await loadTenantNumbers(tenantId, res.locals.tenantData as Record<string, unknown> | undefined);
        if (!tenant.exists) {
            res.status(404).json({ error: "Organization not found." });
            return;
        }
        if (tenant.numbers.length === 0) {
            res.json({ calls: [] });
            return;
        }

        const client = getTwilioClient();
        const callsBySid = new Map<string, CallHistoryItem>();

        // Load voicemails and call recordings for tenant from Firestore (bounded)
        const recordingsSnap = await db.collection("recordings").where("tenantId", "==", tenantId).limit(200).get();
        const recordingsByCallSid = new Map<
            string,
            {
                recordingSid: string;
                url: string;
                duration: number;
                transcriptionText?: string;
                type: string;
                callerName?: string | null;
                eventId?: string | null;
            }
        >();

        for (const doc of recordingsSnap.docs) {
            const data = doc.data();
            if (data.isDeleted) continue;
            const sidKey = (data.callSid as string) || doc.id;
            recordingsByCallSid.set(sidKey, {
                recordingSid: doc.id,
                url: (data.storageUrl as string) || (data.url as string) || "",
                duration: Number(data.duration) || 0,
                transcriptionText: (data.transcriptionText as string) || "",
                type: (data.type as string) || "voicemail",
                callerName: typeof data.callerName === "string" ? data.callerName : null,
                eventId: typeof data.eventId === "string" && data.eventId ? data.eventId : null
            });
        }

        const inboundParentSids = new Set<string>();
        const allTwilioCalls: Array<Awaited<ReturnType<typeof client.calls.list>>[number]> = [];

        for (const phoneNumber of tenant.numbers) {
            const [toNumber, fromNumber] = await Promise.all([
                client.calls.list({ to: phoneNumber, limit }),
                client.calls.list({ from: phoneNumber, limit })
            ]);

            for (const call of toNumber) {
                if (call.direction.startsWith("inbound")) {
                    inboundParentSids.add(call.sid);
                }
            }
            allTwilioCalls.push(...toNumber, ...fromNumber);
        }

        for (const call of allTwilioCalls) {
            // Skip internal host-forwarding child legs created by <Dial> on an inbound call
            if (call.direction === "outbound-dial" && call.parentCallSid && inboundParentSids.has(call.parentCallSid)) {
                continue;
            }
            const duration = call.duration === null ? null : Number.parseInt(call.duration, 10);
            const recording = recordingsByCallSid.get(call.sid);
            callsBySid.set(call.sid, {
                sid: call.sid,
                from: call.from,
                to: call.to,
                status: call.status,
                direction: call.direction,
                duration: duration !== null && Number.isFinite(duration) ? duration : null,
                createdAt: call.dateCreated?.toISOString() ?? null,
                startedAt: call.startTime?.toISOString() ?? null,
                recordingSid: recording?.recordingSid || null,
                recordingUrl: recording?.url || null,
                recordingDuration: recording?.duration || null,
                transcriptionText: recording?.transcriptionText || null,
                isVoicemail: recording?.type === "voicemail",
                callerName: recording?.callerName || null,
                eventId: recording?.eventId || null
            });
        }

        // Add any voicemails from Firestore not present in direct Twilio calls list
        for (const doc of recordingsSnap.docs) {
            const data = doc.data();
            if (data.isDeleted) continue;
            const sidKey = (data.callSid as string) || doc.id;
            if (!callsBySid.has(sidKey)) {
                const createdAt =
                    data.createdAt && typeof (data.createdAt as { toDate?: () => Date }).toDate === "function"
                        ? (data.createdAt as { toDate: () => Date }).toDate().toISOString()
                        : new Date().toISOString();

                callsBySid.set(sidKey, {
                    sid: sidKey,
                    from: (data.from as string) || "Unknown",
                    to: (data.to as string) || "",
                    status: data.type === "voicemail" ? "voicemail" : "completed",
                    direction: "inbound",
                    duration: Number(data.duration) || 0,
                    createdAt,
                    startedAt: createdAt,
                    recordingSid: doc.id,
                    recordingUrl: (data.storageUrl as string) || (data.url as string) || null,
                    recordingDuration: Number(data.duration) || null,
                    transcriptionText: (data.transcriptionText as string) || null,
                    isVoicemail: data.type === "voicemail",
                    callerName: typeof data.callerName === "string" ? data.callerName : null,
                    eventId: typeof data.eventId === "string" && data.eventId ? data.eventId : null
                });
            }
        }

        const callMetaBySid = await resolveCallEventMetaBySids(tenantId, [...callsBySid.keys()]);
        for (const item of callsBySid.values()) {
            if (!item.direction.startsWith("inbound")) continue;
            const meta = callMetaBySid.get(item.sid);
            if (meta?.answered === true) continue;

            if (item.isVoicemail || meta?.outcome === "voicemail") {
                item.status = "voicemail";
            } else if (
                meta?.answered === false &&
                (meta.outcome === "no-answer" ||
                    meta.outcome === "canceled" ||
                    meta.outcome === "not-accepted" ||
                    item.status === "completed")
            ) {
                item.status = meta.outcome === "canceled" ? "canceled" : "no-answer";
            }
        }

        const calls = [...callsBySid.values()]
            .sort((a, b) => timestamp(b.createdAt ?? b.startedAt) - timestamp(a.createdAt ?? a.startedAt))
            .slice(0, limit);
        res.json({ calls });
    } catch (error) {
        console.error("Twilio call history fetch failed", error);
        res.status(502).json({ error: "Unable to fetch call history from Twilio." });
    }
});

// Stream voicemail / call recording MP3 securely for authenticated tenant members
router.get("/recordings/:recordingSid/audio", requireTenantMember, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const recordingSid = String(req.params.recordingSid || "").trim();
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(recordingSid)) {
            res.status(400).json({ error: "Invalid recording ID." });
            return;
        }

        const recDoc = await db.collection("recordings").doc(recordingSid).get();
        if (!recDoc.exists) {
            res.status(404).json({ error: "Recording not found." });
            return;
        }
        const recData = recDoc.data()!;
        if (recData.isDeleted || recData.tenantId !== tenantId) {
            res.status(404).json({ error: "Recording not found for this organization." });
            return;
        }

        let audioBuffer: Buffer | null = null;
        let contentType = "audio/mpeg";

        const storagePath =
            typeof recData.storagePath === "string" && recData.storagePath.trim()
                ? recData.storagePath.trim()
                : `tenants/${tenantId}/recordings/${recordingSid}.mp3`;

        try {
            const file = storage.bucket().file(storagePath);
            const [exists] = await file.exists();
            if (exists) {
                const [downloaded] = await file.download();
                audioBuffer = downloaded;
                const [metadata] = await file.getMetadata().catch(() => [null]);
                if (metadata?.contentType) {
                    contentType = metadata.contentType;
                }
            }
        } catch (storageErr) {
            console.warn(`Storage fetch failed for recording ${recordingSid}:`, storageErr);
        }

        if (!audioBuffer) {
            const rawUrl =
                (typeof recData.storageUrl === "string" && recData.storageUrl) ||
                (typeof recData.url === "string" && recData.url) ||
                "";
            if (!rawUrl) {
                res.status(404).json({ error: "Recording audio file is unavailable." });
                return;
            }
            const isTwilioUrl = rawUrl.includes("twilio.com");
            let fetchRes: globalThis.Response | null = null;
            if (isTwilioUrl) {
                const config = getTwilioConfig();
                const authCandidates = [
                    "Basic " + Buffer.from(`${config.accountSid}:${getTwilioWebhookAuthToken()}`).toString("base64"),
                    "Basic " + Buffer.from(`${config.apiKeySid}:${config.apiKeySecret}`).toString("base64")
                ];
                for (const header of authCandidates) {
                    const candidate = await fetch(rawUrl, {
                        signal: AbortSignal.timeout(10_000),
                        headers: { Authorization: header }
                    });
                    fetchRes = candidate;
                    if (candidate.ok) break;
                }
            } else {
                fetchRes = await fetch(rawUrl, { signal: AbortSignal.timeout(10_000) });
            }

            if (!fetchRes || !fetchRes.ok) {
                res.status(404).json({ error: "Unable to retrieve recording audio." });
                return;
            }
            contentType = fetchRes.headers.get("content-type")?.split(";")[0]?.trim() || "audio/mpeg";
            audioBuffer = Buffer.from(await fetchRes.arrayBuffer());
        }

        const total = audioBuffer.length;
        const range = req.headers.range;
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Content-Type", contentType);
        res.setHeader("Cache-Control", "private, max-age=3600");

        if (range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range);
            if (match) {
                const start = match[1] ? Number.parseInt(match[1], 10) : 0;
                const end = match[2] ? Math.min(total - 1, Number.parseInt(match[2], 10)) : total - 1;
                if (start >= 0 && start <= end && end < total) {
                    const chunk = audioBuffer.subarray(start, end + 1);
                    res.status(206);
                    res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
                    res.setHeader("Content-Length", String(chunk.length));
                    res.send(chunk);
                    return;
                }
            }
        }

        res.setHeader("Content-Length", String(total));
        res.status(200).send(audioBuffer);
    } catch (error) {
        console.error("Failed streaming recording audio:", error);
        res.status(500).json({ error: "Unable to stream recording audio." });
    }
});

router.get("/texts", requireTenantMember, async (req: Request, res: Response) => {
    let tenantId: string;
    let limit: number;
    try {
        tenantId = getTenantIdParam(req);
        limit = parseLimit(req.query.limit);
    } catch (error) {
        if (!handleInvalidQuery(error, res)) {
            res.status(400).json({ error: "Invalid text history request." });
        }
        return;
    }

    try {
        const tenant = await loadTenantNumbers(tenantId, res.locals.tenantData as Record<string, unknown> | undefined);
        if (!tenant.exists) {
            res.status(404).json({ error: "Organization not found." });
            return;
        }
        if (tenant.numbers.length === 0) {
            res.json({ messages: [] });
            return;
        }

        const client = getTwilioClient();
        const fetchLimit = Math.min(100, limit * 2);

        const twilioBatches = await Promise.all(
            tenant.numbers.map(async (phoneNumber) => {
                const [toNumber, fromNumber] = await Promise.all([
                    client.messages.list({ to: phoneNumber, limit: fetchLimit }),
                    client.messages.list({ from: phoneNumber, limit: fetchLimit })
                ]);
                return [...toNumber, ...fromNumber];
            })
        );
        const allTwilioMessages = twilioBatches.flat();
        const uniqueSids = [...new Set(allTwilioMessages.map((m) => m.sid).filter(Boolean))];
        const smsEventMetaBySid = await resolveSmsEventMetaBySids(tenantId, uniqueSids);

        const messagesBySid = new Map<string, TextHistoryItem>();
        for (const message of allTwilioMessages) {
            const meta = smsEventMetaBySid.get(message.sid);
            if (meta?.isProxyRelay || isLegacyProxyMessageBody(message.body)) {
                continue;
            }

            const effectiveDirection = meta?.direction ?? message.direction;
            let via: TextHistoryItem["via"] = null;
            if (effectiveDirection === "outbound-proxy") {
                via = "sms-proxy";
            } else if (effectiveDirection === "outbound-api") {
                via = "web";
            } else if (effectiveDirection === "outbound-reply") {
                via = "auto-reply";
            }

            messagesBySid.set(message.sid, {
                sid: message.sid,
                from: message.from,
                to: message.to,
                body: message.body.slice(0, 1600),
                status: message.status,
                direction: effectiveDirection,
                createdAt: message.dateCreated?.toISOString() ?? null,
                sentAt: message.dateSent?.toISOString() ?? null,
                sentByName: meta?.sentByName ?? null,
                via
            });
        }

        const messages = [...messagesBySid.values()]
            .sort((a, b) => timestamp(b.createdAt ?? b.sentAt) - timestamp(a.createdAt ?? a.sentAt))
            .slice(0, limit);
        res.json({ messages });
    } catch (error) {
        console.error("Twilio text history fetch failed", error);
        res.status(502).json({ error: "Unable to fetch text history from Twilio." });
    }
});

// POST /tenants/:tenantId/texts - Send an SMS message
router.post("/texts", requireTenantNonViewer, writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const { to, body, from } = req.body ?? {};

        if (!body || typeof body !== "string" || !body.trim()) {
            res.status(400).json({ error: "Message body is required." });
            return;
        }

        const cleanBody = body.trim().slice(0, 1600);
        const normalizedTo = typeof to === "string" ? normalizePhoneNumber(to) : null;
        const cleanTo = validateTwilioPhoneNumber(normalizedTo ?? to, "to");

        const tenant = await loadTenantNumbers(tenantId, res.locals.tenantData as Record<string, unknown> | undefined);
        const tenantNumbers = tenant.numbers;
        if (!tenant.exists || tenantNumbers.length === 0) {
            res.status(400).json({ error: "Organization has no configured phone numbers to send from." });
            return;
        }

        const tenantName = tenant.name && tenant.name.trim() ? tenant.name.trim() : "PartyLine";

        // Pick requested 'from' or tenant's primary/first number
        let senderNumber = tenantNumbers[0];
        if (typeof from === "string" && tenantNumbers.includes(from.trim())) {
            senderNumber = from.trim();
        }

        const senderUid = res.locals.user?.uid as string | undefined;
        const recipientCheck = await checkSmsSendAllowedForRecipient(tenantId, cleanTo);
        if (!recipientCheck.allowed) {
            res.status(403).json({ error: recipientCheck.reason || "SMS cannot be sent to this phone number." });
            return;
        }

        let senderName = "Team Member";
        if (senderUid) {
            const [authUser, userDoc] = await Promise.all([
                auth.getUser(senderUid).catch(() => null),
                db.collection("users").doc(senderUid).get()
            ]);
            senderName =
                (typeof userDoc.data()?.displayName === "string" && userDoc.data()!.displayName.trim()) ||
                authUser?.displayName ||
                authUser?.email ||
                "Team Member";
        }

        const { finalBody } = await prepareExternalOutboundSms(tenantId, tenantName, cleanTo, cleanBody);

        const client = getTwilioClient();
        const sent = await client.messages.create({
            from: senderNumber,
            to: cleanTo,
            body: finalBody
        });

        // Store event in twilio_events and warm cache
        await db.collection("twilio_events").add({
            type: "sms",
            sid: sent.sid,
            from: sent.from,
            to: sent.to,
            body: finalBody,
            direction: "outbound-api",
            status: sent.status,
            tenantId,
            sentByUid: senderUid ?? null,
            sentByName: senderName,
            receivedAt: new Date()
        });
        cacheSmsEventMeta(tenantId, sent.sid, {
            isProxyRelay: false,
            direction: "outbound-api",
            sentByName: senderName
        });
        void recordAuditLog({
            category: "twilio",
            action: "sms.outbound_web",
            summary: `${senderName} sent SMS via Web Inbox → ${cleanTo}`,
            actorUid: senderUid ?? null,
            actorName: senderName,
            tenantId,
            tenantName,
            targetId: sent.sid,
            metadata: { from: sent.from, to: sent.to, bodyPreview: cleanBody.slice(0, 160) }
        });

        // Sync online reply to the active host's SMS thread so all histories stay intact
        const activeEvent = await resolveActiveEventAndHost(tenantId).catch(() => null);
        syncWebReplyToHostSms({
            tenantId,
            tenantName,
            orgNumber: senderNumber,
            externalPhone: cleanTo,
            senderName,
            body: cleanBody,
            activeHostPhone: activeEvent?.onDutyHost?.hostPhone ?? null,
            activeHostUid: activeEvent?.onDutyHost?.hostUid ?? null,
            activeHostName: activeEvent?.onDutyHost?.hostName ?? null,
            activeEventId: activeEvent?.id ?? null,
            activeEventTitle: activeEvent?.title ?? null
        }).catch((err: unknown) => console.warn("Failed to sync web SMS reply to host:", err));

        res.status(201).json({
            message: {
                sid: sent.sid,
                from: sent.from,
                to: sent.to,
                body: finalBody,
                status: sent.status,
                direction: "outbound-api",
                createdAt: sent.dateCreated ? sent.dateCreated.toISOString() : new Date().toISOString(),
                sentAt: sent.dateSent ? sent.dateSent.toISOString() : new Date().toISOString(),
                sentByName: senderName,
                via: "web"
            }
        });
    } catch (error) {
        console.error("Twilio send SMS error:", error);
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to send SMS message." });
    }
});

// POST /tenants/:tenantId/calls - Initiate a call back (Twilio bridge)
router.post("/calls", requireTenantNonViewer, writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const { to, memberPhone } = req.body ?? {};

        const cleanTo = validateTwilioPhoneNumber(to, "to");

        const tenant = await loadTenantNumbers(tenantId);
        if (!tenant.exists || tenant.numbers.length === 0) {
            res.status(400).json({ error: "Organization has no configured phone numbers." });
            return;
        }

        const senderNumber = tenant.numbers[0];

        // Determine destination for bridge: member's phone number
        let targetMemberPhone = typeof memberPhone === "string" ? memberPhone.trim() : "";
        if (!targetMemberPhone && res.locals.user?.uid) {
            const memberDoc = await db
                .collection("tenants")
                .doc(tenantId)
                .collection("members")
                .doc(res.locals.user.uid)
                .get();
            targetMemberPhone = memberDoc.data()?.phoneNumber || "";
        }

        if (!targetMemberPhone) {
            res.status(400).json({
                error: "No member phone number found to bridge call to. Please configure a contact phone number on your profile."
            });
            return;
        }

        const cleanMemberPhone = validateTwilioPhoneNumber(targetMemberPhone, "memberPhone");

        const client = getTwilioClient();
        const voiceResponse = new twilio.twiml.VoiceResponse();
        const dial = voiceResponse.dial({ callerId: senderNumber });
        dial.number(cleanTo);

        const call = await client.calls.create({
            from: senderNumber,
            to: cleanMemberPhone,
            twiml: voiceResponse.toString()
        });

        await db.collection("twilio_events").add({
            type: "call",
            sid: call.sid,
            from: senderNumber,
            to: cleanTo,
            memberPhone: cleanMemberPhone,
            status: call.status,
            direction: "outbound-dial",
            tenantId,
            receivedAt: new Date()
        });
        void recordAuditLog({
            category: "twilio",
            action: "call.outbound_bridge",
            summary: `Initiated outbound bridge call ${senderNumber} → ${cleanTo} (host ${cleanMemberPhone})`,
            actorUid: res.locals.user?.uid ?? null,
            tenantId,
            targetId: call.sid,
            metadata: { from: senderNumber, to: cleanTo, memberPhone: cleanMemberPhone, status: call.status }
        });

        res.status(201).json({
            call: {
                sid: call.sid,
                status: call.status,
                from: senderNumber,
                to: cleanTo
            }
        });
    } catch (error) {
        console.error("Twilio call back error:", error);
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to initiate call back." });
    }
});

// POST /tenants/:tenantId/voice/token - Generate a Twilio Voice Access Token for WebRTC in-browser calling
router.post("/voice/token", requireTenantNonViewer, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const tenant = await loadTenantNumbers(tenantId);
        if (!tenant.exists || tenant.numbers.length === 0) {
            res.status(400).json({ error: "Organization has no configured phone numbers." });
            return;
        }

        const config = getTwilioConfig();
        const twimlAppSid = getTwilioTwimlAppSid();
        const uid = res.locals.user?.uid || "anonymous";
        const identity = `member_${tenantId}_${uid}`;

        // Ensure TwiML App's voiceUrl points to the public backend endpoint
        const targetVoiceUrl = `${(process.env.PUBLIC_BASE_URL?.trim() || "https://api.partyline.lucasbacchi.com").replace(/\/+$/, "")}/twilio/webhooks/voice/outbound`;
        getTwilioClient()
            .applications(twimlAppSid)
            .update({ voiceUrl: targetVoiceUrl, voiceMethod: "POST" })
            .catch((err) => console.warn("Could not verify/update TwiML app voiceUrl:", err?.message || err));

        const AccessToken = twilio.jwt.AccessToken;
        const VoiceGrant = AccessToken.VoiceGrant;

        const voiceGrant = new VoiceGrant({
            outgoingApplicationSid: twimlAppSid,
            incomingAllow: true
        });

        const token = new AccessToken(config.accountSid, config.apiKeySid, config.apiKeySecret, {
            identity,
            ttl: 3600
        });
        token.addGrant(voiceGrant);

        res.json({
            token: token.toJwt(),
            identity,
            twimlAppSid,
            tenantPhoneNumber: tenant.numbers[0]
        });
    } catch (error) {
        console.error("Twilio Voice token generation error:", error);
        res.status(500).json({
            error: error instanceof Error ? error.message : "Unable to generate Voice token."
        });
    }
});

// POST /tenants/:tenantId/calls/:callSid/record - Start ad hoc call recording
router.post("/calls/:callSid/record", requireTenantNonViewer, writeRateLimit, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const callSid = String(req.params.callSid || "").trim();

        if (!callSid || !callSid.startsWith("CA")) {
            res.status(400).json({ error: "A valid Twilio Call SID is required." });
            return;
        }

        const client = getTwilioClient();
        const baseUrl = (process.env.PUBLIC_BASE_URL?.trim() || "https://api.partyline.lucasbacchi.com").replace(
            /\/+$/,
            ""
        );
        const recordingStatusCallback = `${baseUrl}/twilio/webhooks/voice/recording-status?tenantId=${tenantId}&type=call_recording`;

        const recording = await client.calls(callSid).recordings.create({
            recordingStatusCallback,
            recordingChannels: "dual"
        });

        res.status(201).json({
            recording: {
                sid: recording.sid,
                callSid: recording.callSid,
                status: recording.status
            }
        });
    } catch (error) {
        console.error("Failed to start ad hoc recording:", error);
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to start call recording." });
    }
});

// POST /tenants/:tenantId/calls/:callSid/recordings/:recordingSid/stop - Stop ad hoc call recording
router.post(
    "/calls/:callSid/recordings/:recordingSid/stop",
    requireTenantNonViewer,
    writeRateLimit,
    async (req: Request, res: Response) => {
        try {
            const callSid = String(req.params.callSid || "").trim();
            const recordingSid = String(req.params.recordingSid || "").trim();

            const client = getTwilioClient();
            const recording = await client.calls(callSid).recordings(recordingSid).update({ status: "stopped" });

            res.json({
                recording: {
                    sid: recording.sid,
                    callSid: recording.callSid,
                    status: recording.status
                }
            });
        } catch (error) {
            console.error("Failed to stop ad hoc recording:", error);
            res.status(400).json({ error: error instanceof Error ? error.message : "Unable to stop call recording." });
        }
    }
);

// GET /tenants/:tenantId/recordings - List all voicemails and recordings
router.get("/recordings", requireTenantMember, async (req: Request, res: Response) => {
    try {
        const tenantId = getTenantIdParam(req);
        const snapshot = await db.collection("recordings").where("tenantId", "==", tenantId).get();

        const recordings = snapshot.docs
            .filter((docSnap) => !docSnap.data().isDeleted)
            .map((docSnap) => {
                const data = docSnap.data();
                const createdAt =
                    data.createdAt && typeof (data.createdAt as { toDate?: () => Date }).toDate === "function"
                        ? (data.createdAt as { toDate: () => Date }).toDate().toISOString()
                        : data.createdAt;
                return {
                    id: docSnap.id,
                    ...data,
                    createdAt
                };
            });

        res.json({ recordings });
    } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : "Unable to list recordings." });
    }
});

export default router;
