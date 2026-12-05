import { onAuthStateChanged, type User } from "firebase/auth";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import Navbar from "../components/Navbar";
import Footer from "../components/Footer";
import { auth, getFirebaseAppCheckToken } from "../firebase";
import { getApiBaseUrl } from "../utils/apiUrl";
import { IconCheckCircle, IconClock, IconFileText, IconSearch, IconShield, IconTrash } from "../components/Icons";

export function meta() {
    return [
        { title: "System Audit Logs | PartyLine" },
        {
            name: "description",
            content: "Administrator audit trail for Twilio telephony, account security, and organization events."
        }
    ];
}

type AuditSeverity = "info" | "warning" | "error";

type AuditLogEntry = {
    id: string;
    category: string;
    action: string;
    summary: string;
    severity: AuditSeverity;
    actorUid: string | null;
    actorEmail: string | null;
    actorName: string | null;
    tenantId: string | null;
    tenantName: string | null;
    targetId: string | null;
    source: string;
    metadata: Record<string, unknown>;
    createdAt: string;
    expiresAt: string;
};

type AuditStats = {
    totalStored: number;
    maxEvents: number;
    retentionDays: number;
    byCategory: Record<string, number>;
    bySeverity: Record<AuditSeverity, number>;
    oldestAt: string | null;
    tenants: Array<{ id: string; name: string }>;
};

const CATEGORY_BADGE_CLASS: Record<string, string> = {
    twilio: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
    account: "border-indigo-500/30 bg-indigo-500/10 text-indigo-300",
    organization: "border-blue-500/30 bg-blue-500/10 text-blue-300",
    member: "border-purple-500/30 bg-purple-500/10 text-purple-300",
    event: "border-cyan-500/30 bg-cyan-500/10 text-cyan-300",
    phone: "border-teal-500/30 bg-teal-500/10 text-teal-300",
    invite: "border-sky-500/30 bg-sky-500/10 text-sky-300",
    contact: "border-amber-500/30 bg-amber-500/10 text-amber-300",
    admin: "border-rose-500/30 bg-rose-500/10 text-rose-300"
};

const SEVERITY_BADGE_CLASS: Record<AuditSeverity, string> = {
    info: "border-slate-700 bg-slate-800 text-slate-300",
    warning: "border-amber-500/30 bg-amber-500/10 text-amber-300",
    error: "border-red-500/30 bg-red-500/10 text-red-300"
};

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

function formatRelativeTime(iso: string): string {
    const ms = Date.now() - Date.parse(iso);
    if (Number.isNaN(ms) || ms < 0) return "just now";
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const days = Math.floor(hr / 24);
    return `${days}d ago`;
}

export default function AdminAuditPage() {
    const [user, setUser] = useState<User | null>(null);
    const [isAdmin, setIsAdmin] = useState(false);
    const [isCheckingAuth, setIsCheckingAuth] = useState(true);

    const [logs, setLogs] = useState<AuditLogEntry[]>([]);
    const [stats, setStats] = useState<AuditStats | null>(null);
    const [totalMatched, setTotalMatched] = useState(0);
    const [expandedId, setExpandedId] = useState<string | null>(null);

    // Filters
    const [search, setSearch] = useState("");
    const [category, setCategory] = useState("all");
    const [severity, setSeverity] = useState("all");
    const [tenantId, setTenantId] = useState("all");
    const [source, setSource] = useState("all");
    const [sinceHours, setSinceHours] = useState("0");

    const [isBusy, setIsBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);

    useEffect(
        () =>
            onAuthStateChanged(auth, async (nextUser) => {
                setUser(nextUser);
                if (nextUser) {
                    const token = await nextUser.getIdTokenResult();
                    setIsAdmin(token.claims.admin === true);
                } else {
                    setIsAdmin(false);
                }
                setIsCheckingAuth(false);
            }),
        []
    );

    const loadAuditLogs = useCallback(async () => {
        if (!user || !isAdmin) return;
        setIsBusy(true);
        setError(null);
        try {
            const params = new URLSearchParams({ limit: "1000" });
            const res = await adminRequest(user, `/admin/audit-logs?${params.toString()}`);
            const body = (await res.json()) as {
                logs?: AuditLogEntry[];
                stats?: AuditStats;
                totalMatched?: number;
                error?: string;
            };
            if (!res.ok) throw new Error(body.error ?? "Unable to load audit logs.");
            setLogs(body.logs ?? []);
            setStats(body.stats ?? null);
            setTotalMatched(body.totalMatched ?? body.logs?.length ?? 0);
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : "Unable to load audit logs.");
        } finally {
            setIsBusy(false);
        }
    }, [user, isAdmin]);

    useEffect(() => {
        if (user && isAdmin) {
            void loadAuditLogs();
        }
    }, [user, isAdmin, loadAuditLogs]);

    async function handleSyncTwilio() {
        if (!user) return;
        setIsBusy(true);
        setError(null);
        setNotice(null);
        try {
            const res = await adminRequest(user, "/admin/audit-logs/backfill-twilio", { method: "POST" });
            const body = (await res.json()) as { imported?: number; error?: string };
            if (!res.ok) throw new Error(body.error ?? "Failed to sync Twilio events.");
            setNotice(`Synced ${body.imported ?? 0} recent Twilio event(s) into the audit log.`);
            await loadAuditLogs();
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : "Failed to sync Twilio events.");
            setIsBusy(false);
        }
    }

    async function handlePruneNow() {
        if (!user) return;
        setIsBusy(true);
        setError(null);
        setNotice(null);
        try {
            const res = await adminRequest(user, "/admin/audit-logs/prune", { method: "POST" });
            const body = (await res.json()) as {
                deletedByAge?: number;
                deletedByCap?: number;
                remaining?: number;
                error?: string;
            };
            if (!res.ok) throw new Error(body.error ?? "Failed to prune audit logs.");
            setNotice(
                `Retention check complete: removed ${body.deletedByAge ?? 0} expired (>30d) and ${body.deletedByCap ?? 0} overflow (>1,000) event(s).`
            );
            await loadAuditLogs();
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : "Failed to prune audit logs.");
            setIsBusy(false);
        }
    }

    const filteredLogs = useMemo(() => {
        const q = search.trim().toLowerCase();
        const hoursNum = Number(sinceHours);
        const cutoff = Number.isFinite(hoursNum) && hoursNum > 0 ? Date.now() - hoursNum * 3600 * 1000 : 0;

        return logs.filter((entry) => {
            if (category !== "all" && entry.category !== category) return false;
            if (severity !== "all" && entry.severity !== severity) return false;
            if (tenantId !== "all" && entry.tenantId !== tenantId) return false;
            if (source !== "all" && entry.source !== source) return false;
            if (cutoff && Date.parse(entry.createdAt) < cutoff) return false;

            if (q) {
                const haystack = [
                    entry.action,
                    entry.summary,
                    entry.actorName ?? "",
                    entry.actorEmail ?? "",
                    entry.actorUid ?? "",
                    entry.tenantName ?? "",
                    entry.tenantId ?? "",
                    entry.targetId ?? "",
                    JSON.stringify(entry.metadata)
                ]
                    .join(" ")
                    .toLowerCase();
                if (!haystack.includes(q)) return false;
            }
            return true;
        });
    }, [logs, search, category, severity, tenantId, source, sinceHours]);

    function handleExport(format: "json" | "csv") {
        if (filteredLogs.length === 0) return;
        let content: string;
        let mime: string;
        if (format === "json") {
            content = JSON.stringify(filteredLogs, null, 2);
            mime = "application/json";
        } else {
            const esc = (v: unknown) => `"${String(v ?? "").replaceAll('"', '""')}"`;
            const header = [
                "createdAt",
                "severity",
                "category",
                "action",
                "summary",
                "actorName",
                "actorEmail",
                "actorUid",
                "tenantName",
                "tenantId",
                "targetId",
                "source",
                "metadata"
            ].join(",");
            const rows = filteredLogs.map((l) =>
                [
                    esc(l.createdAt),
                    esc(l.severity),
                    esc(l.category),
                    esc(l.action),
                    esc(l.summary),
                    esc(l.actorName),
                    esc(l.actorEmail),
                    esc(l.actorUid),
                    esc(l.tenantName),
                    esc(l.tenantId),
                    esc(l.targetId),
                    esc(l.source),
                    esc(JSON.stringify(l.metadata))
                ].join(",")
            );
            content = [header, ...rows].join("\n");
            mime = "text/csv;charset=utf-8";
        }

        const blob = new Blob([content], { type: mime });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `partyline-audit-logs-${new Date().toISOString().slice(0, 10)}.${format}`;
        link.click();
        URL.revokeObjectURL(url);
    }

    const hasActiveFilters =
        Boolean(search.trim()) ||
        category !== "all" ||
        severity !== "all" ||
        tenantId !== "all" ||
        source !== "all" ||
        sinceHours !== "0";

    if (isCheckingAuth) {
        return (
            <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
                <Navbar />
                <main className="flex-1 flex items-center justify-center">
                    <div className="h-8 w-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin" />
                </main>
                <Footer />
            </div>
        );
    }

    if (!user) {
        return (
            <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
                <Navbar />
                <main className="mx-auto max-w-3xl p-8 flex-1 flex flex-col items-center justify-center text-center">
                    <h1 className="text-3xl font-bold">System Audit Logs</h1>
                    <p className="mt-2 text-slate-400">Please sign in with an administrator account to continue.</p>
                    <Link
                        to="/login"
                        className="mt-4 rounded-xl bg-blue-600 px-5 py-2 text-sm font-semibold text-white hover:bg-blue-500 transition cursor-pointer"
                    >
                        Sign in
                    </Link>
                </main>
                <Footer />
            </div>
        );
    }

    if (!isAdmin) {
        return (
            <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col justify-between">
                <Navbar />
                <main className="mx-auto max-w-3xl p-8 flex-1 flex flex-col items-center justify-center text-center">
                    <div className="grid h-12 w-12 place-items-center rounded-2xl bg-red-500/10 text-red-400 border border-red-500/20 mb-3">
                        <IconShield className="h-6 w-6" />
                    </div>
                    <h1 className="text-2xl font-bold">Access Restricted</h1>
                    <p className="mt-2 text-sm text-slate-400">
                        Global administrator access is required to view system-wide audit logs.
                    </p>
                    <Link
                        to="/events"
                        className="mt-4 rounded-xl border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 transition cursor-pointer"
                    >
                        Back to Events
                    </Link>
                </main>
                <Footer />
            </div>
        );
    }

    const totalStored = stats?.totalStored ?? logs.length;
    const maxEvents = stats?.maxEvents ?? 1000;
    const capacityPct = Math.min(100, Math.round((totalStored / maxEvents) * 100));

    return (
        <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col justify-between">
            <Navbar />

            {/* Header */}
            <div className="border-b border-slate-800 bg-slate-900/40">
                <div className="mx-auto max-w-7xl px-4 py-7 sm:px-6 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
                    <div>
                        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-blue-400">
                            <IconShield className="h-4 w-4" />
                            <span>System Administration</span>
                        </div>
                        <h1 className="mt-1 text-2xl sm:text-3xl font-bold tracking-tight text-white">
                            System Audit Logs
                        </h1>
                        <p className="mt-1 text-sm text-slate-400">
                            Centralized trail of Twilio telephony, account security, and organization activity. Retained
                            for {stats?.retentionDays ?? 30} days or up to {maxEvents.toLocaleString()} events.
                        </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                        <Link
                            to="/admin/debug"
                            className="rounded-xl border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 transition"
                        >
                            System Debug
                        </Link>
                        <button
                            type="button"
                            onClick={handleSyncTwilio}
                            disabled={isBusy}
                            className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50 transition cursor-pointer"
                        >
                            Sync Twilio Events
                        </button>
                        <button
                            type="button"
                            onClick={handlePruneNow}
                            disabled={isBusy}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs font-semibold text-amber-300 hover:bg-amber-500/20 disabled:opacity-50 transition cursor-pointer"
                        >
                            <IconTrash className="h-3.5 w-3.5" />
                            Run Retention Cleanup
                        </button>
                        <button
                            type="button"
                            onClick={() => void loadAuditLogs()}
                            disabled={isBusy}
                            className="rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 transition cursor-pointer shadow"
                        >
                            {isBusy ? "Loading..." : "Refresh"}
                        </button>
                    </div>
                </div>
            </div>

            <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-7 sm:px-6 space-y-6">
                {/* Summary KPI Row */}
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4 shadow-lg">
                        <div className="flex items-center justify-between text-xs text-slate-400">
                            <span>Stored Events</span>
                            <span className="font-mono text-slate-300">{capacityPct}% full</span>
                        </div>
                        <p className="mt-1 text-2xl font-bold text-white">
                            {totalStored.toLocaleString()}{" "}
                            <span className="text-xs font-normal text-slate-400">/ {maxEvents.toLocaleString()}</span>
                        </p>
                        <div className="mt-2 h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                            <div
                                className={`h-full rounded-full transition-all ${
                                    capacityPct > 85 ? "bg-amber-500" : "bg-blue-500"
                                }`}
                                style={{ width: `${capacityPct}%` }}
                            />
                        </div>
                    </div>

                    <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4 shadow-lg">
                        <div className="flex items-center gap-1.5 text-xs text-slate-400">
                            <IconClock className="h-3.5 w-3.5 text-blue-400" />
                            <span>Retention Policy</span>
                        </div>
                        <p className="mt-1 text-lg font-bold text-white">30 Days / 1,000 Events</p>
                        <p className="mt-1 text-[11px] text-slate-400 truncate">
                            {stats?.oldestAt
                                ? `Oldest stored: ${formatRelativeTime(stats.oldestAt)}`
                                : "No events recorded yet"}
                        </p>
                    </div>

                    <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4 shadow-lg">
                        <p className="text-xs text-slate-400">Twilio Events Captured</p>
                        <p className="mt-1 text-2xl font-bold text-emerald-400">
                            {(stats?.byCategory?.twilio ?? 0).toLocaleString()}
                        </p>
                        <p className="mt-1 text-[11px] text-slate-400">Calls, SMS proxy, voicemails &amp; WebRTC</p>
                    </div>

                    <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4 shadow-lg">
                        <p className="text-xs text-slate-400">Warnings &amp; Errors</p>
                        <div className="mt-1 flex items-baseline gap-3">
                            <span className="text-2xl font-bold text-amber-300">{stats?.bySeverity?.warning ?? 0}</span>
                            <span className="text-xs text-slate-500">warnings</span>
                            <span className="text-2xl font-bold text-red-400">{stats?.bySeverity?.error ?? 0}</span>
                            <span className="text-xs text-slate-500">errors</span>
                        </div>
                        <p className="mt-1 text-[11px] text-slate-400">
                            Showing {filteredLogs.length} of {totalMatched} matched
                        </p>
                    </div>
                </div>

                {/* Quick Category Chips */}
                {stats && (
                    <div className="flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            onClick={() => setCategory("all")}
                            className={`rounded-full border px-3 py-1 text-xs font-semibold transition cursor-pointer ${
                                category === "all"
                                    ? "border-blue-500 bg-blue-600 text-white"
                                    : "border-slate-800 bg-slate-900 text-slate-300 hover:border-slate-700"
                            }`}
                        >
                            All ({stats.totalStored})
                        </button>
                        {Object.entries(stats.byCategory).map(([cat, count]) => (
                            <button
                                key={cat}
                                type="button"
                                onClick={() => setCategory((prev) => (prev === cat ? "all" : cat))}
                                className={`rounded-full border px-3 py-1 text-xs font-semibold capitalize transition cursor-pointer ${
                                    category === cat
                                        ? "border-blue-400 bg-blue-600/30 text-white ring-1 ring-blue-400"
                                        : "border-slate-800 bg-slate-900 text-slate-300 hover:border-slate-700"
                                }`}
                            >
                                {cat} ({count})
                            </button>
                        ))}
                    </div>
                )}

                {/* Filter & Export Toolbar */}
                <div className="rounded-2xl border border-slate-800 bg-slate-900 p-4 shadow-xl space-y-3">
                    <div className="grid gap-3 md:grid-cols-12">
                        <div className="relative md:col-span-4">
                            <IconSearch className="absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                            <input
                                type="text"
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                placeholder="Search action, summary, email, phone, UID..."
                                className="w-full rounded-xl border border-slate-700 bg-slate-950 pl-9 pr-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                            />
                        </div>

                        <select
                            value={severity}
                            onChange={(e) => setSeverity(e.target.value)}
                            className="md:col-span-2 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                        >
                            <option value="all">All Severities</option>
                            <option value="info">Info</option>
                            <option value="warning">Warning</option>
                            <option value="error">Error</option>
                        </select>

                        <select
                            value={tenantId}
                            onChange={(e) => setTenantId(e.target.value)}
                            className="md:col-span-2 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                        >
                            <option value="all">All Organizations</option>
                            {(stats?.tenants ?? []).map((t) => (
                                <option key={t.id} value={t.id}>
                                    {t.name}
                                </option>
                            ))}
                        </select>

                        <select
                            value={source}
                            onChange={(e) => setSource(e.target.value)}
                            className="md:col-span-2 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                        >
                            <option value="all">All Sources</option>
                            <option value="twilio-webhook">Twilio Webhook</option>
                            <option value="backend">Backend API</option>
                            <option value="web-client">Web Client</option>
                            <option value="admin-api">Admin API</option>
                        </select>

                        <select
                            value={sinceHours}
                            onChange={(e) => setSinceHours(e.target.value)}
                            className="md:col-span-2 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                        >
                            <option value="0">Last 30 Days</option>
                            <option value="24">Last 24 Hours</option>
                            <option value="168">Last 7 Days</option>
                        </select>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-800/80 text-xs">
                        <div className="flex items-center gap-3 text-slate-400">
                            <span>
                                Displaying <strong className="text-white">{filteredLogs.length}</strong> event(s)
                            </span>
                            {hasActiveFilters && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        setSearch("");
                                        setCategory("all");
                                        setSeverity("all");
                                        setTenantId("all");
                                        setSource("all");
                                        setSinceHours("0");
                                    }}
                                    className="text-blue-400 hover:underline cursor-pointer"
                                >
                                    Clear all filters
                                </button>
                            )}
                        </div>

                        <div className="flex items-center gap-2">
                            <button
                                type="button"
                                disabled={filteredLogs.length === 0}
                                onClick={() => handleExport("csv")}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                            >
                                <IconFileText className="h-3.5 w-3.5" />
                                Export CSV
                            </button>
                            <button
                                type="button"
                                disabled={filteredLogs.length === 0}
                                onClick={() => handleExport("json")}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                            >
                                <IconFileText className="h-3.5 w-3.5" />
                                Export JSON
                            </button>
                        </div>
                    </div>
                </div>

                {notice && (
                    <div className="flex items-center gap-2 rounded-xl border border-green-500/30 bg-green-500/10 p-3 text-xs text-green-300">
                        <IconCheckCircle className="h-4 w-4 shrink-0" />
                        <span>{notice}</span>
                    </div>
                )}

                {error && (
                    <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
                        {error}
                    </div>
                )}

                {/* Audit Logs Table */}
                <div className="rounded-2xl border border-slate-800 bg-slate-900 overflow-hidden shadow-xl">
                    {filteredLogs.length === 0 ? (
                        <div className="p-12 text-center text-xs text-slate-400">
                            {isBusy ? "Loading system audit events..." : "No audit events match the selected filters."}
                        </div>
                    ) : (
                        <div className="overflow-x-auto">
                            <table className="w-full text-left border-collapse">
                                <thead>
                                    <tr className="border-b border-slate-800 bg-slate-950/70 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                                        <th className="py-3 px-4">Time</th>
                                        <th className="py-3 px-3">Category</th>
                                        <th className="py-3 px-3">Event</th>
                                        <th className="py-3 px-3">Actor</th>
                                        <th className="py-3 px-3">Organization</th>
                                        <th className="py-3 px-4 text-right">Details</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-800/70 text-xs">
                                    {filteredLogs.map((entry) => {
                                        const isExpanded = expandedId === entry.id;
                                        const catStyle =
                                            CATEGORY_BADGE_CLASS[entry.category] ??
                                            "border-slate-700 bg-slate-800 text-slate-300";
                                        const sevStyle = SEVERITY_BADGE_CLASS[entry.severity];

                                        return (
                                            <Fragment key={entry.id}>
                                                <tr
                                                    onClick={() =>
                                                        setExpandedId((prev) => (prev === entry.id ? null : entry.id))
                                                    }
                                                    className={`cursor-pointer transition ${
                                                        isExpanded ? "bg-slate-800/60" : "hover:bg-slate-800/40"
                                                    }`}
                                                >
                                                    <td className="py-3 px-4 whitespace-nowrap align-top">
                                                        <div className="font-medium text-slate-200">
                                                            {new Date(entry.createdAt).toLocaleString()}
                                                        </div>
                                                        <div className="text-[10px] text-slate-500">
                                                            {formatRelativeTime(entry.createdAt)}
                                                        </div>
                                                    </td>
                                                    <td className="py-3 px-3 whitespace-nowrap align-top">
                                                        <div className="flex flex-col items-start gap-1">
                                                            <span
                                                                className={`rounded border px-2 py-0.5 text-[10px] font-bold uppercase ${catStyle}`}
                                                            >
                                                                {entry.category}
                                                            </span>
                                                            {entry.severity !== "info" && (
                                                                <span
                                                                    className={`rounded border px-1.5 py-0.2 text-[9px] font-bold uppercase ${sevStyle}`}
                                                                >
                                                                    {entry.severity}
                                                                </span>
                                                            )}
                                                        </div>
                                                    </td>
                                                    <td className="py-3 px-3 align-top max-w-md">
                                                        <p className="font-medium text-white leading-snug">
                                                            {entry.summary}
                                                        </p>
                                                        <p className="mt-0.5 font-mono text-[10px] text-slate-400">
                                                            {entry.action}
                                                        </p>
                                                    </td>
                                                    <td className="py-3 px-3 align-top">
                                                        {entry.actorName || entry.actorEmail || entry.actorUid ? (
                                                            <div>
                                                                <p className="font-medium text-slate-200 truncate max-w-45">
                                                                    {entry.actorName ||
                                                                        entry.actorEmail ||
                                                                        entry.actorUid}
                                                                </p>
                                                                {entry.actorEmail && entry.actorName && (
                                                                    <p className="text-[10px] text-slate-400 truncate max-w-45">
                                                                        {entry.actorEmail}
                                                                    </p>
                                                                )}
                                                            </div>
                                                        ) : (
                                                            <span className="text-slate-500">{entry.source}</span>
                                                        )}
                                                    </td>
                                                    <td className="py-3 px-3 align-top">
                                                        {entry.tenantName || entry.tenantId ? (
                                                            <span className="text-slate-200">
                                                                {entry.tenantName || entry.tenantId}
                                                            </span>
                                                        ) : (
                                                            <span className="text-slate-600">—</span>
                                                        )}
                                                    </td>
                                                    <td className="py-3 px-4 text-right whitespace-nowrap align-top">
                                                        <span className="text-[11px] font-semibold text-blue-400">
                                                            {isExpanded ? "Hide" : "Inspect"}
                                                        </span>
                                                    </td>
                                                </tr>

                                                {isExpanded && (
                                                    <tr className="bg-slate-950/80">
                                                        <td colSpan={6} className="p-4">
                                                            <div className="rounded-xl border border-slate-800 bg-slate-900/90 p-4 space-y-3 text-xs">
                                                                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 text-[11px]">
                                                                    <div>
                                                                        <span className="text-slate-500 block">
                                                                            Log ID
                                                                        </span>
                                                                        <span className="font-mono text-slate-200">
                                                                            {entry.id}
                                                                        </span>
                                                                    </div>
                                                                    <div>
                                                                        <span className="text-slate-500 block">
                                                                            Actor UID
                                                                        </span>
                                                                        <span className="font-mono text-slate-200 break-all">
                                                                            {entry.actorUid || "—"}
                                                                        </span>
                                                                    </div>
                                                                    <div>
                                                                        <span className="text-slate-500 block">
                                                                            Target ID / SID
                                                                        </span>
                                                                        <span className="font-mono text-slate-200 break-all">
                                                                            {entry.targetId || "—"}
                                                                        </span>
                                                                    </div>
                                                                    <div>
                                                                        <span className="text-slate-500 block">
                                                                            Source / Expires
                                                                        </span>
                                                                        <span className="font-mono text-slate-200">
                                                                            {entry.source} ·{" "}
                                                                            {new Date(
                                                                                entry.expiresAt
                                                                            ).toLocaleDateString()}
                                                                        </span>
                                                                    </div>
                                                                </div>

                                                                <div>
                                                                    <span className="text-[11px] text-slate-500 block mb-1">
                                                                        Event Metadata
                                                                    </span>
                                                                    <pre className="rounded-lg border border-slate-800 bg-slate-950 p-3 text-[11px] font-mono text-slate-300 overflow-x-auto">
                                                                        {JSON.stringify(entry.metadata ?? {}, null, 2)}
                                                                    </pre>
                                                                </div>
                                                            </div>
                                                        </td>
                                                    </tr>
                                                )}
                                            </Fragment>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>
            </main>
            <Footer />
        </div>
    );
}
