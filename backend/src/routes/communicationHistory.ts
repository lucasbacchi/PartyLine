import { Router, type Request, type Response } from "express";
import twilio from "twilio";
import { auth, db } from "../firebase.js";
import { requireTenantMember, requireTenantNonViewer, getTenantIdParam } from "../middleware/tenantAuth.js";
import { writeRateLimit } from "../middleware/rateLimit.js";
import {
    getTwilioClient,
    getTwilioConfig,
    getTwilioTwimlAppSid,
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
    recordingUrl?: string | null;
    recordingDuration?: number | null;
    transcriptionText?: string | null;
    isVoicemail?: boolean;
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

async function loadTenantNumbers(tenantId: string): Promise<{ exists: boolean; numbers: string[] }> {
    const tenant = await db.collection("tenants").doc(tenantId).get();
    return {
        exists: tenant.exists,
        numbers: getPhoneNumbers(tenant.data()?.phoneNumbers)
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
        const tenant = await loadTenantNumbers(tenantId);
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

        // Load voicemails and call recordings for tenant from Firestore
        const recordingsSnap = await db.collection("recordings").where("tenantId", "==", tenantId).get();
        const recordingsByCallSid = new Map<
            string,
            { url: string; duration: number; transcriptionText?: string; type: string }
        >();

        for (const doc of recordingsSnap.docs) {
            const data = doc.data();
            if (data.isDeleted) continue;
            const sidKey = (data.callSid as string) || doc.id;
            recordingsByCallSid.set(sidKey, {
                url: (data.storageUrl as string) || (data.url as string) || "",
                duration: Number(data.duration) || 0,
                transcriptionText: (data.transcriptionText as string) || "",
                type: (data.type as string) || "voicemail"
            });
        }

        for (const phoneNumber of tenant.numbers) {
            const [toNumber, fromNumber] = await Promise.all([
                client.calls.list({ to: phoneNumber, limit }),
                client.calls.list({ from: phoneNumber, limit })
            ]);

            for (const call of [...toNumber, ...fromNumber]) {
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
                    recordingUrl: recording?.url || null,
                    recordingDuration: recording?.duration || null,
                    transcriptionText: recording?.transcriptionText || null,
                    isVoicemail: recording?.type === "voicemail"
                });
            }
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
                    status: "completed",
                    direction: "inbound",
                    duration: Number(data.duration) || 0,
                    createdAt,
                    startedAt: createdAt,
                    recordingUrl: (data.storageUrl as string) || (data.url as string) || null,
                    recordingDuration: Number(data.duration) || null,
                    transcriptionText: (data.transcriptionText as string) || null,
                    isVoicemail: data.type === "voicemail"
                });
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
        const tenant = await loadTenantNumbers(tenantId);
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

        const eventsSnap = await db.collection("twilio_events").where("tenantId", "==", tenantId).get();
        const smsEventMetaBySid = new Map<
            string,
            { isProxyRelay: boolean; direction?: string; sentByName?: string | null; proxyStatus?: string }
        >();
        for (const docSnap of eventsSnap.docs) {
            const d = docSnap.data();
            if (d.type !== "sms" || typeof d.sid !== "string" || !d.sid) continue;
            smsEventMetaBySid.set(d.sid, {
                isProxyRelay: d.isProxyRelay === true,
                direction: typeof d.direction === "string" ? d.direction : undefined,
                sentByName:
                    typeof d.proxiedFromHostName === "string"
                        ? d.proxiedFromHostName
                        : typeof d.sentByName === "string"
                          ? d.sentByName
                          : null,
                proxyStatus: typeof d.proxyStatus === "string" ? d.proxyStatus : undefined
            });
        }

        const messagesBySid = new Map<string, TextHistoryItem>();
        for (const phoneNumber of tenant.numbers) {
            const [toNumber, fromNumber] = await Promise.all([
                client.messages.list({ to: phoneNumber, limit: fetchLimit }),
                client.messages.list({ from: phoneNumber, limit: fetchLimit })
            ]);

            for (const message of [...toNumber, ...fromNumber]) {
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

        const tenantDoc = await db.collection("tenants").doc(tenantId).get();
        const tenantNumbers = getPhoneNumbers(tenantDoc.data()?.phoneNumbers);
        if (!tenantDoc.exists || tenantNumbers.length === 0) {
            res.status(400).json({ error: "Organization has no configured phone numbers to send from." });
            return;
        }

        const tenantName =
            typeof tenantDoc.data()?.name === "string" && tenantDoc.data()!.name.trim()
                ? tenantDoc.data()!.name.trim()
                : "PartyLine";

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

        // Store event in twilio_events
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
