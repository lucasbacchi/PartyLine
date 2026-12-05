import type { User } from "firebase/auth";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { getFirebaseAppCheckToken } from "../firebase";
import { useAdminUser } from "../layouts/AdminLayout";
import { getApiBaseUrl } from "../utils/apiUrl";
import { formatPhoneDisplay, normalizePhoneNumber } from "../utils/phone";
import { IconBuilding, IconCheck, IconCog, IconPhone, IconPlus, IconShield } from "../components/Icons";

export function meta() {
    return [
        { title: "Admin Diagnostics & Twilio Status | PartyLine" },
        {
            name: "description",
            content: "System health check, service diagnostics, and Twilio testing."
        }
    ];
}

type ServiceGroup = Record<string, "ok" | "error">;
type StatusResponse = { status: string; services: { firebase: ServiceGroup; twilio: ServiceGroup } };

type DevRoutingConfig = {
    enabled: boolean;
    devBaseUrl: string;
    overrideNumbers: string[];
    overrideTenantIds: string[];
    updatedAt: string | null;
    updatedBy: string | null;
};

type TenantSummary = {
    id: string;
    name: string;
    phoneNumbers: string[];
};

type TunnelHealthState = {
    reachable: boolean;
    status?: number;
    latencyMs?: number;
    error?: string;
} | null;

async function adminRequest(user: User, path: string, init?: RequestInit): Promise<Response> {
    const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
    return fetch(`${getApiBaseUrl()}${path}`, {
        ...init,
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${idToken}`,
            "X-Firebase-AppCheck": appCheckToken,
            ...init?.headers
        }
    });
}

export default function AdminDebugPage() {
    const user = useAdminUser();
    const [status, setStatus] = useState<StatusResponse | null>(null);
    const [form, setForm] = useState({ to: "", from: "+19789972789", body: "", message: "" });
    const [result, setResult] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [isBusy, setIsBusy] = useState(false);

    // Dev Webhook Routing state
    const [devRouting, setDevRouting] = useState<DevRoutingConfig>({
        enabled: false,
        devBaseUrl: "https://partyline-dev.lucasbacchi.com",
        overrideNumbers: [],
        overrideTenantIds: [],
        updatedAt: null,
        updatedBy: null
    });
    const [tenants, setTenants] = useState<TenantSummary[]>([]);
    const [newOverrideNumber, setNewOverrideNumber] = useState("");
    const [tenantSearch, setTenantSearch] = useState("");
    const [isLoadingRouting, setIsLoadingRouting] = useState(false);
    const [isSavingRouting, setIsSavingRouting] = useState(false);
    const [isCheckingTunnel, setIsCheckingTunnel] = useState(false);
    const [tunnelHealth, setTunnelHealth] = useState<TunnelHealthState>(null);
    const [routingMessage, setRoutingMessage] = useState<string | null>(null);
    const [routingError, setRoutingError] = useState<string | null>(null);

    const loadDevRouting = useCallback(async () => {
        if (!user) return;
        setIsLoadingRouting(true);
        setRoutingError(null);
        try {
            const response = await adminRequest(user, "/admin/dev-routing");
            const body = (await response.json()) as {
                config?: DevRoutingConfig;
                tenants?: TenantSummary[];
                error?: string;
            };
            if (!response.ok || !body.config) {
                throw new Error(body.error ?? "Unable to load dev routing configuration.");
            }
            setDevRouting(body.config);
            setTenants(body.tenants ?? []);
        } catch (caught) {
            setRoutingError(caught instanceof Error ? caught.message : "Unable to load dev routing configuration.");
        } finally {
            setIsLoadingRouting(false);
        }
    }, [user]);

    useEffect(() => {
        void loadDevRouting();
    }, [loadDevRouting]);

    async function saveDevRouting(nextConfig: DevRoutingConfig = devRouting) {
        if (!user) return;
        setIsSavingRouting(true);
        setRoutingError(null);
        setRoutingMessage(null);
        try {
            const response = await adminRequest(user, "/admin/dev-routing", {
                method: "PUT",
                body: JSON.stringify({
                    enabled: nextConfig.enabled,
                    devBaseUrl: nextConfig.devBaseUrl,
                    overrideNumbers: nextConfig.overrideNumbers,
                    overrideTenantIds: nextConfig.overrideTenantIds
                })
            });
            const body = (await response.json()) as { config?: DevRoutingConfig; error?: string };
            if (!response.ok || !body.config) {
                throw new Error(body.error ?? "Unable to save dev routing configuration.");
            }
            setDevRouting(body.config);
            setRoutingMessage(
                `Saved dev routing (${body.config.enabled ? "active" : "paused"} — ${body.config.overrideNumbers.length} numbers, ${body.config.overrideTenantIds.length} organizations).`
            );
        } catch (caught) {
            setRoutingError(caught instanceof Error ? caught.message : "Unable to save dev routing configuration.");
        } finally {
            setIsSavingRouting(false);
        }
    }

    async function checkTunnelHealth() {
        if (!user) return;
        setIsCheckingTunnel(true);
        setRoutingError(null);
        try {
            const response = await adminRequest(user, "/admin/dev-routing/health-check", {
                method: "POST",
                body: JSON.stringify({ devBaseUrl: devRouting.devBaseUrl })
            });
            const body = (await response.json()) as TunnelHealthState & { error?: string };
            setTunnelHealth({
                reachable: Boolean(body?.reachable),
                status: body?.status,
                latencyMs: body?.latencyMs,
                error: body?.error
            });
        } catch (caught) {
            setTunnelHealth({
                reachable: false,
                error: caught instanceof Error ? caught.message : "Health check failed."
            });
        } finally {
            setIsCheckingTunnel(false);
        }
    }

    function handleAddOverrideNumber() {
        setRoutingError(null);
        const normalized = normalizePhoneNumber(newOverrideNumber);
        if (!normalized) {
            setRoutingError("Enter a valid phone number (e.g. (978) 555-0142 or +19785550142).");
            return;
        }
        if (devRouting.overrideNumbers.includes(normalized)) {
            setNewOverrideNumber("");
            return;
        }
        setDevRouting((prev) => ({
            ...prev,
            overrideNumbers: [...prev.overrideNumbers, normalized]
        }));
        setNewOverrideNumber("");
    }

    function handleRemoveOverrideNumber(number: string) {
        setDevRouting((prev) => ({
            ...prev,
            overrideNumbers: prev.overrideNumbers.filter((item) => item !== number)
        }));
    }

    function handleToggleTenant(tenantId: string) {
        setDevRouting((prev) => {
            const exists = prev.overrideTenantIds.includes(tenantId);
            return {
                ...prev,
                overrideTenantIds: exists
                    ? prev.overrideTenantIds.filter((id) => id !== tenantId)
                    : [...prev.overrideTenantIds, tenantId]
            };
        });
    }

    const filteredTenants = tenants.filter((tenant) => {
        const query = tenantSearch.trim().toLowerCase();
        if (!query) return true;
        return (
            tenant.name.toLowerCase().includes(query) ||
            tenant.id.toLowerCase().includes(query) ||
            tenant.phoneNumbers.some((num) => num.toLowerCase().includes(query))
        );
    });

    async function loadStatus() {
        if (!user) return;
        setIsBusy(true);
        setError(null);
        try {
            const response = await adminRequest(user, "/admin/status");
            const body = (await response.json()) as StatusResponse & { error?: string };
            if (!response.ok && response.status !== 503) throw new Error(body.error ?? "Unable to load system status.");
            setStatus(body);
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : "Unable to load system status.");
        } finally {
            setIsBusy(false);
        }
    }

    async function sendTest(path: "/admin/twilio/sms" | "/admin/twilio/call") {
        if (!user) return;
        setIsBusy(true);
        setError(null);
        setResult(null);
        const payload = path.endsWith("sms")
            ? { to: form.to, from: form.from, body: form.body }
            : { to: form.to, from: form.from, message: form.message };
        try {
            const response = await adminRequest(user, path, { method: "POST", body: JSON.stringify(payload) });
            const body = (await response.json()) as { sid?: string; status?: string; error?: string };
            if (!response.ok) throw new Error(body.error ?? "Twilio request failed.");
            setResult(`${path.endsWith("sms") ? "SMS" : "Call"} accepted (${body.sid}, ${body.status}).`);
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : "Twilio request failed.");
        } finally {
            setIsBusy(false);
        }
    }

    async function loadLatestEvent(type: "sms" | "call") {
        if (!user) return;
        setIsBusy(true);
        setError(null);
        try {
            const response = await adminRequest(user, `/admin/twilio/events/latest?type=${type}`);
            const body = (await response.json()) as {
                event?: { from?: string; to?: string; body?: string; status?: string; receivedAt?: string };
                error?: string;
            };
            if (!response.ok) throw new Error(body.error ?? "Unable to load the latest received event.");
            setResult(
                body.event
                    ? `${type === "sms" ? "SMS" : "Call"} received from ${body.event.from ?? "unknown"}${
                          type === "sms"
                              ? `: ${body.event.body ?? "(empty message)"}`
                              : ` (${body.event.status ?? "received"})`
                      }.`
                    : `No received ${type === "sms" ? "SMS messages" : "calls"} have been recorded yet.`
            );
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : "Unable to load the latest received event.");
        } finally {
            setIsBusy(false);
        }
    }

    const inputClasses =
        "mt-1 w-full rounded-xl border border-slate-700 bg-slate-950 p-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none";

    return (
        <>
            {/* Header */}
            <div className="border-b border-slate-800 bg-slate-900/40">
                <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-blue-400">
                            <IconShield className="h-4 w-4" />
                            <span>System Diagnostics</span>
                        </div>
                        <h1 className="mt-1 text-2xl sm:text-3xl font-bold tracking-tight text-white">System Debug</h1>
                        <p className="mt-1 text-sm text-slate-400">
                            Live Firebase services status and direct Twilio telephony test suite.
                        </p>
                    </div>
                    <Link
                        to="/admin/audit"
                        className="self-start sm:self-auto rounded-xl border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 transition"
                    >
                        View Audit Logs
                    </Link>
                </div>
            </div>

            <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8 sm:px-6 space-y-8">
                {/* Status section */}
                <section className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
                    <div className="flex items-center justify-between">
                        <h2 className="text-lg font-semibold text-white">Service Health Status</h2>
                        <button
                            type="button"
                            onClick={loadStatus}
                            disabled={isBusy}
                            className="rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-60 transition cursor-pointer shadow"
                        >
                            {isBusy ? "Checking..." : "Refresh Status"}
                        </button>
                    </div>

                    {status && (
                        <div className="mt-5 rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
                            <div className="flex items-center gap-2">
                                <span className="text-xs text-slate-400">Overall System:</span>
                                <span
                                    className={`rounded px-2 py-0.5 text-xs font-semibold uppercase ${
                                        status.status === "ok"
                                            ? "bg-green-500/15 text-green-300 border border-green-500/30"
                                            : "bg-red-500/15 text-red-300 border border-red-500/30"
                                    }`}
                                >
                                    {status.status}
                                </span>
                            </div>

                            <div className="grid gap-3 sm:grid-cols-2 pt-2 border-t border-slate-800">
                                {Object.entries(status.services).map(([group, services]) => (
                                    <div key={group} className="rounded-lg bg-slate-900 p-3 border border-slate-800/80">
                                        <p className="text-xs font-bold uppercase text-slate-300 mb-2">{group}</p>
                                        <div className="space-y-1">
                                            {Object.entries(services).map(([name, value]) => (
                                                <div key={name} className="flex justify-between text-xs">
                                                    <span className="text-slate-400">{name}</span>
                                                    <span
                                                        className={
                                                            value === "ok"
                                                                ? "font-semibold text-green-400"
                                                                : "font-semibold text-red-400"
                                                        }
                                                    >
                                                        {value}
                                                    </span>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                </section>

                {/* Dev Webhook Routing Overrides */}
                <section className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl space-y-5">
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
                        <div>
                            <div className="flex items-center gap-2 text-white font-semibold">
                                <IconCog className="h-5 w-5 text-amber-400" />
                                <h2>Dev Webhook Routing (Prod → Dev Overrides)</h2>
                            </div>
                            <p className="mt-1 text-xs text-slate-400">
                                Point Twilio webhooks permanently to production, and selectively route specific phone
                                numbers or organizations to your dev tunnel. Falls back to production automatically if
                                the dev tunnel is offline.
                            </p>
                        </div>

                        <button
                            type="button"
                            role="switch"
                            aria-checked={devRouting.enabled}
                            onClick={() => setDevRouting((prev) => ({ ...prev, enabled: !prev.enabled }))}
                            disabled={isLoadingRouting || isSavingRouting}
                            className={`inline-flex items-center gap-2.5 self-start rounded-full border px-3.5 py-1.5 text-xs font-semibold transition cursor-pointer ${
                                devRouting.enabled
                                    ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                                    : "border-slate-700 bg-slate-800 text-slate-300"
                            }`}
                        >
                            <span
                                className={`h-2.5 w-2.5 rounded-full ${
                                    devRouting.enabled ? "bg-amber-400 animate-pulse" : "bg-slate-500"
                                }`}
                            />
                            {devRouting.enabled ? "Overrides Active" : "Overrides Paused"}
                        </button>
                    </div>

                    {/* Dev Tunnel URL + Health Check */}
                    <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
                        <div className="flex flex-col sm:flex-row sm:items-end gap-3">
                            <label className="flex-1 block text-xs font-medium text-slate-300">
                                Dev Tunnel Base URL
                                <input
                                    className={inputClasses}
                                    placeholder="https://partyline-dev.lucasbacchi.com"
                                    value={devRouting.devBaseUrl}
                                    onChange={(event) =>
                                        setDevRouting((prev) => ({ ...prev, devBaseUrl: event.target.value }))
                                    }
                                />
                            </label>
                            <button
                                type="button"
                                onClick={checkTunnelHealth}
                                disabled={isCheckingTunnel || isLoadingRouting}
                                className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-2.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50 transition cursor-pointer"
                            >
                                {isCheckingTunnel ? "Pinging..." : "Test Dev Tunnel"}
                            </button>
                        </div>

                        {tunnelHealth && (
                            <div
                                className={`rounded-lg border px-3 py-2 text-xs ${
                                    tunnelHealth.reachable
                                        ? "border-green-500/30 bg-green-500/10 text-green-300"
                                        : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                                }`}
                            >
                                {tunnelHealth.reachable
                                    ? `Dev tunnel reachable (HTTP ${tunnelHealth.status ?? 200} in ${tunnelHealth.latencyMs ?? 0}ms).`
                                    : `Dev tunnel offline (${tunnelHealth.error ?? `HTTP ${tunnelHealth.status}`}). Matched traffic will safely stay in production.`}
                            </div>
                        )}
                    </div>

                    <div className="grid gap-6 md:grid-cols-2">
                        {/* Phone Number Overrides */}
                        <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
                            <div>
                                <h3 className="text-sm font-semibold text-white">Phone Number Overrides</h3>
                                <p className="mt-0.5 text-xs text-slate-400">
                                    Matches either the caller (<code className="text-slate-300">From</code>) or dialed
                                    PartyLine number (<code className="text-slate-300">To</code>).
                                </p>
                            </div>

                            <div className="flex gap-2">
                                <input
                                    className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                    placeholder="(978) 555-0142 or +1..."
                                    value={newOverrideNumber}
                                    onChange={(event) => setNewOverrideNumber(event.target.value)}
                                    onKeyDown={(event) => {
                                        if (event.key === "Enter") {
                                            event.preventDefault();
                                            handleAddOverrideNumber();
                                        }
                                    }}
                                />
                                <button
                                    type="button"
                                    onClick={handleAddOverrideNumber}
                                    className="inline-flex items-center gap-1 rounded-xl bg-slate-800 border border-slate-700 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 transition cursor-pointer"
                                >
                                    <IconPlus className="h-3.5 w-3.5" />
                                    Add
                                </button>
                            </div>

                            {devRouting.overrideNumbers.length === 0 ? (
                                <p className="text-xs text-slate-500 italic">No phone number overrides configured.</p>
                            ) : (
                                <div className="flex flex-wrap gap-2">
                                    {devRouting.overrideNumbers.map((num) => (
                                        <span
                                            key={num}
                                            className="inline-flex items-center gap-2 rounded-lg border border-blue-500/30 bg-blue-500/10 px-2.5 py-1 text-xs text-blue-200"
                                        >
                                            <span>{formatPhoneDisplay(num)}</span>
                                            <span className="text-[10px] text-blue-400/80">{num}</span>
                                            <button
                                                type="button"
                                                onClick={() => handleRemoveOverrideNumber(num)}
                                                className="text-blue-300 hover:text-white font-bold cursor-pointer"
                                                aria-label={`Remove ${num}`}
                                            >
                                                ×
                                            </button>
                                        </span>
                                    ))}
                                </div>
                            )}
                        </div>

                        {/* Organization / Tenant Overrides */}
                        <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
                            <div className="flex items-center justify-between gap-2">
                                <div>
                                    <h3 className="text-sm font-semibold text-white flex items-center gap-1.5">
                                        <IconBuilding className="h-4 w-4 text-slate-400" />
                                        Organization Overrides
                                    </h3>
                                    <p className="mt-0.5 text-xs text-slate-400">
                                        Route all inbound/outbound webhooks for selected orgs to dev.
                                    </p>
                                </div>
                                {devRouting.overrideTenantIds.length > 0 && (
                                    <button
                                        type="button"
                                        onClick={() => setDevRouting((prev) => ({ ...prev, overrideTenantIds: [] }))}
                                        className="text-[11px] font-medium text-slate-400 hover:text-slate-200 cursor-pointer"
                                    >
                                        Clear ({devRouting.overrideTenantIds.length})
                                    </button>
                                )}
                            </div>

                            <input
                                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                placeholder="Filter organizations by name, ID, or number..."
                                value={tenantSearch}
                                onChange={(event) => setTenantSearch(event.target.value)}
                            />

                            <div className="max-h-48 overflow-y-auto space-y-1.5 pr-1">
                                {isLoadingRouting ? (
                                    <p className="text-xs text-slate-500">Loading organizations...</p>
                                ) : filteredTenants.length === 0 ? (
                                    <p className="text-xs text-slate-500 italic">No matching organizations found.</p>
                                ) : (
                                    filteredTenants.map((tenant) => {
                                        const selected = devRouting.overrideTenantIds.includes(tenant.id);
                                        return (
                                            <button
                                                key={tenant.id}
                                                type="button"
                                                onClick={() => handleToggleTenant(tenant.id)}
                                                className={`w-full flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left text-xs transition cursor-pointer ${
                                                    selected
                                                        ? "border-amber-500/40 bg-amber-500/10 text-amber-100"
                                                        : "border-slate-800 bg-slate-900/70 text-slate-300 hover:border-slate-700"
                                                }`}
                                            >
                                                <div className="min-w-0">
                                                    <div className="font-semibold truncate">{tenant.name}</div>
                                                    <div className="text-[11px] text-slate-400 truncate">
                                                        {tenant.phoneNumbers.length > 0
                                                            ? tenant.phoneNumbers.map(formatPhoneDisplay).join(", ")
                                                            : "No phone numbers"}
                                                        {" · "}
                                                        <span className="font-mono">{tenant.id}</span>
                                                    </div>
                                                </div>
                                                <span
                                                    className={`grid h-5 w-5 shrink-0 place-items-center rounded border ${
                                                        selected
                                                            ? "border-amber-400 bg-amber-500 text-slate-950"
                                                            : "border-slate-600 bg-slate-950"
                                                    }`}
                                                >
                                                    {selected && <IconCheck className="h-3.5 w-3.5" />}
                                                </span>
                                            </button>
                                        );
                                    })
                                )}
                            </div>
                        </div>
                    </div>

                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-1">
                        <div className="text-[11px] text-slate-500">
                            {devRouting.updatedAt
                                ? `Last updated ${new Date(devRouting.updatedAt).toLocaleString()}${
                                      devRouting.updatedBy ? ` by ${devRouting.updatedBy}` : ""
                                  }`
                                : "Not saved yet (currently disabled by default)."}
                        </div>
                        <div className="flex items-center gap-2.5">
                            <button
                                type="button"
                                onClick={() => void loadDevRouting()}
                                disabled={isLoadingRouting || isSavingRouting}
                                className="rounded-xl border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50 transition cursor-pointer"
                            >
                                Reload
                            </button>
                            <button
                                type="button"
                                onClick={() => void saveDevRouting()}
                                disabled={isLoadingRouting || isSavingRouting}
                                className="rounded-xl bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50 transition cursor-pointer shadow"
                            >
                                {isSavingRouting ? "Saving..." : "Save Dev Routing"}
                            </button>
                        </div>
                    </div>

                    {routingMessage && (
                        <div className="rounded-xl border border-green-500/30 bg-green-500/10 p-3 text-xs text-green-300">
                            {routingMessage}
                        </div>
                    )}
                    {routingError && (
                        <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
                            {routingError}
                        </div>
                    )}
                </section>

                {/* Twilio Telephony Test Section */}
                <section className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl space-y-4">
                    <div className="flex items-center gap-2 text-white font-semibold">
                        <IconPhone className="h-5 w-5 text-blue-400" />
                        <h2>Twilio Telephony Diagnostics</h2>
                    </div>

                    <div className="grid gap-4 sm:grid-cols-2 pt-2">
                        <label className="block text-xs font-medium text-slate-300">
                            Destination Phone (To)
                            <input
                                className={inputClasses}
                                placeholder="+15551234567"
                                value={form.to}
                                onChange={(event) => setForm({ ...form, to: event.target.value })}
                            />
                        </label>
                        <label className="block text-xs font-medium text-slate-300">
                            Twilio Number (From)
                            <input
                                className={inputClasses}
                                placeholder="+15557654321"
                                value={form.from}
                                onChange={(event) => setForm({ ...form, from: event.target.value })}
                            />
                        </label>
                        <label className="block text-xs font-medium text-slate-300">
                            SMS Message Body
                            <textarea
                                className={inputClasses}
                                rows={2}
                                value={form.body}
                                onChange={(event) => setForm({ ...form, body: event.target.value })}
                            />
                        </label>
                        <label className="block text-xs font-medium text-slate-300">
                            Voice Call Message (Text-to-Speech)
                            <textarea
                                className={inputClasses}
                                rows={2}
                                value={form.message}
                                onChange={(event) => setForm({ ...form, message: event.target.value })}
                            />
                        </label>
                    </div>

                    <div className="pt-2 flex flex-wrap gap-2.5">
                        <button
                            type="button"
                            onClick={() => sendTest("/admin/twilio/sms")}
                            disabled={isBusy}
                            className="rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 transition cursor-pointer shadow"
                        >
                            Send SMS Test
                        </button>
                        <button
                            type="button"
                            onClick={() => sendTest("/admin/twilio/call")}
                            disabled={isBusy}
                            className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50 transition cursor-pointer shadow"
                        >
                            Place Voice Call Test
                        </button>
                        <button
                            type="button"
                            onClick={() => loadLatestEvent("sms")}
                            disabled={isBusy}
                            className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50 transition cursor-pointer"
                        >
                            Inspect Latest Inbound SMS
                        </button>
                        <button
                            type="button"
                            onClick={() => loadLatestEvent("call")}
                            disabled={isBusy}
                            className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50 transition cursor-pointer"
                        >
                            Inspect Latest Inbound Call
                        </button>
                    </div>

                    {result && (
                        <div className="mt-4 rounded-xl border border-green-500/30 bg-green-500/10 p-3 text-xs text-green-300">
                            {result}
                        </div>
                    )}
                    {error && (
                        <div className="mt-4 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
                            {error}
                        </div>
                    )}
                </section>
            </main>
        </>
    );
}
