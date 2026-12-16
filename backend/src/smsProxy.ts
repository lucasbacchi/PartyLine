import type { UserRecord } from "firebase-admin/auth";
import { auth, db } from "./firebase.js";
import { selectActiveEventDoc } from "./routes/events.js";
import { getPhoneNumbers, getTwilioClient } from "./twilio.js";
import { normalizePhoneNumber } from "./utils/phone.js";
import { recordAuditLog } from "./auditLog.js";

const SESSION_STALE_MS = 4 * 60 * 60 * 1000; // 4 hours
const CONCURRENT_CALLER_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours
const SHIFT_REMINDER_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours
const MAX_TARGETS_PER_SESSION = 10;

export interface ProxyTarget {
    slot: number;
    phone: string;
    name: string | null;
    lastInboundAt: Date;
    lastOutboundAt: Date | null;
}

export interface SmsProxySession {
    id: string;
    tenantId: string;
    tenantName: string;
    orgNumber: string;
    hostPhone: string;
    hostUid: string | null;
    hostName: string | null;
    activeEventId: string | null;
    activeEventTitle: string | null;
    lastRemindedEventId: string | null;
    lastRemindedAt: Date | null;
    defaultSlot: number;
    targets: ProxyTarget[];
    updatedAt: Date;
}

function toDate(value: unknown): Date {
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
        const d = new Date(value);
        if (!Number.isNaN(d.getTime())) return d;
    }
    return new Date(0);
}

/**
 * Replaces common non-GSM-7 Unicode punctuation (smart quotes, em/en-dashes, ellipsis)
 * with GSM-7 equivalents so automated SMS templates do not fall back to 70-char UCS-2 segments.
 */
export function normalizeGsm7Punctuation(text: string): string {
    return text
        .replace(/[\u2013\u2014]/g, "-")
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/\u2026/g, "...")
        .replace(/\u2022/g, "*")
        .replace(/\u00B7/g, "-")
        .replace(/\u2192|\u21B3/g, "->");
}

export function formatShortPhone(phone: string): string {
    const digits = phone.replace(/\D/g, "");
    if (digits.length >= 4) {
        return `***${digits.slice(-4)}`;
    }
    return phone;
}

export function formatTargetLabel(
    target: { slot: number; phone: string; name: string | null },
    includeSlot = true
): string {
    const nameOrPhone = target.name ? `${target.name} (${formatShortPhone(target.phone)})` : target.phone;
    return includeSlot ? `#${target.slot} ${nameOrPhone}` : nameOrPhone;
}

function sessionDocId(tenantId: string, orgNumber: string, hostPhone: string): string {
    return `${tenantId}__${orgNumber.replace(/[^+\d]/g, "")}__${hostPhone.replace(/[^+\d]/g, "")}`;
}

function contactDocId(tenantId: string, phone: string): string {
    return `${tenantId}__${phone.replace(/[^+\d]/g, "")}`;
}

function parseSessionDoc(id: string, data: Record<string, unknown>): SmsProxySession {
    const rawTargets = Array.isArray(data.targets) ? data.targets : [];
    const targets: ProxyTarget[] = rawTargets
        .filter((t): t is Record<string, unknown> =>
            Boolean(t && typeof t === "object" && typeof (t as Record<string, unknown>).phone === "string")
        )
        .map((t) => ({
            slot: Number(t.slot) || 1,
            phone: String(t.phone),
            name: typeof t.name === "string" && t.name.trim() ? t.name.trim() : null,
            lastInboundAt: toDate(t.lastInboundAt),
            lastOutboundAt: t.lastOutboundAt ? toDate(t.lastOutboundAt) : null
        }));

    return {
        id,
        tenantId: String(data.tenantId ?? ""),
        tenantName: String(data.tenantName ?? "PartyLine"),
        orgNumber: String(data.orgNumber ?? ""),
        hostPhone: String(data.hostPhone ?? ""),
        hostUid: typeof data.hostUid === "string" ? data.hostUid : null,
        hostName: typeof data.hostName === "string" ? data.hostName : null,
        activeEventId: typeof data.activeEventId === "string" ? data.activeEventId : null,
        activeEventTitle: typeof data.activeEventTitle === "string" ? data.activeEventTitle : null,
        lastRemindedEventId: typeof data.lastRemindedEventId === "string" ? data.lastRemindedEventId : null,
        lastRemindedAt: data.lastRemindedAt ? toDate(data.lastRemindedAt) : null,
        defaultSlot: Number(data.defaultSlot) || 1,
        targets,
        updatedAt: toDate(data.updatedAt)
    };
}

async function logRelaySmsEvent(params: {
    sid: string | null;
    from: string;
    to: string;
    body: string;
    tenantId: string;
    eventId?: string | null;
    direction?: string;
    extra?: Record<string, unknown>;
}) {
    try {
        await db.collection("twilio_events").add({
            type: "sms",
            sid: params.sid,
            from: params.from,
            to: params.to,
            body: params.body,
            direction: params.direction ?? "outbound-proxy-relay",
            isProxyRelay: true,
            tenantId: params.tenantId,
            eventId: params.eventId ?? null,
            receivedAt: new Date(),
            ...(params.extra ?? {})
        });
    } catch (err) {
        console.warn("Failed to log proxy relay SMS event:", err);
    }
}

/**
 * Ensures the very first SMS sent from an organization to an external phone number
 * includes required A2P 10DLC disclosure and service description.
 */
export async function prepareExternalOutboundSms(
    tenantId: string,
    orgName: string,
    externalPhone: string,
    body: string
): Promise<{ finalBody: string; isFirstContact: boolean }> {
    const normalized = normalizePhoneNumber(externalPhone) ?? externalPhone.trim();
    const cleanOrg = orgName.trim() || "PartyLine";
    const ref = db.collection("sms_contacts").doc(contactDocId(tenantId, normalized));
    const snap = await ref.get();
    const data = snap.exists ? snap.data()! : null;

    if (data?.hasReceivedIntro === true) {
        return { finalBody: body.slice(0, 1600), isFirstContact: false };
    }

    const disclosure = `\n\n[${cleanOrg} via PartyLine: Proxied support SMS. Msg freq varies, msg & data rates may apply. Reply STOP to opt out, HELP for help.]`;
    const maxBodyLen = Math.max(100, 1600 - disclosure.length);
    const trimmedBody = body.length > maxBodyLen ? `${body.slice(0, maxBodyLen - 3)}...` : body;
    const finalBody = `${trimmedBody}${disclosure}`;

    const now = new Date();
    await ref.set(
        {
            tenantId,
            phone: normalized,
            role: "external",
            hasReceivedIntro: true,
            firstContactedAt: data?.firstContactedAt ?? now,
            updatedAt: now
        },
        { merge: true }
    );

    return { finalBody, isFirstContact: true };
}

/**
 * Marks a phone number as opted out or opted back in (STOP / START).
 */
export async function updateSmsOptOutStatus(tenantId: string, phone: string, optedOut: boolean): Promise<void> {
    const normalized = normalizePhoneNumber(phone) ?? phone.trim();
    const ref = db.collection("sms_contacts").doc(contactDocId(tenantId, normalized));
    await ref.set(
        {
            tenantId,
            phone: normalized,
            optedOut,
            optedIn: optedOut ? false : true,
            memberOptInPending: false,
            ...(optedOut ? {} : { optedInAt: new Date() }),
            updatedAt: new Date()
        },
        { merge: true }
    );
}

export type SmsOptInStatus = "opted_in" | "pending" | "opted_out" | "not_sent";

export function computeMemberPhoneVerified(params: {
    normalizedPhone: string | null;
    memberData?: Record<string, unknown> | null;
    userData?: Record<string, unknown> | null;
    authUser?: UserRecord | null;
    smsContactData?: Record<string, unknown> | null;
}): boolean {
    const { normalizedPhone, memberData, userData, authUser, smsContactData } = params;
    if (!normalizedPhone) return false;
    if (smsContactData?.optedOut === true) return false;
    if (smsContactData?.optedIn === true) return true;
    if (memberData?.phoneVerified === true || userData?.phoneVerified === true) return true;
    if (
        authUser?.phoneNumber &&
        authUser.phoneNumber === normalizedPhone &&
        memberData?.phoneVerified !== false &&
        userData?.phoneVerified !== false
    ) {
        return true;
    }
    return false;
}

export function computeMemberSmsOptInStatus(
    smsContactData: Record<string, unknown> | null | undefined,
    isPhoneVerified: boolean
): SmsOptInStatus {
    if (smsContactData?.optedOut === true) return "opted_out";
    if (smsContactData?.optedIn === true || isPhoneVerified) return "opted_in";
    if (smsContactData?.memberOptInPending === true || smsContactData?.memberOptInSentAt) return "pending";
    return "not_sent";
}

/**
 * Verifies whether sending SMS to `phone` within `tenantId` satisfies A2P 10DLC opt-in
 * and team-member phone verification rules.
 */
export async function checkSmsSendAllowedForRecipient(
    tenantId: string,
    phone: string
): Promise<{ allowed: boolean; reason?: string }> {
    const normalized = normalizePhoneNumber(phone) ?? phone.trim();
    if (!normalized) {
        return { allowed: false, reason: "Invalid recipient phone number." };
    }

    const contactSnap = await db.collection("sms_contacts").doc(contactDocId(tenantId, normalized)).get();
    const contactData = contactSnap.exists ? contactSnap.data()! : null;

    if (contactData?.optedOut === true) {
        return {
            allowed: false,
            reason: "This recipient opted out of SMS (replied STOP). They must reply START or YES before receiving messages."
        };
    }

    // If this number belongs to a team member in this tenant, require phone verification or explicit SMS opt-in
    const membersSnap = await db
        .collection("tenants")
        .doc(tenantId)
        .collection("members")
        .where("phoneNumber", "==", normalized)
        .get();

    if (!membersSnap.empty) {
        const activeMemberDocs = membersSnap.docs.filter((d) => !d.data().isDeleted);
        if (activeMemberDocs.length > 0) {
            let hasAnyVerified = false;
            for (const mDoc of activeMemberDocs) {
                const mData = mDoc.data();
                const [uSnap, authUser] = await Promise.all([
                    db.collection("users").doc(mDoc.id).get(),
                    auth.getUser(mDoc.id).catch(() => null)
                ]);
                const verified = computeMemberPhoneVerified({
                    normalizedPhone: normalized,
                    memberData: mData,
                    userData: uSnap.exists ? uSnap.data()! : null,
                    authUser,
                    smsContactData: contactData
                });
                if (verified) {
                    hasAnyVerified = true;
                    break;
                }
            }
            if (!hasAnyVerified) {
                return {
                    allowed: false,
                    reason: "For A2P 10DLC compliance, texting this team member is restricted until they verify their phone number in Account Settings or reply YES / START to their opt-in SMS."
                };
            }
        }
    }

    return { allowed: true };
}

/**
 * Marks a member phone number as opted-in and verified for SMS after inbound START / YES.
 */
export async function markMemberPhoneOptedIn(tenantId: string, phone: string): Promise<void> {
    const normalized = normalizePhoneNumber(phone) ?? phone.trim();
    if (!normalized) return;

    await updateSmsOptOutStatus(tenantId, normalized, false);

    const now = new Date();
    const membersSnap = await db
        .collection("tenants")
        .doc(tenantId)
        .collection("members")
        .where("phoneNumber", "==", normalized)
        .get();

    if (membersSnap.empty) return;

    const batch = db.batch();
    for (const mDoc of membersSnap.docs) {
        if (mDoc.data().isDeleted) continue;
        batch.set(mDoc.ref, { phoneVerified: true, updatedAt: now }, { merge: true });
        batch.set(db.collection("users").doc(mDoc.id), { phoneVerified: true, updatedAt: now }, { merge: true });
    }
    await batch.commit();
}

/**
 * Sends the initial A2P 10DLC member onboarding & opt-in request SMS when adding a new member
 * with an unverified phone number.
 */
export async function sendMemberOptInSms(params: {
    tenantId: string;
    memberUid: string;
    memberName: string;
    memberRole: string;
    phoneNumber: string;
    actorUid?: string | null;
}): Promise<{ sent: boolean; sid?: string; reason?: string }> {
    const normalized = normalizePhoneNumber(params.phoneNumber);
    if (!normalized) {
        return { sent: false, reason: "Invalid phone number format." };
    }

    const tenantDoc = await db.collection("tenants").doc(params.tenantId).get();
    if (!tenantDoc.exists) {
        return { sent: false, reason: "Organization not found." };
    }

    const tenantData = tenantDoc.data()!;
    const tenantNumbers = getPhoneNumbers(tenantData.phoneNumbers);
    if (tenantNumbers.length === 0) {
        return { sent: false, reason: "Organization does not have an active Twilio phone number yet." };
    }

    const orgNumber = tenantNumbers[0];
    const cleanOrg =
        typeof tenantData.name === "string" && tenantData.name.trim() ? tenantData.name.trim() : "PartyLine";

    const contactRef = db.collection("sms_contacts").doc(contactDocId(params.tenantId, normalized));
    const contactSnap = await contactRef.get();
    const contactData = contactSnap.exists ? contactSnap.data()! : null;
    if (contactData?.optedOut === true) {
        return { sent: false, reason: "Recipient has previously opted out via STOP." };
    }

    const cleanName = params.memberName.trim();
    const greeting = cleanName ? `Hi ${cleanName}, ` : "";
    const body =
        `${greeting}${cleanOrg} added you to PartyLine (${params.memberRole}) for shift alerts & routing. ` +
        `Sign in at https://partyline.lucasbacchi.com/login to verify. ` +
        `Reply YES or START to opt in to shift & support SMS, STOP to opt out, HELP for help. ` +
        `Msg freq varies; msg & data rates may apply.`;

    const sent = await getTwilioClient().messages.create({
        from: orgNumber,
        to: normalized,
        body: body.slice(0, 1600)
    });

    await logRelaySmsEvent({
        sid: sent.sid,
        from: orgNumber,
        to: normalized,
        body,
        tenantId: params.tenantId,
        extra: { memberOptInInvite: true, targetUid: params.memberUid }
    });

    void recordAuditLog({
        category: "twilio",
        action: "sms.member_optin_invite",
        summary: `Sent A2P 10DLC member opt-in & sign-in SMS to ${normalized}`,
        actorUid: params.actorUid ?? null,
        tenantId: params.tenantId,
        tenantName: cleanOrg,
        targetId: sent.sid,
        source: "backend",
        metadata: { targetUid: params.memberUid, to: normalized, from: orgNumber }
    });

    const now = new Date();
    await contactRef.set(
        {
            tenantId: params.tenantId,
            phone: normalized,
            role: "host",
            hasReceivedIntro: true,
            memberOptInPending: true,
            memberOptInSentAt: now,
            firstContactedAt: contactData?.firstContactedAt ?? now,
            updatedAt: now
        },
        { merge: true }
    );

    return { sent: true, sid: sent.sid };
}

/**
 * Sends a one-time welcome, A2P 10DLC disclosure, onboarding check, and SMS command guide
 * the very first time PartyLine ever texts a building host's cell phone.
 */
export async function maybeSendHostOnboardingSms(params: {
    tenantId: string;
    orgName: string;
    orgNumber: string;
    hostPhone: string;
    hostUid: string | null;
}): Promise<boolean> {
    const normalized = normalizePhoneNumber(params.hostPhone) ?? params.hostPhone.trim();
    const allowedCheck = await checkSmsSendAllowedForRecipient(params.tenantId, normalized);
    if (!allowedCheck.allowed) {
        throw new Error(allowedCheck.reason || "Host phone is restricted from receiving SMS.");
    }
    const ref = db.collection("sms_contacts").doc(contactDocId(params.tenantId, normalized));
    const snap = await ref.get();
    const data = snap.exists ? snap.data()! : null;

    if (data?.hasReceivedHostOnboarding === true) {
        return false;
    }

    const cleanOrg = params.orgName.trim() || "Your organization";
    let onboardingHint = "";

    if (params.hostUid) {
        const [authUser, userDoc] = await Promise.all([
            auth.getUser(params.hostUid).catch(() => null),
            db.collection("users").doc(params.hostUid).get()
        ]);
        const userData = userDoc.exists ? userDoc.data() : null;
        const missingName = !(authUser?.displayName || userData?.displayName);
        const missingEmail = !(authUser?.email || userData?.email);
        const unverifiedPhone = !authUser?.phoneNumber;

        const missingSteps: string[] = [];
        if (missingName) missingSteps.push("add your name");
        if (missingEmail) missingSteps.push("add an email");
        if (unverifiedPhone) missingSteps.push("verify your phone for SMS sign-in");

        if (missingSteps.length > 0) {
            onboardingHint = `\nSetup needed: Please ${missingSteps.join(", ")} at https://partyline.lucasbacchi.com/account`;
        }
    }

    const welcomeBody =
        `Welcome to PartyLine (${cleanOrg})! ` +
        `${cleanOrg} uses PartyLine so callers/renters can reach on-duty hosts without revealing your personal number.\n` +
        `How SMS works: Reply directly to text the active caller back. ` +
        `Commands: LIST (active callers), SWITCH #N (change default), #N <msg> (text #N once), HELP (command guide).` +
        onboardingHint +
        `\nMsg freq varies. Msg & data rates may apply. Reply STOP to opt out, HELP for help.`;

    const sent = await getTwilioClient().messages.create({
        from: params.orgNumber,
        to: normalized,
        body: welcomeBody.slice(0, 1600)
    });

    await logRelaySmsEvent({
        sid: sent.sid,
        from: params.orgNumber,
        to: normalized,
        body: welcomeBody,
        tenantId: params.tenantId
    });
    void recordAuditLog({
        category: "twilio",
        action: "sms.host_onboarding",
        summary: `Sent first-time PartyLine host onboarding SMS to ${normalized}`,
        actorUid: params.hostUid,
        tenantId: params.tenantId,
        tenantName: cleanOrg,
        targetId: sent.sid,
        source: "twilio-webhook",
        metadata: { hostPhone: normalized, orgNumber: params.orgNumber }
    });

    const now = new Date();
    await ref.set(
        {
            tenantId: params.tenantId,
            phone: normalized,
            role: "host",
            hasReceivedIntro: true,
            hasReceivedHostOnboarding: true,
            firstContactedAt: data?.firstContactedAt ?? now,
            updatedAt: now
        },
        { merge: true }
    );

    return true;
}

/**
 * Proxies an inbound external SMS to the on-duty host while maintaining clean formatting,
 * multi-caller slot numbering (#1, #2...), and per-shift reply reminders.
 */
export async function forwardExternalSmsToHost(params: {
    tenantId: string;
    tenantName: string;
    orgNumber: string;
    hostPhone: string;
    hostUid: string | null;
    hostName: string | null;
    eventId: string;
    eventTitle: string;
    externalPhone: string;
    externalName: string | null;
    body: string;
}): Promise<{ sid: string }> {
    const allowedCheck = await checkSmsSendAllowedForRecipient(params.tenantId, params.hostPhone);
    if (!allowedCheck.allowed) {
        throw new Error(allowedCheck.reason || "Host phone has not verified or opted in to SMS.");
    }

    const now = new Date();
    const docId = sessionDocId(params.tenantId, params.orgNumber, params.hostPhone);
    const sessionRef = db.collection("sms_proxy_sessions").doc(docId);
    const sessionSnap = await sessionRef.get();

    const existing = sessionSnap.exists ? parseSessionDoc(docId, sessionSnap.data()!) : null;
    const isSessionFresh = existing ? now.getTime() - existing.updatedAt.getTime() < SESSION_STALE_MS : false;

    let targets: ProxyTarget[] = isSessionFresh && existing ? [...existing.targets] : [];
    // Prune stale targets (> 4h old)
    targets = targets.filter((t) => now.getTime() - t.lastInboundAt.getTime() < SESSION_STALE_MS);

    let defaultSlot = isSessionFresh && existing ? existing.defaultSlot : 1;
    let targetEntry = targets.find((t) => t.phone === params.externalPhone);
    const wasNewCaller = !targetEntry;

    if (targetEntry) {
        targetEntry.lastInboundAt = now;
        if (params.externalName) {
            targetEntry.name = params.externalName;
        }
    } else {
        const nextSlot = targets.length === 0 ? 1 : Math.max(...targets.map((t) => t.slot)) + 1;
        targetEntry = {
            slot: nextSlot,
            phone: params.externalPhone,
            name: params.externalName,
            lastInboundAt: now,
            lastOutboundAt: null
        };
        targets.push(targetEntry);
        if (targets.length > MAX_TARGETS_PER_SESSION) {
            targets = targets.slice(-MAX_TARGETS_PER_SESSION);
        }
    }

    // Determine whether an existing default target is still recent enough to preserve
    const currentDefault = targets.find((t) => t.slot === defaultSlot);
    const hasRecentOtherDefault =
        Boolean(currentDefault) &&
        currentDefault!.phone !== params.externalPhone &&
        now.getTime() - currentDefault!.lastInboundAt.getTime() < CONCURRENT_CALLER_WINDOW_MS;

    if (!currentDefault || (!hasRecentOtherDefault && wasNewCaller)) {
        defaultSlot = targetEntry.slot;
    }

    // Send one-time onboarding & 10DLC guide if this is the very first SMS ever sent to this host
    const sentHostWelcome = await maybeSendHostOnboardingSms({
        tenantId: params.tenantId,
        orgName: params.tenantName,
        orgNumber: params.orgNumber,
        hostPhone: params.hostPhone,
        hostUid: params.hostUid
    });

    // Check if we should include the per-shift/event reminder
    const isNewEvent = !existing || existing.lastRemindedEventId !== params.eventId;
    const reminderExpired =
        !existing?.lastRemindedAt || now.getTime() - existing.lastRemindedAt.getTime() > SHIFT_REMINDER_INTERVAL_MS;
    const includeShiftHeader = !sentHostWelcome && (isNewEvent || reminderExpired || wasNewCaller);

    const cleanEventTitle = normalizeGsm7Punctuation(params.eventTitle);
    const senderDisplay = normalizeGsm7Punctuation(
        targetEntry.name ? `${targetEntry.name} (${formatShortPhone(targetEntry.phone)})` : targetEntry.phone
    );
    const multiCaller = targets.length > 1;
    const activeDefault = targets.find((t) => t.slot === defaultSlot) ?? targetEntry;

    let formattedBody: string;
    if (multiCaller) {
        if (wasNewCaller && hasRecentOtherDefault) {
            formattedBody =
                `New #${targetEntry.slot} ${senderDisplay} - ${cleanEventTitle}\n` +
                `${params.body}\n` +
                `--\nDefault is still ${normalizeGsm7Punctuation(formatTargetLabel(activeDefault))}. Reply "#${targetEntry.slot} <msg>" or "SWITCH #${targetEntry.slot}".`;
        } else if (targetEntry.slot !== defaultSlot) {
            formattedBody =
                `#${targetEntry.slot} ${senderDisplay}:\n${params.body}\n` +
                `(Default is #${defaultSlot}. Reply "#${targetEntry.slot} <msg>" or "SWITCH #${targetEntry.slot}")`;
        } else if (includeShiftHeader) {
            formattedBody =
                `#${targetEntry.slot} ${senderDisplay} - ${cleanEventTitle}\n` +
                `${params.body}\n` +
                `--\nReply here to send a message back. (LIST / SWITCH # / HELP)`;
        } else {
            formattedBody = `#${targetEntry.slot} ${normalizeGsm7Punctuation(targetEntry.name || formatShortPhone(targetEntry.phone))}: ${params.body}`;
        }
    } else if (includeShiftHeader || sentHostWelcome) {
        formattedBody =
            `${senderDisplay} - ${cleanEventTitle}\n` + `${params.body}\n` + `--\nReply here to send a message back.`;
    } else {
        formattedBody = `${normalizeGsm7Punctuation(targetEntry.name || formatShortPhone(targetEntry.phone))}: ${params.body}`;
    }

    const sent = await getTwilioClient().messages.create({
        from: params.orgNumber,
        to: params.hostPhone,
        body: formattedBody.slice(0, 1600)
    });

    await logRelaySmsEvent({
        sid: sent.sid,
        from: params.orgNumber,
        to: params.hostPhone,
        body: formattedBody,
        tenantId: params.tenantId,
        eventId: params.eventId
    });

    await sessionRef.set({
        id: docId,
        tenantId: params.tenantId,
        tenantName: params.tenantName,
        orgNumber: params.orgNumber,
        hostPhone: params.hostPhone,
        hostUid: params.hostUid,
        hostName: params.hostName,
        activeEventId: params.eventId,
        activeEventTitle: params.eventTitle,
        lastRemindedEventId:
            includeShiftHeader || sentHostWelcome ? params.eventId : (existing?.lastRemindedEventId ?? params.eventId),
        lastRemindedAt: includeShiftHeader || sentHostWelcome ? now : (existing?.lastRemindedAt ?? now),
        defaultSlot,
        targets,
        updatedAt: now
    });

    return { sid: sent.sid };
}

export interface ResolvedOnDutyHost {
    hostUid: string | null;
    hostName: string | null;
    hostPhone: string;
}

export interface ResolvedActiveEvent {
    id: string;
    title: string;
    renterName: string | null;
    renterPhone: string | null;
    dayOfContactName: string | null;
    dayOfContactPhone: string | null;
    onDutyHost: ResolvedOnDutyHost | null;
}

export async function resolveSavedContactName(tenantId: string, phone: string): Promise<string | null> {
    const normalized = normalizePhoneNumber(phone) ?? phone.trim();
    if (!normalized) return null;
    try {
        const snap = await db
            .collection("tenants")
            .doc(tenantId)
            .collection("contacts")
            .where("phoneNumber", "==", normalized)
            .limit(1)
            .get();
        if (snap.empty) return null;
        const data = snap.docs[0].data();
        const fullName = [data.firstName, data.lastName]
            .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
            .map((s) => s.trim())
            .join(" ");
        if (fullName) return fullName;
        if (typeof data.nickname === "string" && data.nickname.trim()) return data.nickname.trim();
        if (typeof data.organization === "string" && data.organization.trim()) return data.organization.trim();
        return null;
    } catch {
        return null;
    }
}

export async function resolveActiveEventAndHost(tenantId: string): Promise<ResolvedActiveEvent | null> {
    const now = new Date();
    const [tenantDoc, eventsSnap] = await Promise.all([
        db.collection("tenants").doc(tenantId).get(),
        db.collection("tenants").doc(tenantId).collection("events").get()
    ]);
    const timeZone =
        typeof tenantDoc.data()?.settings?.timezone === "string"
            ? (tenantDoc.data()!.settings.timezone as string)
            : "America/New_York";
    const activeDoc = selectActiveEventDoc(eventsSnap.docs, now, timeZone);
    if (!activeDoc) return null;

    const data = activeDoc.data();
    const candidateHosts = [
        {
            uid: (data.primaryUid || data.primaryHostUid) as string | undefined,
            phone: (data.primaryPhone || data.primaryHostPhone) as string | undefined,
            name: (data.primaryName || data.primaryHostName) as string | undefined
        },
        {
            uid: (data.backupUid || data.backupHostUid) as string | undefined,
            phone: (data.backupPhone || data.backupHostPhone) as string | undefined,
            name: (data.backupName || data.backupHostName) as string | undefined
        }
    ];

    let onDutyHost: ResolvedOnDutyHost | null = null;
    for (const host of candidateHosts) {
        if (!host.uid && !host.phone) continue;

        let isDnd = false;
        let profilePhone: unknown = null;
        let profileName: string | null = null;
        if (host.uid) {
            const userDoc = await db.collection("users").doc(host.uid).get();
            if (userDoc.exists) {
                isDnd = userDoc.data()?.doNotDisturb === true;
                profilePhone = userDoc.data()?.phoneNumber;
                if (typeof userDoc.data()?.displayName === "string" && userDoc.data()!.displayName.trim()) {
                    profileName = userDoc.data()!.displayName.trim();
                }
            }
            if (!host.phone && !profilePhone) {
                const memberDoc = await db
                    .collection("tenants")
                    .doc(tenantId)
                    .collection("members")
                    .doc(host.uid)
                    .get();
                profilePhone = memberDoc.data()?.phoneNumber;
                if (!profileName && typeof memberDoc.data()?.displayName === "string") {
                    profileName = memberDoc.data()!.displayName.trim();
                }
            }
        }

        if (isDnd) continue;
        const normalized =
            normalizePhoneNumber(host.phone ?? "") ??
            normalizePhoneNumber(typeof profilePhone === "string" ? profilePhone : "");
        if (normalized) {
            onDutyHost = {
                hostUid: host.uid ?? null,
                hostName: (typeof host.name === "string" && host.name.trim() ? host.name.trim() : null) ?? profileName,
                hostPhone: normalized
            };
            break;
        }
    }

    return {
        id: activeDoc.id,
        title: typeof data.title === "string" && data.title.trim() ? data.title.trim() : "On Duty",
        renterName: typeof data.renterName === "string" && data.renterName.trim() ? data.renterName.trim() : null,
        renterPhone: typeof data.renterPhone === "string" ? normalizePhoneNumber(data.renterPhone) : null,
        dayOfContactName:
            typeof data.dayOfContactName === "string" && data.dayOfContactName.trim()
                ? data.dayOfContactName.trim()
                : null,
        dayOfContactPhone:
            typeof data.dayOfContactPhone === "string" ? normalizePhoneNumber(data.dayOfContactPhone) : null,
        onDutyHost
    };
}

export async function findHostProxySession(
    tenantId: string,
    orgNumber: string,
    hostPhone: string
): Promise<SmsProxySession | null> {
    const docId = sessionDocId(tenantId, orgNumber, hostPhone);
    const snap = await db.collection("sms_proxy_sessions").doc(docId).get();
    if (!snap.exists) return null;
    const session = parseSessionDoc(docId, snap.data()!);
    if (Date.now() - session.updatedAt.getTime() > SESSION_STALE_MS) {
        return null;
    }
    return session;
}

/**
 * Handles an inbound SMS from a building host (commands: HELP, LIST, SWITCH #N, #N <msg>, or normal reply).
 * Returns `{ handled: true, ... }` when the sender is recognized as a host with a session or command.
 */
export async function handleHostProxySms(params: {
    tenantId: string;
    tenantName: string;
    orgNumber: string;
    hostPhone: string;
    isCurrentOnDutyHost: boolean;
    inboundSid: string | null;
    rawBody: string;
}): Promise<{
    handled: boolean;
    replyToHost?: string;
    proxiedToExternal?: string;
    eventId?: string | null;
}> {
    const session = await findHostProxySession(params.tenantId, params.orgNumber, params.hostPhone);
    const trimmed = params.rawBody.trim();
    const upper = trimmed.toUpperCase();

    // Only intercept if this sender has an active proxy session OR is the current on-duty host sending a command
    const isHelpCommand = upper === "HELP" || upper === "?";
    const isListCommand = upper === "LIST" || upper === "WHO";
    const switchMatch = trimmed.match(/^(?:SWITCH|SELECT|USE)\s+#?(\d{1,2})$/i);
    const slotReplyMatch = trimmed.match(/^#(\d{1,2})(?:\s*[:\-]\s*|\s+)([\s\S]+)$/);

    if (!session && !params.isCurrentOnDutyHost) {
        return { handled: false };
    }

    // 1. HELP command
    if (isHelpCommand) {
        const activeTarget = session?.targets.find((t) => t.slot === session.defaultSlot);
        const currentLine = activeTarget ? `\nCurrent default: ${formatTargetLabel(activeTarget)}` : "";
        return {
            handled: true,
            eventId: session?.activeEventId ?? null,
            replyToHost:
                `PartyLine Host Commands (${normalizeGsm7Punctuation(params.tenantName)}):\n` +
                `- Reply normally -> texts default caller\n` +
                `- #2 <msg> -> reply once to caller #2\n` +
                `- LIST -> show active callers\n` +
                `- SWITCH #2 -> make #2 default\n` +
                `- HELP -> show this guide` +
                normalizeGsm7Punctuation(currentLine)
        };
    }

    // 2. LIST command
    if (isListCommand) {
        if (!session || session.targets.length === 0) {
            return {
                handled: true,
                eventId: session?.activeEventId ?? null,
                replyToHost: `No active SMS callers right now for ${params.tenantName}.`
            };
        }
        const lines = session.targets.map((t) => {
            const defTag = t.slot === session.defaultSlot ? " [default]" : "";
            return `${formatTargetLabel(t)}${defTag}`;
        });
        return {
            handled: true,
            eventId: session.activeEventId,
            replyToHost: `Active callers (${params.tenantName}):\n${lines.join("\n")}\nUse "#N <msg>" or "SWITCH #N".`
        };
    }

    // 3. SWITCH #N command
    if (switchMatch) {
        const requestedSlot = Number(switchMatch[1]);
        if (!session || session.targets.length === 0) {
            return {
                handled: true,
                replyToHost: "No active SMS callers to switch to right now."
            };
        }
        const matched = session.targets.find((t) => t.slot === requestedSlot);
        if (!matched) {
            return {
                handled: true,
                eventId: session.activeEventId,
                replyToHost: `Caller #${requestedSlot} not found. Text LIST to see active callers.`
            };
        }

        await db.collection("sms_proxy_sessions").doc(session.id).set(
            {
                defaultSlot: requestedSlot,
                updatedAt: new Date()
            },
            { merge: true }
        );

        return {
            handled: true,
            eventId: session.activeEventId,
            replyToHost: `Switched default reply target to ${formatTargetLabel(matched)}. Reply normally to text them.`
        };
    }

    // 4. Explicit #N <msg> or normal reply to defaultSlot
    if (!session || session.targets.length === 0) {
        if (slotReplyMatch || params.isCurrentOnDutyHost) {
            return {
                handled: true,
                replyToHost:
                    "No active caller conversation found to reply to. Wait for an incoming text or reply from the Web Inbox."
            };
        }
        return { handled: false };
    }

    let chosenTarget: ProxyTarget | undefined;
    let outboundText: string;

    if (slotReplyMatch) {
        const slotNum = Number(slotReplyMatch[1]);
        chosenTarget = session.targets.find((t) => t.slot === slotNum);
        if (!chosenTarget) {
            return {
                handled: true,
                eventId: session.activeEventId,
                replyToHost: `Caller #${slotNum} not found. Text LIST to see active callers.`
            };
        }
        outboundText = slotReplyMatch[2].trim();
    } else {
        chosenTarget =
            session.targets.find((t) => t.slot === session.defaultSlot) ?? session.targets[session.targets.length - 1];
        outboundText = trimmed;
    }

    if (!outboundText) {
        return {
            handled: true,
            eventId: session.activeEventId,
            replyToHost: "Cannot send an empty reply."
        };
    }

    const { finalBody } = await prepareExternalOutboundSms(
        params.tenantId,
        params.tenantName,
        chosenTarget.phone,
        outboundText
    );

    const sent = await getTwilioClient().messages.create({
        from: params.orgNumber,
        to: chosenTarget.phone,
        body: finalBody
    });

    const now = new Date();
    // Log the actual customer-facing outbound message so it renders inside the customer's Web Inbox thread
    await db.collection("twilio_events").add({
        type: "sms",
        sid: sent.sid,
        from: params.orgNumber,
        to: chosenTarget.phone,
        body: finalBody,
        direction: "outbound-proxy",
        status: sent.status,
        tenantId: params.tenantId,
        eventId: session.activeEventId,
        proxiedFromHostUid: session.hostUid,
        proxiedFromHostName: session.hostName ?? "On-Duty Host",
        proxiedFromHostPhone: params.hostPhone,
        receivedAt: now
    });
    void recordAuditLog({
        category: "twilio",
        action: "sms.proxy_outbound",
        summary: `Host ${session.hostName ?? params.hostPhone} replied via SMS proxy → ${chosenTarget.phone}`,
        actorUid: session.hostUid,
        actorName: session.hostName,
        tenantId: params.tenantId,
        tenantName: params.tenantName,
        targetId: sent.sid,
        source: "twilio-webhook",
        metadata: {
            from: params.orgNumber,
            to: chosenTarget.phone,
            slot: chosenTarget.slot,
            hostPhone: params.hostPhone,
            eventId: session.activeEventId,
            bodyPreview: outboundText.slice(0, 160)
        }
    });

    // Update target's lastOutboundAt timestamp
    const updatedTargets = session.targets.map((t) =>
        t.slot === chosenTarget!.slot ? { ...t, lastOutboundAt: now } : t
    );
    await db.collection("sms_proxy_sessions").doc(session.id).set(
        {
            targets: updatedTargets,
            updatedAt: now
        },
        { merge: true }
    );

    return {
        handled: true,
        proxiedToExternal: chosenTarget.phone,
        eventId: session.activeEventId
    };
}

/**
 * Syncs an online Web Inbox reply back to the on-duty host's SMS thread so both
 * Web and Phone SMS histories remain aligned (even if the same host replied online).
 */
export async function syncWebReplyToHostSms(params: {
    tenantId: string;
    tenantName: string;
    orgNumber: string;
    externalPhone: string;
    senderName: string;
    body: string;
    activeHostPhone?: string | null;
    activeHostUid?: string | null;
    activeHostName?: string | null;
    activeEventId?: string | null;
    activeEventTitle?: string | null;
}): Promise<void> {
    const now = new Date();
    const sessionsSnap = await db
        .collection("sms_proxy_sessions")
        .where("tenantId", "==", params.tenantId)
        .where("orgNumber", "==", params.orgNumber)
        .get();

    // Find all fresh proxy sessions that already include this external caller
    const matchingSessions: SmsProxySession[] = [];
    for (const d of sessionsSnap.docs) {
        const s = parseSessionDoc(d.id, d.data());
        if (now.getTime() - s.updatedAt.getTime() >= SESSION_STALE_MS) continue;
        if (s.targets.some((t) => t.phone === params.externalPhone)) {
            matchingSessions.push(s);
        }
    }

    const notifiedHostPhones = new Set<string>();

    for (const session of matchingSessions) {
        const target = session.targets.find((t) => t.phone === params.externalPhone)!;
        const targetLabel = normalizeGsm7Punctuation(formatTargetLabel(target, session.targets.length > 1));
        const preview = params.body.length > 240 ? `${params.body.slice(0, 237)}...` : params.body;
        const syncMsg = `-> ${normalizeGsm7Punctuation(params.senderName)} (Web) to ${targetLabel}: ${preview}`;

        try {
            const sent = await getTwilioClient().messages.create({
                from: params.orgNumber,
                to: session.hostPhone,
                body: syncMsg.slice(0, 1600)
            });
            await logRelaySmsEvent({
                sid: sent.sid,
                from: params.orgNumber,
                to: session.hostPhone,
                body: syncMsg,
                tenantId: params.tenantId,
                eventId: session.activeEventId
            });
            notifiedHostPhones.add(session.hostPhone);

            const updatedTargets = session.targets.map((t) =>
                t.phone === params.externalPhone ? { ...t, lastOutboundAt: now } : t
            );
            await db.collection("sms_proxy_sessions").doc(session.id).set(
                {
                    targets: updatedTargets,
                    updatedAt: now
                },
                { merge: true }
            );
        } catch (err) {
            console.warn("Failed to sync web reply to proxy session host:", err);
        }
    }

    // If an active event host wasn't in a session with this caller yet, seed the session and notify them
    if (
        params.activeHostPhone &&
        !notifiedHostPhones.has(params.activeHostPhone) &&
        params.activeHostPhone !== params.externalPhone
    ) {
        const hostPhone = params.activeHostPhone;
        const docId = sessionDocId(params.tenantId, params.orgNumber, hostPhone);
        const sessionRef = db.collection("sms_proxy_sessions").doc(docId);
        const snap = await sessionRef.get();
        const existing = snap.exists ? parseSessionDoc(docId, snap.data()!) : null;
        const isFresh = existing ? now.getTime() - existing.updatedAt.getTime() < SESSION_STALE_MS : false;

        const targets: ProxyTarget[] = isFresh && existing ? [...existing.targets] : [];
        let target = targets.find((t) => t.phone === params.externalPhone);
        if (target) {
            target.lastOutboundAt = now;
        } else {
            const nextSlot = targets.length === 0 ? 1 : Math.max(...targets.map((t) => t.slot)) + 1;
            target = {
                slot: nextSlot,
                phone: params.externalPhone,
                name: null,
                lastInboundAt: now,
                lastOutboundAt: now
            };
            targets.push(target);
        }

        await maybeSendHostOnboardingSms({
            tenantId: params.tenantId,
            orgName: params.tenantName,
            orgNumber: params.orgNumber,
            hostPhone,
            hostUid: params.activeHostUid ?? null
        });

        const targetLabel = normalizeGsm7Punctuation(formatTargetLabel(target, targets.length > 1));
        const preview = params.body.length > 240 ? `${params.body.slice(0, 237)}...` : params.body;
        const syncMsg = `-> ${normalizeGsm7Punctuation(params.senderName)} (Web) to ${targetLabel}: ${preview}`;

        try {
            const sent = await getTwilioClient().messages.create({
                from: params.orgNumber,
                to: hostPhone,
                body: syncMsg.slice(0, 1600)
            });
            await logRelaySmsEvent({
                sid: sent.sid,
                from: params.orgNumber,
                to: hostPhone,
                body: syncMsg,
                tenantId: params.tenantId,
                eventId: params.activeEventId ?? null
            });

            await sessionRef.set({
                id: docId,
                tenantId: params.tenantId,
                tenantName: params.tenantName,
                orgNumber: params.orgNumber,
                hostPhone,
                hostUid: params.activeHostUid ?? null,
                hostName: params.activeHostName ?? null,
                activeEventId: params.activeEventId ?? null,
                activeEventTitle: params.activeEventTitle ?? null,
                lastRemindedEventId: existing?.lastRemindedEventId ?? params.activeEventId ?? null,
                lastRemindedAt: existing?.lastRemindedAt ?? now,
                defaultSlot: existing && isFresh ? existing.defaultSlot : target.slot,
                targets: targets.slice(-MAX_TARGETS_PER_SESSION),
                updatedAt: now
            });
        } catch (err) {
            console.warn("Failed to sync web reply to active event host:", err);
        }
    }
}
