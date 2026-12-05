import crypto from "node:crypto";
import type { Request, Response } from "express";
import type { QueryDocumentSnapshot } from "firebase-admin/firestore";
import twilio from "twilio";
import { db } from "./firebase.js";
import { getPhoneNumbers, getTwilioWebhookAuthToken } from "./twilio.js";
import { normalizePhoneNumber } from "./utils/phone.js";

export const DEFAULT_DEV_BASE_URL = "https://partyline-dev.lucasbacchi.com";
const CONFIG_COLLECTION = "system_config";
const CONFIG_DOC_ID = "dev_routing";
const CACHE_TTL_MS = 5_000;
const PROXY_TIMESTAMP_TOLERANCE_MS = 60_000;

export type DevRoutingConfig = {
    enabled: boolean;
    devBaseUrl: string;
    overrideNumbers: string[];
    overrideTenantIds: string[];
    updatedAt: string | null;
    updatedBy: string | null;
};

type CachedConfig = {
    config: DevRoutingConfig;
    expiresAt: number;
};

let cachedConfig: CachedConfig | null = null;

function defaultConfig(): DevRoutingConfig {
    return {
        enabled: false,
        devBaseUrl: DEFAULT_DEV_BASE_URL,
        overrideNumbers: [],
        overrideTenantIds: [],
        updatedAt: null,
        updatedBy: null
    };
}

export function invalidateDevRoutingCache(): void {
    cachedConfig = null;
}

function normalizeUrlBase(raw: unknown): string {
    if (typeof raw !== "string" || !raw.trim()) {
        return DEFAULT_DEV_BASE_URL;
    }
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("devBaseUrl must start with https:// or http://.");
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

function normalizePhoneList(values: unknown): string[] {
    if (!Array.isArray(values)) return [];
    const out: string[] = [];
    for (const item of values) {
        if (typeof item !== "string") continue;
        const trimmed = item.trim();
        if (!trimmed) continue;
        const normalized = normalizePhoneNumber(trimmed);
        if (!normalized) {
            throw new Error(`Invalid phone number in overrideNumbers: "${trimmed}"`);
        }
        if (!out.includes(normalized)) {
            out.push(normalized);
        }
    }
    return out;
}

function normalizeTenantIdList(values: unknown): string[] {
    if (!Array.isArray(values)) return [];
    const out: string[] = [];
    for (const item of values) {
        if (typeof item !== "string") continue;
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (!/^[A-Za-z0-9_-]{1,100}$/.test(trimmed)) {
            throw new Error(`Invalid tenant ID in overrideTenantIds: "${trimmed}"`);
        }
        if (!out.includes(trimmed)) {
            out.push(trimmed);
        }
    }
    return out;
}

function parseTimestamp(value: unknown): string | null {
    if (!value) return null;
    if (typeof value === "string") return value;
    if (value instanceof Date) return value.toISOString();
    if (
        typeof value === "object" &&
        value !== null &&
        "toDate" in value &&
        typeof (value as { toDate: () => Date }).toDate === "function"
    ) {
        return (value as { toDate: () => Date }).toDate().toISOString();
    }
    return null;
}

export async function getDevRoutingConfig(): Promise<DevRoutingConfig> {
    const now = Date.now();
    if (cachedConfig && cachedConfig.expiresAt > now) {
        return cachedConfig.config;
    }

    const doc = await db.collection(CONFIG_COLLECTION).doc(CONFIG_DOC_ID).get();
    if (!doc.exists) {
        const fallback = defaultConfig();
        cachedConfig = { config: fallback, expiresAt: now + CACHE_TTL_MS };
        return fallback;
    }

    const data = doc.data() ?? {};
    let devBaseUrl = DEFAULT_DEV_BASE_URL;
    try {
        devBaseUrl = normalizeUrlBase(data.devBaseUrl);
    } catch {
        devBaseUrl = DEFAULT_DEV_BASE_URL;
    }

    const overrideNumbers: string[] = Array.isArray(data.overrideNumbers)
        ? data.overrideNumbers.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : [];
    const overrideTenantIds: string[] = Array.isArray(data.overrideTenantIds)
        ? data.overrideTenantIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        : [];

    const config: DevRoutingConfig = {
        enabled: data.enabled === true,
        devBaseUrl,
        overrideNumbers,
        overrideTenantIds,
        updatedAt: parseTimestamp(data.updatedAt),
        updatedBy: typeof data.updatedBy === "string" ? data.updatedBy : null
    };

    cachedConfig = { config, expiresAt: now + CACHE_TTL_MS };
    return config;
}

export async function saveDevRoutingConfig(
    input: {
        enabled?: unknown;
        devBaseUrl?: unknown;
        overrideNumbers?: unknown;
        overrideTenantIds?: unknown;
    },
    actorIdentifier: string | null
): Promise<DevRoutingConfig> {
    const devBaseUrl = normalizeUrlBase(input.devBaseUrl ?? DEFAULT_DEV_BASE_URL);
    const overrideNumbers = normalizePhoneList(input.overrideNumbers ?? []);
    const overrideTenantIds = normalizeTenantIdList(input.overrideTenantIds ?? []);
    const enabled = input.enabled === true;
    const updatedAt = new Date();

    const record = {
        enabled,
        devBaseUrl,
        overrideNumbers,
        overrideTenantIds,
        updatedAt,
        updatedBy: actorIdentifier
    };

    await db.collection(CONFIG_COLLECTION).doc(CONFIG_DOC_ID).set(record, { merge: true });
    invalidateDevRoutingCache();

    return {
        ...record,
        updatedAt: updatedAt.toISOString()
    };
}

function canonicalizeBody(body: unknown): string {
    if (!body || typeof body !== "object") return "[]";
    const entries = Object.entries(body as Record<string, unknown>)
        .filter(([, value]) => value !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]);
    return JSON.stringify(entries);
}

function computeProxySignature(authToken: string, timestamp: string, path: string, body: unknown): string {
    const payload = `${timestamp}.${path}.${canonicalizeBody(body)}`;
    return crypto.createHmac("sha256", authToken).update(payload).digest("hex");
}

export function verifyDevProxyRequest(req: Request): boolean {
    if (req.header("X-PartyLine-Dev-Proxy") !== "1") {
        return false;
    }

    const timestamp = req.header("X-PartyLine-Proxy-Timestamp");
    const providedSig = req.header("X-PartyLine-Proxy-Signature");
    if (!timestamp || !providedSig) {
        return false;
    }

    const parsedTimestamp = Number(timestamp);
    if (!Number.isFinite(parsedTimestamp) || Math.abs(Date.now() - parsedTimestamp) > PROXY_TIMESTAMP_TOLERANCE_MS) {
        return false;
    }

    try {
        const authToken = getTwilioWebhookAuthToken();
        const expectedSig = computeProxySignature(authToken, timestamp, req.path, req.body);
        const expectedBuf = Buffer.from(expectedSig, "hex");
        const providedBuf = Buffer.from(providedSig, "hex");
        if (expectedBuf.length === 0 || expectedBuf.length !== providedBuf.length) {
            return false;
        }
        return crypto.timingSafeEqual(expectedBuf, providedBuf);
    } catch {
        return false;
    }
}

function isAlreadyOnDevTarget(req: Request, devBaseUrl: string): boolean {
    if (req.query.__devProxied === "1" || req.header("X-PartyLine-Dev-Proxy") === "1") {
        return true;
    }

    let devOrigin: string;
    try {
        devOrigin = new URL(devBaseUrl).origin.toLowerCase();
    } catch {
        return true;
    }

    const publicBase = process.env.PUBLIC_BASE_URL?.trim();
    if (publicBase) {
        try {
            if (new URL(publicBase).origin.toLowerCase() === devOrigin) {
                return true;
            }
        } catch {
            // ignore invalid PUBLIC_BASE_URL
        }
    }

    const rawProto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() || req.protocol || "https";
    const rawHost = (req.headers["x-forwarded-host"] as string)?.split(",")[0]?.trim() || req.get("host") || "";
    if (rawHost) {
        const requestOrigin = `${rawProto}://${rawHost}`.toLowerCase();
        if (requestOrigin === devOrigin) {
            return true;
        }
    }

    return false;
}

export async function checkDevTargetHealth(
    devBaseUrl: string,
    timeoutMs = 1500
): Promise<{ reachable: boolean; status?: number; latencyMs: number; error?: string }> {
    const started = Date.now();
    try {
        const cleanBase = normalizeUrlBase(devBaseUrl);
        const response = await fetch(`${cleanBase}/health`, {
            method: "GET",
            signal: AbortSignal.timeout(timeoutMs)
        });
        return {
            reachable: response.ok,
            status: response.status,
            latencyMs: Date.now() - started,
            ...(response.ok ? {} : { error: `Health endpoint returned HTTP ${response.status}` })
        };
    } catch (error) {
        return {
            reachable: false,
            latencyMs: Date.now() - started,
            error: error instanceof Error ? error.message : "Unable to reach dev tunnel"
        };
    }
}

async function resolveTenantIdByPhone(normalizedTo: string): Promise<string | null> {
    if (!normalizedTo) return null;
    const tenantsSnap = await db.collection("tenants").get();
    for (const doc of tenantsSnap.docs) {
        const data = doc.data();
        if (data.isDeleted) continue;
        const numbers = getPhoneNumbers(data.phoneNumbers);
        if (numbers.includes(normalizedTo)) {
            return doc.id;
        }
    }
    const activeDoc = tenantsSnap.docs.find((d: QueryDocumentSnapshot) => !d.data().isDeleted);
    return activeDoc ? activeDoc.id : null;
}

export type DevRouteContext = {
    mode: "voice-redirect" | "http-proxy";
    from?: string;
    to?: string;
    tenantId?: string | null;
    extraRedirectParams?: Record<string, string>;
};

function matchesDevOverride(
    config: DevRoutingConfig,
    from: string,
    to: string,
    tenantId: string | null
): string | null {
    const normalizedFrom = normalizePhoneNumber(from) ?? from.trim();
    const normalizedTo = normalizePhoneNumber(to) ?? to.trim();

    if (normalizedFrom && config.overrideNumbers.includes(normalizedFrom)) {
        return `caller:${normalizedFrom}`;
    }
    if (normalizedTo && config.overrideNumbers.includes(normalizedTo)) {
        return `line:${normalizedTo}`;
    }
    if (tenantId && config.overrideTenantIds.includes(tenantId)) {
        return `tenant:${tenantId}`;
    }
    return null;
}

/**
 * Checks whether an incoming Twilio webhook should be routed to the configured dev tunnel.
 * Returns true if the response was already sent via redirect/proxy; returns false if the
 * current server should handle the request normally (either no override matched, already on dev,
 * or the dev tunnel is unreachable so prod safely handles it).
 */
export async function maybeRouteWebhookToDev(req: Request, res: Response, ctx: DevRouteContext): Promise<boolean> {
    let config: DevRoutingConfig;
    try {
        config = await getDevRoutingConfig();
    } catch (error) {
        console.warn("Unable to load dev routing config, continuing in current environment", error);
        return false;
    }

    if (!config.enabled) {
        return false;
    }
    if (config.overrideNumbers.length === 0 && config.overrideTenantIds.length === 0) {
        return false;
    }
    if (isAlreadyOnDevTarget(req, config.devBaseUrl)) {
        return false;
    }

    const from = (ctx.from ?? "").trim();
    const to = (ctx.to ?? "").trim();
    let tenantId = ctx.tenantId ?? null;

    if (!tenantId && config.overrideTenantIds.length > 0 && to) {
        const normalizedTo = normalizePhoneNumber(to) ?? to;
        tenantId = await resolveTenantIdByPhone(normalizedTo);
    }

    const matchReason = matchesDevOverride(config, from, to, tenantId);
    if (!matchReason) {
        return false;
    }

    if (ctx.mode === "voice-redirect") {
        const health = await checkDevTargetHealth(config.devBaseUrl, 1500);
        if (!health.reachable) {
            console.warn(
                `[dev-routing] Matched ${matchReason}, but ${config.devBaseUrl} is unreachable (${health.error ?? health.status}). Handling voice webhook in prod.`
            );
            return false;
        }

        const redirectUrl = new URL(req.originalUrl, `${config.devBaseUrl}/`);
        redirectUrl.searchParams.set("__devProxied", "1");
        if (ctx.extraRedirectParams) {
            for (const [key, value] of Object.entries(ctx.extraRedirectParams)) {
                if (value) {
                    redirectUrl.searchParams.set(key, value);
                }
            }
        }

        const twiml = new twilio.twiml.VoiceResponse();
        twiml.redirect({ method: "POST" }, redirectUrl.toString());
        console.info(`[dev-routing] Redirecting voice webhook (${matchReason}) -> ${redirectUrl.toString()}`);
        res.type("text/xml").send(twiml.toString());
        return true;
    }

    // HTTP proxy mode (used for SMS and status callbacks)
    try {
        const targetUrl = new URL(req.originalUrl, `${config.devBaseUrl}/`);
        targetUrl.searchParams.set("__devProxied", "1");

        const formParams = new URLSearchParams();
        if (req.body && typeof req.body === "object") {
            for (const [key, value] of Object.entries(req.body as Record<string, unknown>)) {
                if (value !== undefined && value !== null) {
                    formParams.append(key, typeof value === "string" ? value : String(value));
                }
            }
        }

        const timestamp = String(Date.now());
        const authToken = getTwilioWebhookAuthToken();
        const proxySignature = computeProxySignature(authToken, timestamp, req.path, req.body);

        const upstream = await fetch(targetUrl.toString(), {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                "X-PartyLine-Dev-Proxy": "1",
                "X-PartyLine-Proxy-Timestamp": timestamp,
                "X-PartyLine-Proxy-Signature": proxySignature
            },
            body: formParams.toString(),
            signal: AbortSignal.timeout(8000)
        });

        // Cloudflare Tunnel offline/error statuses -> fail open back to prod
        if (upstream.status === 502 || upstream.status === 503 || upstream.status === 504 || upstream.status >= 520) {
            console.warn(
                `[dev-routing] Matched ${matchReason}, but ${config.devBaseUrl} returned HTTP ${upstream.status}. Falling back to prod.`
            );
            return false;
        }

        const responseBody = await upstream.text();
        const contentType = upstream.headers.get("content-type") || "text/xml";
        console.info(
            `[dev-routing] Proxied ${req.path} (${matchReason}) -> ${targetUrl.toString()} (${upstream.status})`
        );
        res.status(upstream.status).type(contentType).send(responseBody);
        return true;
    } catch (error) {
        console.warn(
            `[dev-routing] Matched ${matchReason}, but proxy to ${config.devBaseUrl} failed. Falling back to prod.`,
            error
        );
        return false;
    }
}
