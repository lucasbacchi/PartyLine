import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { collection, doc, onSnapshot } from "firebase/firestore";
import { db } from "../firebase";
import { useApp, ROLE_RANK, type TenantRole, type OrgMember } from "../context/AppContext";
import { isEventCurrentlyActive, type Event, type RecurrenceType } from "./EventsPage";
import { phonesMatch } from "../utils/contacts";
import { formatPhoneLocalDisplay } from "../utils/phone";
import {
    IconBuilding,
    IconPlus,
    IconTrash,
    IconShield,
    IconCopy,
    IconCheck,
    IconCheckCircle,
    IconEdit,
    IconUser,
    IconMessageSquare
} from "../components/Icons";

export function meta() {
    return [
        { title: "Team & User Management | PartyLine" },
        { name: "description", content: "Manage, add, and remove organization members and permissions." }
    ];
}

const ROLE_DESCRIPTIONS: Record<TenantRole, string> = {
    owner: "Full billing, settings, phone numbers, and member control",
    admin: "Can manage team, view/edit schedules, and change settings",
    member: "Receives calls according to schedule, answers texts",
    viewer: "Read-only access to schedules and event calendar"
};

const ROLE_BADGE_STYLE: Record<TenantRole, string> = {
    owner: "border-purple-500/30 bg-purple-500/10 text-purple-300",
    admin: "border-blue-500/30 bg-blue-500/10 text-blue-300",
    member: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
    viewer: "border-slate-600 bg-slate-800 text-slate-400"
};

type MemberLiveStatusKey = "on_duty" | "online" | "idle" | "dnd" | "offline";

type MemberPresenceData = {
    doNotDisturb: boolean;
    enableWebCalls: boolean;
    webStatus: "active" | "idle" | "offline";
    webLastActiveAt: Date | null;
};

type ResolvedMemberStatus = {
    key: MemberLiveStatusKey;
    label: string;
    detail: string;
    dotClass: string;
    badgeClass: string;
};

const SESSION_FRESHNESS_MS = 150_000;

export default function OrgUsersPage() {
    const {
        user,
        userProfile,
        currentTenant,
        members,
        invites,
        addMember,
        updateMember,
        resendMemberOptIn,
        updateMemberRole,
        toggleMemberActive,
        removeMember,
        createInvite,
        revokeInvite
    } = useApp();

    const [events, setEvents] = useState<Event[]>([]);
    const [presenceByUid, setPresenceByUid] = useState<Record<string, MemberPresenceData>>({});
    const [nowTick, setNowTick] = useState<number>(() => Date.now());

    const [searchQuery, setSearchQuery] = useState("");
    const [roleFilter, setRoleFilter] = useState<string>("all");
    const [statusFilter, setStatusFilter] = useState<string>("all");

    // Modal states
    const [isAddModalOpen, setIsAddModalOpen] = useState(false);
    const [isInviteModalOpen, setIsInviteModalOpen] = useState(false);
    const [memberToDelete, setMemberToDelete] = useState<OrgMember | null>(null);
    const [memberToEdit, setMemberToEdit] = useState<OrgMember | null>(null);

    // Form inputs for editing a member
    const [editDisplayName, setEditDisplayName] = useState("");
    const [editPhone, setEditPhone] = useState("");
    const [editRole, setEditRole] = useState<TenantRole>("member");
    const [editActive, setEditActive] = useState(true);
    const [editNotes, setEditNotes] = useState("");
    const [editError, setEditError] = useState("");
    const [isSavingEdit, setIsSavingEdit] = useState(false);
    const [isResendingOptIn, setIsResendingOptIn] = useState(false);

    // Form inputs for direct member add
    const [newDisplayName, setNewDisplayName] = useState("");
    const [newEmail, setNewEmail] = useState("");
    const [newPhone, setNewPhone] = useState("");
    const [newRole, setNewRole] = useState<TenantRole>("member");
    const [newNotes, setNewNotes] = useState("");
    const [sendOptInOnAdd, setSendOptInOnAdd] = useState(true);
    const [addError, setAddError] = useState("");
    const [isAddingMember, setIsAddingMember] = useState(false);

    // Form inputs for invite creation
    const [inviteRole, setInviteRole] = useState<TenantRole>("member");
    const [createdCode, setCreatedCode] = useState<string | null>(null);
    const [copiedCode, setCopiedCode] = useState<string | null>(null);
    const [toastMessage, setToastMessage] = useState<string | null>(null);

    const actorRole: TenantRole = currentTenant?.userRole ?? "viewer";
    const isOwner = actorRole === "owner";
    const canManageTeam = actorRole === "owner" || actorRole === "admin";

    // Refresh timestamp ticker so active event windows and session timeouts update live
    useEffect(() => {
        const timer = window.setInterval(() => setNowTick(Date.now()), 30_000);
        return () => window.clearInterval(timer);
    }, []);

    // Listen to current organization's events to detect who is actively on duty
    useEffect(() => {
        if (!currentTenant?.id) {
            setEvents([]);
            return;
        }
        const eventsRef = collection(db, "tenants", currentTenant.id, "events");
        const unsubscribe = onSnapshot(
            eventsRef,
            (snapshot) => {
                const loaded: Event[] = snapshot.docs
                    .filter((d) => !d.data().isDeleted)
                    .map((d) => {
                        const data = d.data();
                        const startDate = data.start?.toDate ? data.start.toDate() : new Date(data.start);
                        const endDate = data.end?.toDate ? data.end.toDate() : new Date(data.end);
                        const recEnd = data.recurrenceEndDate?.toDate
                            ? data.recurrenceEndDate.toDate()
                            : data.recurrenceEndDate
                              ? new Date(data.recurrenceEndDate)
                              : null;
                        return {
                            id: d.id,
                            title: data.title || "Rental Event",
                            renterName: data.renterName || "",
                            renterPhone: data.renterPhone || "",
                            start: startDate,
                            end: endDate,
                            primaryUid: data.primaryUid || undefined,
                            primaryName: data.primaryName || "",
                            primaryPhone: data.primaryPhone || "",
                            backupUid: data.backupUid || undefined,
                            backupName: data.backupName || "",
                            backupPhone: data.backupPhone || "",
                            recurrence: (data.recurrence as RecurrenceType) || "none",
                            daysOfWeek: Array.isArray(data.daysOfWeek) ? data.daysOfWeek : [],
                            recurrenceEndDate: recEnd
                        };
                    });
                setEvents(loaded);
            },
            (err) => console.warn("Failed to listen to events on team members page:", err)
        );
        return () => unsubscribe();
    }, [currentTenant?.id]);

    const memberUidKey = useMemo(
        () =>
            members
                .map((m) => m.uid)
                .sort()
                .join(","),
        [members]
    );

    // Listen to each team member's user profile doc for live presence, web call readiness, and DND
    useEffect(() => {
        if (!memberUidKey) {
            setPresenceByUid({});
            return;
        }
        const uids = memberUidKey.split(",").filter(Boolean);
        const unsubscribers = uids.map((uid) =>
            onSnapshot(
                doc(db, "users", uid),
                (snap) => {
                    if (!snap.exists()) return;
                    const data = snap.data();
                    const lastActive = data.webLastActiveAt?.toDate
                        ? data.webLastActiveAt.toDate()
                        : data.webLastActiveAt
                          ? new Date(data.webLastActiveAt as string | number)
                          : null;
                    setPresenceByUid((prev) => ({
                        ...prev,
                        [uid]: {
                            doNotDisturb: data.doNotDisturb === true,
                            enableWebCalls: data.enableWebCalls !== false,
                            webStatus:
                                data.webStatus === "active" || data.webStatus === "idle" || data.webStatus === "offline"
                                    ? data.webStatus
                                    : "offline",
                            webLastActiveAt: lastActive && !Number.isNaN(lastActive.getTime()) ? lastActive : null
                        }
                    }));
                },
                (err) => console.warn(`Presence listener warning for ${uid}:`, err)
            )
        );
        return () => {
            unsubscribers.forEach((unsub) => unsub());
        };
    }, [memberUidKey]);

    const activeEvents = useMemo(() => {
        const now = new Date(nowTick);
        return events.filter((e) => isEventCurrentlyActive(e, now));
    }, [events, nowTick]);

    const orgAllowsWebCalls = currentTenant?.settings?.enableWebCalls !== false;

    const statusByUid = useMemo<Record<string, ResolvedMemberStatus>>(() => {
        const out: Record<string, ResolvedMemberStatus> = {};

        for (const m of members) {
            const presence: MemberPresenceData =
                presenceByUid[m.uid] ??
                (user && m.uid === user.uid
                    ? {
                          doNotDisturb: userProfile.doNotDisturb,
                          enableWebCalls: userProfile.enableWebCalls,
                          webStatus: userProfile.webStatus,
                          webLastActiveAt: new Date(nowTick)
                      }
                    : {
                          doNotDisturb: false,
                          enableWebCalls: true,
                          webStatus: "offline",
                          webLastActiveAt: null
                      });

            const matchedEvent = activeEvents.find((e) => {
                const isUidAssigned = e.primaryUid === m.uid || e.backupUid === m.uid;
                const isPhoneAssigned =
                    Boolean(m.phoneNumber) &&
                    (phonesMatch(m.phoneNumber, e.primaryPhone) || phonesMatch(m.phoneNumber, e.backupPhone));
                return isUidAssigned || isPhoneAssigned;
            });

            const isDnd = presence.doNotDisturb === true;
            const hasFreshSession =
                presence.webStatus !== "offline" &&
                presence.webLastActiveAt !== null &&
                nowTick - presence.webLastActiveAt.getTime() < SESSION_FRESHNESS_MS;
            const canReceiveWebCalls = presence.enableWebCalls && orgAllowsWebCalls;

            if (isDnd) {
                out[m.uid] = {
                    key: "dnd",
                    label: "Do Not Disturb",
                    detail: matchedEvent ? `Scheduled: ${matchedEvent.title} (DND on)` : "Calls & notifications muted",
                    dotClass: "bg-red-500",
                    badgeClass: "border-red-500/30 bg-red-500/15 text-red-300"
                };
            } else if (matchedEvent && m.active) {
                const isPrimary =
                    matchedEvent.primaryUid === m.uid ||
                    (Boolean(m.phoneNumber) && phonesMatch(m.phoneNumber, matchedEvent.primaryPhone));
                out[m.uid] = {
                    key: "on_duty",
                    label: "On Duty (Event)",
                    detail: `${isPrimary ? "Primary" : "Backup"} · ${matchedEvent.title}`,
                    dotClass: "bg-blue-500",
                    badgeClass: "border-blue-500/30 bg-blue-500/15 text-blue-300"
                };
            } else if (m.active && hasFreshSession && canReceiveWebCalls) {
                if (presence.webStatus === "active") {
                    out[m.uid] = {
                        key: "online",
                        label: "Online",
                        detail: "Web calls enabled",
                        dotClass: "bg-emerald-500",
                        badgeClass: "border-emerald-500/30 bg-emerald-500/15 text-emerald-300"
                    };
                } else {
                    out[m.uid] = {
                        key: "idle",
                        label: "Idle",
                        detail: "Open session · Idle",
                        dotClass: "bg-yellow-400",
                        badgeClass: "border-yellow-500/30 bg-yellow-500/15 text-yellow-300"
                    };
                }
            } else {
                const detail = !m.active
                    ? "Shift routing paused"
                    : !canReceiveWebCalls
                      ? hasFreshSession
                          ? "Web calls disabled"
                          : "No active session"
                      : "No active session";
                out[m.uid] = {
                    key: "offline",
                    label: "Offline",
                    detail,
                    dotClass: "bg-slate-400",
                    badgeClass: "border-slate-700 bg-slate-800 text-slate-400"
                };
            }
        }

        return out;
    }, [members, presenceByUid, activeEvents, nowTick, orgAllowsWebCalls, user, userProfile]);

    const showToast = (msg: string) => {
        setToastMessage(msg);
        setTimeout(() => setToastMessage(null), 3000);
    };

    const filteredMembers = useMemo(() => {
        return members.filter((m) => {
            const matchesSearch =
                m.displayName.toLowerCase().includes(searchQuery.toLowerCase()) ||
                m.email.toLowerCase().includes(searchQuery.toLowerCase()) ||
                (m.phoneNumber && m.phoneNumber.includes(searchQuery));
            const matchesRole = roleFilter === "all" || m.role === roleFilter;
            const liveKey = statusByUid[m.uid]?.key ?? "offline";
            const matchesStatus =
                statusFilter === "all" || (statusFilter === "paused" && !m.active) || statusFilter === liveKey;
            return matchesSearch && matchesRole && matchesStatus;
        });
    }, [members, searchQuery, roleFilter, statusFilter, statusByUid]);

    const openEditModal = (m: OrgMember) => {
        setMemberToEdit(m);
        setEditDisplayName(m.displayName);
        setEditPhone(m.phoneNumber ? formatPhoneLocalDisplay(m.phoneNumber) : "");
        setEditRole(m.role);
        setEditActive(m.active);
        setEditNotes(m.notes || "");
        setEditError("");
    };

    const handleSaveEdit = async (e: React.SubmitEvent<HTMLFormElement>) => {
        e.preventDefault();
        if (!memberToEdit) return;
        setEditError("");
        if (!editDisplayName.trim()) {
            setEditError("Full name cannot be empty.");
            return;
        }

        setIsSavingEdit(true);
        try {
            await updateMember(memberToEdit.uid, {
                displayName: editDisplayName.trim(),
                phoneNumber: editPhone.trim(),
                role: editRole,
                active: editActive,
                notes: editNotes.trim()
            });
            setMemberToEdit(null);
            showToast("Member information updated successfully.");
        } catch (err) {
            setEditError(err instanceof Error ? err.message : "Failed to update member.");
        } finally {
            setIsSavingEdit(false);
        }
    };

    const handleResendOptIn = async (uid: string) => {
        setEditError("");
        setIsResendingOptIn(true);
        try {
            await resendMemberOptIn(uid);
            showToast("Opt-in & account setup SMS sent.");
        } catch (err) {
            setEditError(err instanceof Error ? err.message : "Unable to send opt-in SMS.");
        } finally {
            setIsResendingOptIn(false);
        }
    };

    const handleAddMember = async (e: React.SubmitEvent<HTMLFormElement>) => {
        e.preventDefault();
        setAddError("");
        if (!newDisplayName.trim() || !newEmail.trim()) {
            setAddError("Please provide both name and email.");
            return;
        }

        setIsAddingMember(true);
        try {
            const result = await addMember({
                displayName: newDisplayName.trim(),
                email: newEmail.trim(),
                phoneNumber: newPhone.trim() || undefined,
                role: newRole,
                notes: newNotes.trim(),
                sendOptInInvite: sendOptInOnAdd
            });
            setIsAddModalOpen(false);
            setNewDisplayName("");
            setNewEmail("");
            setNewPhone("");
            setNewRole("member");
            setNewNotes("");
            setSendOptInOnAdd(true);
            if (result?.optInSmsSent) {
                showToast("Member added and welcome opt-in SMS sent.");
            } else if (result?.optInSmsError) {
                showToast(`Member added (SMS not sent: ${result.optInSmsError})`);
            } else {
                showToast("Member successfully added to organization.");
            }
        } catch (err) {
            setAddError(err instanceof Error ? err.message : "Failed to add member.");
        } finally {
            setIsAddingMember(false);
        }
    };

    const handleCreateInvite = async () => {
        const code = await createInvite(inviteRole);
        setCreatedCode(code);
        showToast(`New invite code created: ${code}`);
    };

    const handleCopy = (text: string, id: string) => {
        navigator.clipboard.writeText(text);
        setCopiedCode(id);
        setTimeout(() => setCopiedCode(null), 2000);
        showToast("Copied to clipboard!");
    };

    const confirmDelete = async () => {
        if (!memberToDelete) return;
        await removeMember(memberToDelete.uid);
        setMemberToDelete(null);
        showToast("Member removed from organization.");
    };

    const onDutyCount = members.filter((m) => statusByUid[m.uid]?.key === "on_duty").length;
    const onlineCount = members.filter((m) => statusByUid[m.uid]?.key === "online").length;
    const idleCount = members.filter((m) => statusByUid[m.uid]?.key === "idle").length;
    const adminCount = members.filter((m) => m.role === "admin" || m.role === "owner").length;

    return (
        <>
            {!currentTenant ? (
                <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-16 sm:px-6">
                    <div className="rounded-2xl border border-dashed border-slate-800 p-12 text-center">
                        <IconBuilding className="mx-auto h-12 w-12 text-slate-600 mb-3" />
                        <h3 className="text-lg font-semibold text-white">No active organization</h3>
                        <p className="mt-1 text-xs text-slate-400 max-w-sm mx-auto">
                            Select or register an organization first to manage team members and permissions.
                        </p>
                        <Link
                            to="/account"
                            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition"
                        >
                            Create or Join an Organization
                        </Link>
                    </div>
                </main>
            ) : (
                <>
                    {/* Page Header */}
                    <div className="border-b border-slate-800 bg-slate-900/40">
                        <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6">
                            <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
                                <div>
                                    <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-blue-400">
                                        <IconShield className="h-4 w-4" />
                                        <span>Administration</span>
                                    </div>
                                    <h1 className="mt-1 text-2xl sm:text-3xl font-bold tracking-tight text-white">
                                        Team Members & Access
                                    </h1>
                                    <p className="mt-1 text-sm text-slate-400">
                                        Manage the operators and hosts who answer calls for{" "}
                                        <span className="font-semibold text-slate-200">{currentTenant.name}</span>.
                                    </p>
                                </div>

                                {/* Top Action Buttons */}
                                {canManageTeam ? (
                                    <div className="flex flex-wrap items-center gap-3">
                                        <button
                                            type="button"
                                            onClick={() => setIsInviteModalOpen(true)}
                                            className="flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-800/80 px-4 py-2.5 text-xs sm:text-sm font-semibold text-slate-200 hover:bg-slate-700 hover:text-white transition shadow-sm"
                                        >
                                            <IconCopy className="h-4 w-4 text-blue-400" />
                                            Share Invite Link
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setIsAddModalOpen(true)}
                                            className="flex items-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-xs sm:text-sm font-semibold text-white shadow-lg shadow-blue-500/20 hover:bg-blue-500 transition"
                                        >
                                            <IconPlus className="h-4 w-4" />
                                            Add Team Member
                                        </button>
                                    </div>
                                ) : (
                                    <span className="inline-flex items-center rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-400">
                                        Read-Only Directory ({actorRole})
                                    </span>
                                )}
                            </div>

                            {/* Stats bar */}
                            <div className="mt-6 grid grid-cols-2 gap-4 sm:grid-cols-4">
                                <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3 sm:p-4">
                                    <p className="text-xs text-slate-400">Total Members</p>
                                    <p className="mt-1 text-xl sm:text-2xl font-bold text-white">{members.length}</p>
                                </div>
                                <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3 sm:p-4">
                                    <p className="text-xs text-slate-400">Active on Duty</p>
                                    <p className="mt-1 text-xl sm:text-2xl font-bold text-blue-400">{onDutyCount}</p>
                                    <p className="mt-0.5 text-[11px] text-slate-400">
                                        {onlineCount} online · {idleCount} idle
                                    </p>
                                </div>
                                <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3 sm:p-4">
                                    <p className="text-xs text-slate-400">Admins & Owners</p>
                                    <p className="mt-1 text-xl sm:text-2xl font-bold text-blue-400">{adminCount}</p>
                                </div>
                                <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3 sm:p-4">
                                    <p className="text-xs text-slate-400">Active Invites</p>
                                    <p className="mt-1 text-xl sm:text-2xl font-bold text-purple-400">
                                        {invites.length}
                                    </p>
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* Main Content Area */}
                    <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-8 sm:px-6">
                        {/* Search & Filters */}
                        <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                            <div className="relative flex-1 max-w-md">
                                <input
                                    type="text"
                                    value={searchQuery}
                                    onChange={(e) => setSearchQuery(e.target.value)}
                                    placeholder="Search members by name, email, or phone..."
                                    className="w-full rounded-xl border border-slate-800 bg-slate-900 px-4 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                                />
                                {searchQuery && (
                                    <button
                                        type="button"
                                        onClick={() => setSearchQuery("")}
                                        className="absolute right-3 top-2.5 text-xs text-slate-400 hover:text-white"
                                    >
                                        Clear
                                    </button>
                                )}
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                                <select
                                    value={roleFilter}
                                    onChange={(e) => setRoleFilter(e.target.value)}
                                    className="rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-300 focus:border-blue-500 focus:outline-none"
                                >
                                    <option value="all">All Roles</option>
                                    <option value="owner">Owners</option>
                                    <option value="admin">Admins</option>
                                    <option value="member">Members</option>
                                    <option value="viewer">Viewers</option>
                                </select>

                                <select
                                    value={statusFilter}
                                    onChange={(e) => setStatusFilter(e.target.value)}
                                    className="rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-300 focus:border-blue-500 focus:outline-none"
                                >
                                    <option value="all">All Statuses</option>
                                    <option value="on_duty">On Duty (Event)</option>
                                    <option value="online">Online</option>
                                    <option value="idle">Idle</option>
                                    <option value="dnd">Do Not Disturb</option>
                                    <option value="offline">Offline</option>
                                    <option value="paused">Routing Paused</option>
                                </select>
                            </div>
                        </div>

                        {/* Status Color Legend */}
                        <div className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl border border-slate-800/80 bg-slate-900/50 px-4 py-2.5 text-xs text-slate-300">
                            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                                Status Key:
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                                <span className="h-2.5 w-2.5 rounded-full bg-blue-500" />
                                On duty for event
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                                <span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />
                                Online
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                                <span className="h-2.5 w-2.5 rounded-full bg-yellow-400" />
                                Idle
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                                <span className="h-2.5 w-2.5 rounded-full bg-red-500" />
                                Do not disturb
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                                <span className="h-2.5 w-2.5 rounded-full bg-slate-400" />
                                Offline
                            </span>
                        </div>

                        {/* Members Table */}
                        <div className="overflow-hidden rounded-2xl border border-slate-800 bg-slate-900 shadow-xl">
                            <div className="overflow-x-auto">
                                <table className="w-full text-left text-sm text-slate-300">
                                    <thead className="border-b border-slate-800 bg-slate-950/60 text-xs uppercase tracking-wider text-slate-400">
                                        <tr>
                                            <th className="px-6 py-4 font-semibold">User</th>
                                            <th className="px-6 py-4 font-semibold">Contact Phone</th>
                                            <th className="px-6 py-4 font-semibold">Role</th>
                                            <th className="px-6 py-4 font-semibold">Availability</th>
                                            <th className="px-6 py-4 font-semibold">Joined</th>
                                            <th className="px-6 py-4 text-right font-semibold">Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-800/60">
                                        {filteredMembers.length === 0 ? (
                                            <tr>
                                                <td colSpan={6} className="px-6 py-12 text-center text-slate-500">
                                                    No team members match your filter criteria.
                                                </td>
                                            </tr>
                                        ) : (
                                            filteredMembers.map((m) => {
                                                const initials = m.displayName
                                                    .split(" ")
                                                    .map((n) => n[0])
                                                    .join("")
                                                    .toUpperCase()
                                                    .slice(0, 2);
                                                const memberStatus = statusByUid[m.uid] ?? {
                                                    key: "offline",
                                                    label: "Offline",
                                                    detail: "No active session",
                                                    dotClass: "bg-slate-400",
                                                    badgeClass: "border-slate-700 bg-slate-800 text-slate-400"
                                                };

                                                return (
                                                    <tr key={m.uid} className="hover:bg-slate-800/40 transition">
                                                        <td className="px-6 py-4">
                                                            <div className="flex items-center gap-3">
                                                                <div
                                                                    className="relative"
                                                                    title={`${memberStatus.label} · ${memberStatus.detail}`}
                                                                >
                                                                    <div className="grid h-10 w-10 place-items-center rounded-full bg-slate-800 border border-slate-700 text-xs font-bold text-white">
                                                                        {initials}
                                                                    </div>
                                                                    <span
                                                                        className={`absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-slate-900 ${memberStatus.dotClass}`}
                                                                    />
                                                                </div>
                                                                <div>
                                                                    <div className="flex items-center gap-2">
                                                                        <p className="font-semibold text-white">
                                                                            {m.displayName}
                                                                        </p>
                                                                    </div>
                                                                    <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
                                                                        <p className="text-xs text-slate-400">
                                                                            {m.email || "No email"}
                                                                        </p>
                                                                        {m.email && m.emailVerified !== undefined && (
                                                                            <span
                                                                                className={`rounded px-1.5 py-0.2 text-[10px] font-semibold border ${
                                                                                    m.emailVerified
                                                                                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                                                                                        : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                                                                                }`}
                                                                                title={
                                                                                    m.emailVerified
                                                                                        ? "Email address is verified"
                                                                                        : "Email address is not yet verified"
                                                                                }
                                                                            >
                                                                                {m.emailVerified
                                                                                    ? "Email Verified"
                                                                                    : "Email Unverified"}
                                                                            </span>
                                                                        )}
                                                                        {m.googleLinked && (
                                                                            <span
                                                                                className="rounded border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.2 text-[10px] font-semibold text-indigo-300"
                                                                                title="Account is linked to Google Sign-In"
                                                                            >
                                                                                Google Linked
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                    {m.notes && (
                                                                        <p className="mt-0.5 text-[11px] text-slate-500 line-clamp-1">
                                                                            {m.notes}
                                                                        </p>
                                                                    )}
                                                                </div>
                                                            </div>
                                                        </td>

                                                        <td className="px-6 py-4">
                                                            {m.phoneNumber ? (
                                                                <div className="flex flex-col items-start gap-1">
                                                                    <span className="font-mono text-xs text-slate-200 whitespace-nowrap">
                                                                        {formatPhoneLocalDisplay(m.phoneNumber)}
                                                                    </span>
                                                                    {m.phoneVerified ? (
                                                                        <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.2 text-[10px] font-semibold text-emerald-300">
                                                                            Verified · SMS Enabled
                                                                        </span>
                                                                    ) : m.smsOptInStatus === "opted_out" ? (
                                                                        <span className="rounded border border-red-500/30 bg-red-500/10 px-1.5 py-0.2 text-[10px] font-semibold text-red-300">
                                                                            Opted Out (STOP)
                                                                        </span>
                                                                    ) : m.smsOptInStatus === "pending" ? (
                                                                        <span
                                                                            className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.2 text-[10px] font-semibold text-amber-300"
                                                                            title="Texting restricted until member replies YES/START or verifies phone"
                                                                        >
                                                                            Opt-In Pending · SMS Restricted
                                                                        </span>
                                                                    ) : (
                                                                        <span
                                                                            className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.2 text-[10px] font-semibold text-slate-400"
                                                                            title="Texting restricted until member verifies phone or opts in"
                                                                        >
                                                                            Unverified · SMS Restricted
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            ) : (
                                                                <span className="text-xs text-slate-500">
                                                                    No phone assigned
                                                                </span>
                                                            )}
                                                        </td>

                                                        <td className="px-6 py-4">
                                                            <div className="flex items-center gap-2">
                                                                {canManageTeam &&
                                                                ROLE_RANK[m.role] <= ROLE_RANK[actorRole] ? (
                                                                    <select
                                                                        value={m.role}
                                                                        onChange={(e) =>
                                                                            updateMemberRole(
                                                                                m.uid,
                                                                                e.target.value as TenantRole
                                                                            )
                                                                        }
                                                                        className={`rounded-lg border px-2.5 py-1 text-xs font-semibold capitalize focus:outline-none ${
                                                                            ROLE_BADGE_STYLE[m.role]
                                                                        }`}
                                                                    >
                                                                        {isOwner && (
                                                                            <option
                                                                                value="owner"
                                                                                className="bg-slate-900 text-white"
                                                                            >
                                                                                Owner
                                                                            </option>
                                                                        )}
                                                                        <option
                                                                            value="admin"
                                                                            className="bg-slate-900 text-white"
                                                                        >
                                                                            Admin
                                                                        </option>
                                                                        <option
                                                                            value="member"
                                                                            className="bg-slate-900 text-white"
                                                                        >
                                                                            Member
                                                                        </option>
                                                                        <option
                                                                            value="viewer"
                                                                            className="bg-slate-900 text-white"
                                                                        >
                                                                            Viewer
                                                                        </option>
                                                                    </select>
                                                                ) : (
                                                                    <span
                                                                        className={`rounded-lg border px-2.5 py-1 text-xs font-semibold capitalize ${
                                                                            ROLE_BADGE_STYLE[m.role]
                                                                        }`}
                                                                    >
                                                                        {m.role}
                                                                    </span>
                                                                )}
                                                            </div>
                                                        </td>

                                                        <td className="px-6 py-4">
                                                            <div className="flex flex-col items-start gap-1">
                                                                <span
                                                                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${memberStatus.badgeClass}`}
                                                                >
                                                                    <span
                                                                        className={`h-1.5 w-1.5 rounded-full ${memberStatus.dotClass}`}
                                                                    />
                                                                    {memberStatus.label}
                                                                </span>
                                                                <span className="text-[11px] text-slate-400">
                                                                    {memberStatus.detail}
                                                                </span>
                                                                {canManageTeam &&
                                                                    ROLE_RANK[m.role] <= ROLE_RANK[actorRole] && (
                                                                        <button
                                                                            type="button"
                                                                            onClick={() =>
                                                                                toggleMemberActive(m.uid, !m.active)
                                                                            }
                                                                            className={`mt-0.5 text-[10px] font-medium hover:underline cursor-pointer ${
                                                                                m.active
                                                                                    ? "text-slate-500 hover:text-slate-300"
                                                                                    : "text-amber-400 hover:text-amber-300"
                                                                            }`}
                                                                            title="Enable or pause this member from shift/call routing"
                                                                        >
                                                                            {m.active
                                                                                ? "Shift routing: Enabled (Pause)"
                                                                                : "Shift routing: Paused (Resume)"}
                                                                        </button>
                                                                    )}
                                                            </div>
                                                        </td>

                                                        <td className="px-6 py-4 text-xs text-slate-400">
                                                            {m.joinedAt}
                                                        </td>

                                                        <td className="px-6 py-4 text-right">
                                                            {canManageTeam &&
                                                            ROLE_RANK[m.role] <= ROLE_RANK[actorRole] ? (
                                                                <div className="flex items-center justify-end gap-1.5">
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => openEditModal(m)}
                                                                        className="rounded-lg p-1.5 text-slate-400 hover:bg-blue-500/10 hover:text-blue-400 transition"
                                                                        title="Edit member details"
                                                                    >
                                                                        <IconEdit className="h-4 w-4" />
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => setMemberToDelete(m)}
                                                                        disabled={
                                                                            m.role === "owner" &&
                                                                            members.filter((x) => x.role === "owner")
                                                                                .length <= 1
                                                                        }
                                                                        className="rounded-lg p-1.5 text-slate-400 hover:bg-red-500/10 hover:text-red-400 transition disabled:opacity-30 disabled:pointer-events-none"
                                                                        title="Remove user from organization"
                                                                    >
                                                                        <IconTrash className="h-4 w-4" />
                                                                    </button>
                                                                </div>
                                                            ) : (
                                                                <span className="text-[11px] text-slate-600">—</span>
                                                            )}
                                                        </td>
                                                    </tr>
                                                );
                                            })
                                        )}
                                    </tbody>
                                </table>
                            </div>
                        </div>

                        {/* Organization Invites Section (Admins & Owners only) */}
                        {canManageTeam && (
                            <div className="mt-10">
                                <div className="flex items-center justify-between mb-4">
                                    <div>
                                        <h2 className="text-lg font-bold text-white">Active Shareable Invites</h2>
                                        <p className="text-xs text-slate-400">
                                            Teammates can enter these codes at sign-up to automatically join this
                                            organization.
                                        </p>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={handleCreateInvite}
                                        className="flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-800 transition"
                                    >
                                        <IconPlus className="h-3.5 w-3.5" />
                                        Generate Code
                                    </button>
                                </div>

                                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                                    {/* Default Master Org Code Card */}
                                    <div className="rounded-2xl border border-blue-500/30 bg-blue-500/5 p-4 shadow-sm flex flex-col justify-between">
                                        <div>
                                            <div className="flex items-center justify-between">
                                                <span className="rounded bg-blue-500/20 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-blue-300">
                                                    Organization Code
                                                </span>
                                                <span className="text-xs text-slate-400">Permanent</span>
                                            </div>
                                            <p className="mt-3 font-mono text-2xl font-bold tracking-wider text-white">
                                                {currentTenant?.inviteCode || "HALL-8821"}
                                            </p>
                                            <p className="mt-1 text-xs text-slate-400">
                                                Default code for onboarding members with default role.
                                            </p>
                                        </div>
                                        <div className="mt-4 flex gap-2">
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    handleCopy(currentTenant?.inviteCode || "HALL-8821", "master-code")
                                                }
                                                className="flex-1 flex items-center justify-center gap-1.5 rounded-lg bg-blue-600/30 border border-blue-500/40 px-3 py-1.5 text-xs font-medium text-blue-200 hover:bg-blue-600/40 transition"
                                            >
                                                {copiedCode === "master-code" ? (
                                                    <>
                                                        <IconCheck className="h-3.5 w-3.5 text-green-400" />
                                                        <span>Copied!</span>
                                                    </>
                                                ) : (
                                                    <>
                                                        <IconCopy className="h-3.5 w-3.5" />
                                                        <span>Copy Code</span>
                                                    </>
                                                )}
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    handleCopy(
                                                        `${window.location.origin}/signup?type=join-org&invite=${currentTenant?.inviteCode || "HALL-8821"}`,
                                                        "master-link"
                                                    )
                                                }
                                                className="flex items-center justify-center rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800 transition"
                                                title="Copy direct signup link"
                                            >
                                                {copiedCode === "master-link" ? "Link Copied" : "Copy Link"}
                                            </button>
                                        </div>
                                    </div>

                                    {/* Generated Invites */}
                                    {invites.map((inv) => (
                                        <div
                                            key={inv.id}
                                            className="rounded-2xl border border-slate-800 bg-slate-900 p-4 shadow-sm flex flex-col justify-between"
                                        >
                                            <div>
                                                <div className="flex items-center justify-between">
                                                    <span
                                                        className={`rounded px-2 py-0.5 text-[10px] font-bold uppercase ${ROLE_BADGE_STYLE[inv.role]}`}
                                                    >
                                                        {inv.role} Role
                                                    </span>
                                                    <button
                                                        type="button"
                                                        onClick={() => revokeInvite(inv.id)}
                                                        className="text-xs text-red-400 hover:text-red-300"
                                                    >
                                                        Revoke
                                                    </button>
                                                </div>
                                                <p className="mt-3 font-mono text-xl font-bold tracking-wider text-white">
                                                    {inv.code}
                                                </p>
                                                <p className="mt-1 text-xs text-slate-400">Expires: {inv.expiresAt}</p>
                                            </div>
                                            <div className="mt-4 flex gap-2">
                                                <button
                                                    type="button"
                                                    onClick={() => handleCopy(inv.code, inv.id)}
                                                    className="flex-1 flex items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 transition"
                                                >
                                                    {copiedCode === inv.id ? (
                                                        <>
                                                            <IconCheck className="h-3.5 w-3.5 text-green-400" />
                                                            <span>Copied!</span>
                                                        </>
                                                    ) : (
                                                        <>
                                                            <IconCopy className="h-3.5 w-3.5" />
                                                            <span>Copy Code</span>
                                                        </>
                                                    )}
                                                </button>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}
                    </main>
                </>
            )}

            {/* Modal: Edit Member (aligned with Contacts form layout) */}
            {memberToEdit && (
                <div
                    className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 sm:items-center backdrop-blur-sm"
                    onClick={() => setMemberToEdit(null)}
                >
                    <form
                        onSubmit={handleSaveEdit}
                        onClick={(e) => e.stopPropagation()}
                        className="max-h-[90vh] w-full overflow-y-auto rounded-2xl border border-slate-800 bg-slate-900 p-6 sm:max-w-lg shadow-2xl"
                    >
                        <div className="mb-4 flex items-center justify-between gap-2">
                            <h2 className="text-lg font-bold text-white flex items-center gap-2">
                                <IconUser className="h-5 w-5 text-blue-400" />
                                Edit Team Member
                            </h2>
                            <button
                                type="button"
                                onClick={() => setMemberToEdit(null)}
                                className="rounded-lg px-2 py-1 text-xs text-slate-400 hover:bg-slate-800 hover:text-white"
                            >
                                ✕
                            </button>
                        </div>

                        <div className="space-y-3.5">
                            <div>
                                <div className="mb-1 flex items-center justify-between gap-2">
                                    <label className="text-xs font-semibold text-slate-300">
                                        Phone Number{" "}
                                        <span className="font-normal text-slate-500">(Call routing &amp; SMS)</span>
                                    </label>
                                    {memberToEdit.phoneNumber &&
                                        (memberToEdit.phoneVerified ? (
                                            <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.2 text-[10px] font-semibold text-emerald-300">
                                                Verified
                                            </span>
                                        ) : memberToEdit.smsOptInStatus === "opted_out" ? (
                                            <span className="rounded border border-red-500/30 bg-red-500/10 px-1.5 py-0.2 text-[10px] font-semibold text-red-300">
                                                Opted Out (STOP)
                                            </span>
                                        ) : (
                                            <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.2 text-[10px] font-semibold text-amber-300">
                                                {memberToEdit.smsOptInStatus === "pending"
                                                    ? "Opt-In Pending"
                                                    : "Unverified · SMS Restricted"}
                                            </span>
                                        ))}
                                </div>
                                <input
                                    type="tel"
                                    value={editPhone}
                                    onChange={(e) => setEditPhone(e.target.value)}
                                    placeholder="(617) 555-0123"
                                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none font-mono"
                                />
                                {memberToEdit.phoneNumber &&
                                    !memberToEdit.phoneVerified &&
                                    memberToEdit.smsOptInStatus !== "opted_out" && (
                                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-200">
                                            <span>
                                                SMS is restricted until they verify in Account Settings or reply YES /
                                                START.
                                            </span>
                                            <button
                                                type="button"
                                                disabled={isResendingOptIn}
                                                onClick={() => void handleResendOptIn(memberToEdit.uid)}
                                                className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 font-semibold text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
                                            >
                                                <IconMessageSquare className="h-3 w-3" />
                                                {isResendingOptIn
                                                    ? "Sending..."
                                                    : memberToEdit.smsOptInStatus === "pending"
                                                      ? "Resend Opt-In SMS"
                                                      : "Send Opt-In & Setup SMS"}
                                            </button>
                                        </div>
                                    )}
                            </div>

                            <div>
                                <label className="mb-1 block text-xs font-semibold text-slate-300">
                                    Full Name <span className="text-red-400">*</span>
                                </label>
                                <input
                                    type="text"
                                    required
                                    value={editDisplayName}
                                    onChange={(e) => setEditDisplayName(e.target.value)}
                                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                />
                            </div>

                            <div>
                                <label className="mb-1 block text-xs font-semibold text-slate-300">
                                    Email &amp; Account Verification
                                </label>
                                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/70 px-3 py-2 text-sm text-slate-300">
                                    <span className="truncate">{memberToEdit.email || "No email on file"}</span>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        {memberToEdit.email && (
                                            <span
                                                className={`rounded border px-1.5 py-0.2 text-[10px] font-semibold ${
                                                    memberToEdit.emailVerified
                                                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                                                        : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                                                }`}
                                            >
                                                {memberToEdit.emailVerified ? "Email Verified" : "Email Unverified"}
                                            </span>
                                        )}
                                        <span
                                            className={`rounded border px-1.5 py-0.2 text-[10px] font-semibold ${
                                                memberToEdit.googleLinked
                                                    ? "border-indigo-500/30 bg-indigo-500/10 text-indigo-300"
                                                    : "border-slate-700 bg-slate-800 text-slate-400"
                                            }`}
                                        >
                                            {memberToEdit.googleLinked ? "Google Linked" : "Google Not Linked"}
                                        </span>
                                    </div>
                                </div>
                            </div>

                            <div>
                                <label className="mb-1 block text-xs font-semibold text-slate-300">
                                    Role &amp; Access Level
                                </label>
                                <select
                                    value={editRole}
                                    onChange={(e) => setEditRole(e.target.value as TenantRole)}
                                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                                >
                                    {isOwner && (
                                        <option value="owner">
                                            Owner (Full control over organization &amp; billing)
                                        </option>
                                    )}
                                    <option value="admin">Admin (Manage team, edit schedules &amp; settings)</option>
                                    <option value="member">Member (Regular host on duty, answers calls)</option>
                                    <option value="viewer">Viewer (View-only schedule access)</option>
                                </select>
                                <p className="mt-1 text-[11px] text-slate-400">{ROLE_DESCRIPTIONS[editRole]}</p>
                            </div>

                            <div>
                                <label className="mb-1 block text-xs font-semibold text-slate-300">
                                    Notes <span className="font-normal text-slate-500">(Optional)</span>
                                </label>
                                <textarea
                                    rows={3}
                                    value={editNotes}
                                    onChange={(e) => setEditNotes(e.target.value)}
                                    placeholder="Shift preferences, building keys, availability notes..."
                                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                />
                            </div>

                            <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                                <div>
                                    <p className="text-xs font-medium text-white">Shift Routing Eligibility</p>
                                    <p className="text-[11px] text-slate-400">
                                        {editActive
                                            ? "Member is eligible for scheduled shift & call routing"
                                            : "Member is paused from shift & call routing"}
                                    </p>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => setEditActive(!editActive)}
                                    className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                                        editActive ? "bg-emerald-600" : "bg-slate-700"
                                    }`}
                                >
                                    <span
                                        className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                                            editActive ? "translate-x-6" : "translate-x-1"
                                        }`}
                                    />
                                </button>
                            </div>
                        </div>

                        {editError && (
                            <p className="mt-3 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                                {editError}
                            </p>
                        )}

                        <div className="mt-5 flex justify-end gap-2 border-t border-slate-800 pt-3">
                            <button
                                type="button"
                                onClick={() => setMemberToEdit(null)}
                                className="rounded-xl px-4 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800"
                            >
                                Cancel
                            </button>
                            <button
                                type="submit"
                                disabled={isSavingEdit}
                                className="rounded-xl bg-blue-600 px-5 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition shadow disabled:opacity-50"
                            >
                                {isSavingEdit ? "Saving..." : "Save Changes"}
                            </button>
                        </div>
                    </form>
                </div>
            )}

            {/* Modal: Add Member Directly (aligned with Contacts form layout) */}
            {isAddModalOpen && (
                <div
                    className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 sm:items-center backdrop-blur-sm"
                    onClick={() => setIsAddModalOpen(false)}
                >
                    <form
                        onSubmit={handleAddMember}
                        onClick={(e) => e.stopPropagation()}
                        className="max-h-[90vh] w-full overflow-y-auto rounded-2xl border border-slate-800 bg-slate-900 p-6 sm:max-w-lg shadow-2xl"
                    >
                        <div className="mb-4 flex items-center justify-between gap-2">
                            <h2 className="text-lg font-bold text-white flex items-center gap-2">
                                <IconUser className="h-5 w-5 text-blue-400" />
                                Add New Team Member
                            </h2>
                            <button
                                type="button"
                                onClick={() => setIsAddModalOpen(false)}
                                className="rounded-lg px-2 py-1 text-xs text-slate-400 hover:bg-slate-800 hover:text-white"
                            >
                                ✕
                            </button>
                        </div>

                        <div className="space-y-3.5">
                            <div>
                                <label className="mb-1 block text-xs font-semibold text-slate-300">
                                    Full Name <span className="text-red-400">*</span>
                                </label>
                                <input
                                    type="text"
                                    required
                                    value={newDisplayName}
                                    onChange={(e) => setNewDisplayName(e.target.value)}
                                    placeholder="e.g. Alex Alban"
                                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                />
                            </div>

                            <div>
                                <label className="mb-1 block text-xs font-semibold text-slate-300">
                                    Email Address <span className="text-red-400">*</span>
                                </label>
                                <input
                                    type="email"
                                    required
                                    value={newEmail}
                                    onChange={(e) => setNewEmail(e.target.value)}
                                    placeholder="alex@organization.com"
                                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                />
                            </div>

                            <div>
                                <label className="mb-1 block text-xs font-semibold text-slate-300">
                                    Phone Number{" "}
                                    <span className="font-normal text-slate-500">
                                        (Optional · Call routing &amp; SMS)
                                    </span>
                                </label>
                                <input
                                    type="tel"
                                    value={newPhone}
                                    onChange={(e) => setNewPhone(e.target.value)}
                                    placeholder="(617) 555-0182"
                                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                />
                                {newPhone.trim() && (
                                    <label className="mt-2 flex items-start gap-2 rounded-xl border border-blue-500/20 bg-blue-500/5 p-2.5 text-[11px] text-slate-300 cursor-pointer">
                                        <input
                                            type="checkbox"
                                            checked={sendOptInOnAdd}
                                            onChange={(e) => setSendOptInOnAdd(e.target.checked)}
                                            className="mt-0.5 rounded border-slate-600 bg-slate-900 text-blue-600 focus:ring-blue-500"
                                        />
                                        <span>
                                            Send initial welcome SMS explaining PartyLine, inviting them to sign in to
                                            set up their account, and requesting A2P 10DLC opt-in (reply{" "}
                                            <code className="font-mono text-blue-300">YES</code> /{" "}
                                            <code className="font-mono text-blue-300">START</code>). Texting this number
                                            is restricted until they verify or opt in.
                                        </span>
                                    </label>
                                )}
                                <p className="mt-1.5 text-[11px] text-slate-400 leading-normal">
                                    Enables duty shift call forwarding and SMS alerts under our{" "}
                                    <Link
                                        to="/sms-terms"
                                        target="_blank"
                                        className="text-blue-400 underline hover:text-blue-300"
                                    >
                                        SMS Terms
                                    </Link>{" "}
                                    (Msg &amp; data rates may apply; reply STOP to opt out anytime).
                                </p>
                            </div>

                            <div>
                                <label className="mb-1 block text-xs font-semibold text-slate-300">
                                    Role &amp; Permission
                                </label>
                                <select
                                    value={newRole}
                                    onChange={(e) => setNewRole(e.target.value as TenantRole)}
                                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                                >
                                    <option value="member">Member - Answers calls according to event duty</option>
                                    <option value="admin">Admin - Can manage members and schedules</option>
                                    <option value="viewer">Viewer - Read-only access to events</option>
                                </select>
                                <p className="mt-1 text-[11px] text-slate-400">{ROLE_DESCRIPTIONS[newRole]}</p>
                            </div>

                            <div>
                                <label className="mb-1 block text-xs font-semibold text-slate-300">
                                    Notes <span className="font-normal text-slate-500">(Optional)</span>
                                </label>
                                <textarea
                                    rows={2}
                                    value={newNotes}
                                    onChange={(e) => setNewNotes(e.target.value)}
                                    placeholder="Shift preferences, keys, or notes..."
                                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                />
                            </div>
                        </div>

                        {addError && (
                            <p className="mt-3 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                                {addError}
                            </p>
                        )}

                        <div className="mt-5 flex justify-end gap-2 border-t border-slate-800 pt-3">
                            <button
                                type="button"
                                onClick={() => setIsAddModalOpen(false)}
                                className="rounded-xl px-4 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800"
                            >
                                Cancel
                            </button>
                            <button
                                type="submit"
                                disabled={isAddingMember}
                                className="rounded-xl bg-blue-600 px-5 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition shadow disabled:opacity-50"
                            >
                                {isAddingMember ? "Adding..." : "Add Member"}
                            </button>
                        </div>
                    </form>
                </div>
            )}

            {/* Modal: Share / Create Invite */}
            {isInviteModalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
                    <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-2xl space-y-4">
                        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                            <h3 className="text-lg font-bold text-white">Generate Invite Link</h3>
                            <button
                                type="button"
                                onClick={() => {
                                    setIsInviteModalOpen(false);
                                    setCreatedCode(null);
                                }}
                                className="text-slate-400 hover:text-white"
                            >
                                ✕
                            </button>
                        </div>

                        <div>
                            <label className="block text-xs font-medium text-slate-300">
                                Assign Default Role for Joiners
                            </label>
                            <select
                                value={inviteRole}
                                onChange={(e) => setInviteRole(e.target.value as TenantRole)}
                                className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                            >
                                <option value="member">Member (Regular host on duty)</option>
                                <option value="admin">Admin (Full administrative privileges)</option>
                                <option value="viewer">Viewer (View-only schedule access)</option>
                            </select>
                        </div>

                        {createdCode ? (
                            <div className="rounded-xl border border-green-500/30 bg-green-500/10 p-4 space-y-2">
                                <p className="text-xs font-medium text-green-300">Invite Code Created!</p>
                                <p className="font-mono text-2xl font-bold tracking-wider text-white">{createdCode}</p>
                                <div className="flex gap-2 pt-2">
                                    <button
                                        type="button"
                                        onClick={() => handleCopy(createdCode, "modal-code")}
                                        className="flex-1 rounded-lg bg-green-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-green-500"
                                    >
                                        Copy Code
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() =>
                                            handleCopy(
                                                `${window.location.origin}/signup?type=join-org&invite=${createdCode}`,
                                                "modal-link"
                                            )
                                        }
                                        className="flex-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
                                    >
                                        Copy Direct Link
                                    </button>
                                </div>
                            </div>
                        ) : (
                            <button
                                type="button"
                                onClick={handleCreateInvite}
                                className="w-full rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-500 transition shadow"
                            >
                                Generate New Invite Code
                            </button>
                        )}

                        <div className="flex justify-end pt-2">
                            <button
                                type="button"
                                onClick={() => {
                                    setIsInviteModalOpen(false);
                                    setCreatedCode(null);
                                }}
                                className="rounded-xl px-4 py-2 text-xs font-semibold text-slate-400 hover:text-white"
                            >
                                Done
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Modal: Confirm Delete Member */}
            {memberToDelete && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
                    <div className="w-full max-w-sm rounded-2xl border border-red-500/30 bg-slate-900 p-6 shadow-2xl space-y-4">
                        <h3 className="text-lg font-bold text-white">Remove Team Member?</h3>
                        <p className="text-xs text-slate-400">
                            Are you sure you want to remove{" "}
                            <span className="font-semibold text-white">{memberToDelete.displayName}</span> (
                            {memberToDelete.email}) from {currentTenant?.name}? They will no longer receive calls or
                            access this organization's events.
                        </p>
                        <div className="flex justify-end gap-3 pt-3">
                            <button
                                type="button"
                                onClick={() => setMemberToDelete(null)}
                                className="rounded-xl px-4 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                onClick={confirmDelete}
                                className="rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-500 transition shadow"
                            >
                                Remove Member
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {toastMessage && (
                <div className="fixed bottom-6 right-6 z-50 flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-900 px-4 py-3 text-sm text-white shadow-2xl animate-fade-in">
                    <IconCheckCircle className="h-5 w-5 text-green-400" />
                    <span>{toastMessage}</span>
                </div>
            )}
        </>
    );
}
