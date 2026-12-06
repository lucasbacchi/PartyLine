import { useState, useEffect } from "react";
import { Link, Navigate, useLocation } from "react-router";
import { verifyBeforeUpdateEmail } from "firebase/auth";
import LinkedAuthMethodsCard from "../components/LinkedAuthMethodsCard";
import AccountLinkModal from "../components/AccountLinkModal";
import { useApp, type TenantRole } from "../context/AppContext";
import { useWebRTCCall } from "../context/WebRTCCallContext";
import { normalizePhoneNumber } from "../utils/phone";
import { formatFirebaseAuthError } from "../utils/authErrors";
import { UserProfileConflictError, checkAccountAvailability, type ConflictSummary } from "../utils/userAuthApi";
import {
    IconBuilding,
    IconCheckCircle,
    IconComputer,
    IconMicrophone,
    IconPictureInPicture,
    IconPlus,
    IconShield,
    IconUser,
    IconPhone,
    IconBell,
    IconTrash
} from "../components/Icons";

export function meta() {
    return [
        { title: "My Account & Organizations | PartyLine" },
        { name: "description", content: "Manage your personal profile, phone number, and organization memberships." }
    ];
}

const ROLE_BADGE_STYLE: Record<TenantRole, string> = {
    owner: "border-purple-500/30 bg-purple-500/10 text-purple-300",
    admin: "border-blue-500/30 bg-blue-500/10 text-blue-300",
    member: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
    viewer: "border-slate-600 bg-slate-800 text-slate-400"
};

export default function AccountPage() {
    const location = useLocation();
    const {
        user,
        userProfile,
        linkedProviders,
        isAuthLoading,
        updateUserProfile,
        refreshAuthUser,
        tenants,
        currentTenant,
        members,
        switchTenant,
        leaveOrganization,
        softDeleteTenant,
        restoreTenant,
        getDeletedTenants,
        joinOrganizationByCode,
        createOrganization,
        userInvites,
        respondToUserInvite,
        idlePermission,
        notificationPermission,
        micPermission,
        isComputerActivitySupported,
        presenceMode,
        requestWebCallPermissions
    } = useApp();
    const { isPipSupported, isPipOpen, toggleCallPip } = useWebRTCCall();

    const currentMemberPhone = members.find((m) => m.uid === user?.uid)?.phoneNumber || "";
    const savedPhoneNumber = userProfile.phoneNumber || user?.phoneNumber || currentMemberPhone;

    // Personal settings state
    const [name, setName] = useState(userProfile.displayName || user?.displayName || "");
    const [email, setEmail] = useState(userProfile.email || user?.email || "");
    const [phone, setPhone] = useState(savedPhoneNumber);
    const [dnd, setDnd] = useState(userProfile.doNotDisturb);
    const [smsNotify, setSmsNotify] = useState(userProfile.notifySmsOnMissedCalls);
    const [enableWebCalls, setEnableWebCalls] = useState(userProfile.enableWebCalls !== false);
    const [isSavingProfile, setIsSavingProfile] = useState(false);
    const [profileError, setProfileError] = useState<string | null>(null);
    const [linkConflictModal, setLinkConflictModal] = useState<{
        title: string;
        description: string;
        conflict: ConflictSummary | null;
    } | null>(null);

    useEffect(() => {
        setName(userProfile.displayName || user?.displayName || "");
        setEmail(userProfile.email || user?.email || "");
        setPhone(savedPhoneNumber);
        setDnd(userProfile.doNotDisturb);
        setSmsNotify(userProfile.notifySmsOnMissedCalls);
        setEnableWebCalls(userProfile.enableWebCalls !== false);
    }, [userProfile, user, savedPhoneNumber]);

    // Join org state
    const [joinCode, setJoinCode] = useState("");
    const [isJoining, setIsJoining] = useState(false);
    const [joinError, setJoinError] = useState("");

    // Create org modal state
    const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
    const [newOrgName, setNewOrgName] = useState("");
    const [newOrgPhone, setNewOrgPhone] = useState("");
    const [isCreatingOrg, setIsCreatingOrg] = useState(false);

    // Leave org confirmation state
    const [orgToLeave, setOrgToLeave] = useState<{ id: string; name: string } | null>(null);

    // Delete / Archived orgs state
    const [orgToDelete, setOrgToDelete] = useState<{ id: string; name: string } | null>(null);
    const [deleteConfirmName, setDeleteConfirmName] = useState("");
    const [isDeletingOrg, setIsDeletingOrg] = useState(false);
    const [deletedTenants, setDeletedTenants] = useState<
        Array<{ id: string; name: string; role: TenantRole; deletedAt?: string }>
    >([]);
    const [isRestoringId, setIsRestoringId] = useState<string | null>(null);
    const [showArchived, setShowArchived] = useState(false);

    const loadDeleted = async () => {
        try {
            const list = await getDeletedTenants();
            setDeletedTenants(list);
        } catch {
            // ignore
        }
    };

    useEffect(() => {
        loadDeleted();
    }, [tenants]);

    // Toast
    const [toastMessage, setToastMessage] = useState<string | null>(null);
    const showToast = (msg: string) => {
        setToastMessage(msg);
        setTimeout(() => setToastMessage(null), 3000);
    };

    const handleSaveProfile = async (e: React.FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        if (!user) return;
        setProfileError(null);
        setIsSavingProfile(true);

        try {
            const cleanEmail = email.trim().toLowerCase();
            const rawPhone = phone.trim();
            let normalizedPhone = "";
            if (rawPhone) {
                const parsed = normalizePhoneNumber(rawPhone);
                if (!parsed) {
                    setProfileError("Please enter a valid phone number (e.g. (978) 555-0142 or +19785550142).");
                    return;
                }
                normalizedPhone = parsed;
            }

            const currentAuthEmail = user.email?.trim().toLowerCase() ?? "";
            let emailVerificationSent = false;

            if (cleanEmail && currentAuthEmail && cleanEmail !== currentAuthEmail) {
                const availability = await checkAccountAvailability(user, { email: cleanEmail });
                if (!availability.emailAvailable) {
                    setLinkConflictModal({
                        title: "Email Address Already Registered",
                        description:
                            "Another PartyLine account already uses this email address. Verify that account below to merge and link both accounts.",
                        conflict: availability.emailConflict
                    });
                    return;
                }
                await verifyBeforeUpdateEmail(user, cleanEmail);
                emailVerificationSent = true;
            }

            await updateUserProfile({
                displayName: name.trim(),
                ...(emailVerificationSent ? {} : { email: cleanEmail }),
                ...(normalizedPhone || savedPhoneNumber ? { phoneNumber: normalizedPhone } : {}),
                doNotDisturb: dnd,
                notifySmsOnMissedCalls: smsNotify,
                enableWebCalls
            });

            if (normalizedPhone) {
                setPhone(normalizedPhone);
            }

            if (emailVerificationSent) {
                showToast(`Verification link sent to ${cleanEmail}. Click it to finalize your email change.`);
            } else {
                showToast("Your profile and preferences have been updated.");
            }
        } catch (err) {
            if (err instanceof UserProfileConflictError) {
                setLinkConflictModal({
                    title:
                        err.code === "EMAIL_ALREADY_IN_USE"
                            ? "Email Address Already Registered"
                            : "Phone Number Already Registered",
                    description: err.message,
                    conflict: err.conflict
                });
            } else {
                const msg = formatFirebaseAuthError(err, "Unable to update profile.");
                setProfileError(msg);
                showToast(msg);
            }
        } finally {
            setIsSavingProfile(false);
        }
    };

    const handleJoinOrg = async (e: React.SubmitEvent<HTMLFormElement>) => {
        e.preventDefault();
        setJoinError("");
        if (!joinCode.trim()) {
            setJoinError("Please enter an invite code.");
            return;
        }

        setIsJoining(true);
        try {
            const success = await joinOrganizationByCode(joinCode.trim());
            if (success) {
                setJoinCode("");
                showToast("Successfully joined organization!");
            } else {
                setJoinError("Invalid or expired invite code.");
            }
        } catch {
            setJoinError("Failed to join organization.");
        } finally {
            setIsJoining(false);
        }
    };

    const handleCreateNewOrg = async (e: React.SubmitEvent<HTMLFormElement>) => {
        e.preventDefault();
        if (!newOrgName.trim()) return;

        setIsCreatingOrg(true);
        try {
            await createOrganization(newOrgName.trim(), newOrgPhone.trim());
            setIsCreateModalOpen(false);
            setNewOrgName("");
            setNewOrgPhone("");
            showToast("Organization created successfully!");
        } catch {
            showToast("Failed to create organization.");
        } finally {
            setIsCreatingOrg(false);
        }
    };

    const confirmLeaveOrg = async () => {
        if (!orgToLeave) return;
        await leaveOrganization(orgToLeave.id);
        setOrgToLeave(null);
        showToast(`You have left ${orgToLeave.name}.`);
    };

    const handleRestoreOrg = async (id: string, orgName: string) => {
        setIsRestoringId(id);
        try {
            await restoreTenant(id);
            showToast(`Organization "${orgName}" restored successfully!`);
            await loadDeleted();
        } catch (err) {
            showToast(err instanceof Error ? err.message : "Failed to restore organization.");
        } finally {
            setIsRestoringId(null);
        }
    };

    const handleSoftDeleteOrg = async () => {
        if (!orgToDelete) return;
        if (deleteConfirmName.trim() !== orgToDelete.name) {
            showToast("Organization name does not match.");
            return;
        }

        setIsDeletingOrg(true);
        try {
            await softDeleteTenant(orgToDelete.id);
            showToast(`Organization "${orgToDelete.name}" soft deleted.`);
            setOrgToDelete(null);
            setDeleteConfirmName("");
            await loadDeleted();
        } catch (err) {
            showToast(err instanceof Error ? err.message : "Failed to delete organization.");
        } finally {
            setIsDeletingOrg(false);
        }
    };

    if (isAuthLoading) {
        return (
            <main className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center">
                <div className="flex flex-col items-center gap-3">
                    <div className="w-8 h-8 border-4 border-indigo-500 border-t-transparent rounded-full animate-spin" />
                    <p className="text-sm text-slate-400">Loading...</p>
                </div>
            </main>
        );
    }

    if (!user) {
        const redirectTarget = `${location.pathname}${location.search}${location.hash}`;
        return <Navigate to={`/login?redirect=${encodeURIComponent(redirectTarget)}`} replace />;
    }

    const initials = (name || "User")
        .split(" ")
        .map((n: string) => n[0])
        .join("")
        .toUpperCase()
        .slice(0, 2);

    return (
        <>
            {/* Profile Header */}
            <div className="border-b border-slate-800 bg-slate-900/40">
                <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6">
                    <div className="flex flex-col sm:flex-row sm:items-center sm:gap-6">
                        <div className="grid h-16 w-16 place-items-center rounded-2xl bg-linear-to-tr from-blue-600 to-indigo-500 text-2xl font-bold text-white shadow-xl shadow-blue-500/20">
                            {initials}
                        </div>
                        <div className="mt-4 sm:mt-0">
                            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">
                                {name || "My Account"}
                            </h1>
                            <p className="text-sm text-slate-400">
                                {email || "No email assigned"} · Member of {tenants.length} organization(s)
                            </p>
                        </div>
                    </div>
                </div>
            </div>

            <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-8 sm:px-6 space-y-10">
                {/* Pending Invites Alert Banner (if any) */}
                {userInvites.length > 0 && (
                    <div className="rounded-2xl border border-blue-500/30 bg-blue-500/10 p-5 shadow-lg">
                        <div className="flex items-center gap-2 text-blue-300 font-semibold text-sm mb-3">
                            <IconBell className="h-5 w-5" />
                            <span>You have {userInvites.length} pending organization invite(s)</span>
                        </div>
                        <div className="space-y-3">
                            {userInvites.map((inv) => (
                                <div
                                    key={inv.id}
                                    className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 rounded-xl border border-blue-500/20 bg-slate-900/80 p-4"
                                >
                                    <div>
                                        <p className="font-semibold text-white">{inv.tenantName}</p>
                                        <p className="text-xs text-slate-400">
                                            Role offered:{" "}
                                            <span className="font-medium uppercase text-blue-300">{inv.role}</span> ·
                                            Invited on {inv.invitedAt}
                                        </p>
                                    </div>
                                    <div className="flex gap-2">
                                        <button
                                            type="button"
                                            onClick={() => respondToUserInvite(inv.id, true)}
                                            className="rounded-xl bg-blue-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 transition shadow"
                                        >
                                            Accept & Join
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => respondToUserInvite(inv.id, false)}
                                            className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-1.5 text-xs font-semibold text-slate-300 hover:bg-slate-700 transition"
                                        >
                                            Decline
                                        </button>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                )}

                <div className="grid gap-10 lg:grid-cols-3">
                    {/* Left Column: Personal Profile & Contact Settings */}
                    <div className="lg:col-span-2 space-y-8">
                        {/* Profile Settings Card */}
                        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
                            <div className="flex items-center gap-2.5 pb-4 border-b border-slate-800 text-white font-semibold">
                                <IconUser className="h-5 w-5 text-blue-400" />
                                <h2>Profile & Contact Details</h2>
                            </div>

                            <form onSubmit={handleSaveProfile} className="mt-6 space-y-4">
                                <div className="grid gap-4 sm:grid-cols-2">
                                    <div>
                                        <label className="block text-xs font-medium text-slate-300">Display Name</label>
                                        <input
                                            type="text"
                                            required
                                            value={name}
                                            onChange={(e) => setName(e.target.value)}
                                            placeholder="Your full name"
                                            className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-medium text-slate-300">
                                            Email Address
                                        </label>
                                        <input
                                            type="email"
                                            value={email}
                                            onChange={(e) => setEmail(e.target.value)}
                                            placeholder="you@example.com"
                                            className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                        />
                                    </div>
                                </div>

                                <div>
                                    <label className="block text-xs font-medium text-slate-300">
                                        Personal Phone Number (Forwarding Target)
                                    </label>
                                    <div className="relative mt-1">
                                        <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3">
                                            <IconPhone className="h-4 w-4 text-slate-500" />
                                        </div>
                                        <input
                                            type="tel"
                                            value={phone}
                                            onChange={(e) => setPhone(e.target.value)}
                                            placeholder="(978) 997-2789 or +19789972789"
                                            className="block w-full rounded-xl border border-slate-700 bg-slate-950 pl-9 pr-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                        />
                                    </div>
                                    {phone.trim() && !linkedProviders.includes("phone") && !user?.phoneNumber && (
                                        <p className="mt-1.5 text-[11px] text-amber-300">
                                            This forwarding number is not verified for SMS sign-in yet. Verify it in{" "}
                                            <span className="font-semibold">Sign-In Methods</span> below to sign in with
                                            your phone.
                                        </p>
                                    )}
                                    <p className="mt-1 text-[11px] text-slate-400">
                                        When you are on duty for an event, PartyLine rings this personal number without
                                        revealing it to callers. Also used for operational SMS notifications subject to
                                        our{" "}
                                        <Link to="/sms-terms" className="text-blue-400 underline hover:text-blue-300">
                                            SMS Terms
                                        </Link>{" "}
                                        (Reply STOP to cancel, HELP for help).
                                    </p>
                                </div>

                                <div className="pt-4 border-t border-slate-800 space-y-3">
                                    <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                                        Call & Availability Preferences
                                    </p>

                                    <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/60 p-3.5 cursor-pointer hover:border-slate-700 transition">
                                        <div>
                                            <div className="flex items-center gap-2">
                                                <p className="text-sm font-medium text-white">
                                                    Receive Calls in Web Browser
                                                </p>
                                                <span
                                                    className={`px-2 py-0.5 rounded text-[10px] font-semibold uppercase ${
                                                        enableWebCalls
                                                            ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30"
                                                            : "bg-slate-800 text-slate-400 border border-slate-700"
                                                    }`}
                                                >
                                                    {enableWebCalls ? "Enabled" : "Off (Cell Only)"}
                                                </span>
                                            </div>
                                            <p className="text-xs text-slate-400 mt-0.5">
                                                Rings your desktop browser even when PartyLine is open in a background
                                                tab while you work at your computer. Automatically switches to Idle
                                                (cell phone first) if you step away or lock your screen.
                                            </p>
                                        </div>
                                        <input
                                            type="checkbox"
                                            checked={enableWebCalls}
                                            onChange={(e) => setEnableWebCalls(e.target.checked)}
                                            className="h-4 w-4 rounded border-slate-700 text-blue-600 focus:ring-blue-500 focus:ring-offset-slate-900"
                                        />
                                    </label>

                                    {enableWebCalls && (
                                        <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
                                            <div className="flex flex-wrap items-center justify-between gap-2">
                                                <div>
                                                    <p className="text-xs font-semibold text-white">
                                                        Background Web Call Permissions &amp; Overlay
                                                    </p>
                                                    <p className="text-[11px] text-slate-400">
                                                        {presenceMode === "computer_idle_detector"
                                                            ? "Computer-wide activity detection is active."
                                                            : "Background tab stays active while open; grant Computer Activity to auto-idle when away."}
                                                    </p>
                                                </div>
                                                {(idlePermission === "prompt" ||
                                                    notificationPermission === "default" ||
                                                    micPermission === "prompt") && (
                                                    <button
                                                        type="button"
                                                        onClick={() =>
                                                            void requestWebCallPermissions({
                                                                idle: true,
                                                                notifications: true,
                                                                microphone: true
                                                            })
                                                        }
                                                        className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 transition"
                                                    >
                                                        Grant Recommended Permissions
                                                    </button>
                                                )}
                                            </div>

                                            <div className="grid gap-2 sm:grid-cols-2">
                                                <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-900/70 px-3 py-2">
                                                    <div className="flex items-center gap-2 min-w-0">
                                                        <IconComputer className="h-4 w-4 shrink-0 text-blue-400" />
                                                        <div className="min-w-0">
                                                            <p className="text-xs font-medium text-slate-200 truncate">
                                                                Computer Activity
                                                            </p>
                                                            <p className="text-[10px] text-slate-400 truncate">
                                                                {isComputerActivitySupported
                                                                    ? "Detects OS idle & screen lock"
                                                                    : "Unsupported here (stays active)"}
                                                            </p>
                                                        </div>
                                                    </div>
                                                    {idlePermission === "granted" ? (
                                                        <span className="shrink-0 rounded bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-400">
                                                            Granted
                                                        </span>
                                                    ) : idlePermission === "prompt" ? (
                                                        <button
                                                            type="button"
                                                            onClick={() =>
                                                                void requestWebCallPermissions({
                                                                    idle: true,
                                                                    notifications: false,
                                                                    microphone: false
                                                                })
                                                            }
                                                            className="shrink-0 rounded bg-blue-600/20 px-2 py-0.5 text-[10px] font-semibold text-blue-300 hover:bg-blue-600/30 transition"
                                                        >
                                                            Enable
                                                        </button>
                                                    ) : idlePermission === "denied" ? (
                                                        <span className="shrink-0 rounded bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-300">
                                                            Blocked
                                                        </span>
                                                    ) : (
                                                        <span className="shrink-0 rounded bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-400">
                                                            Fallback
                                                        </span>
                                                    )}
                                                </div>

                                                <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-900/70 px-3 py-2">
                                                    <div className="flex items-center gap-2 min-w-0">
                                                        <IconBell className="h-4 w-4 shrink-0 text-blue-400" />
                                                        <div className="min-w-0">
                                                            <p className="text-xs font-medium text-slate-200 truncate">
                                                                Desktop Notifications
                                                            </p>
                                                            <p className="text-[10px] text-slate-400 truncate">
                                                                Alerts over other apps
                                                            </p>
                                                        </div>
                                                    </div>
                                                    {notificationPermission === "granted" ? (
                                                        <span className="shrink-0 rounded bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-400">
                                                            Granted
                                                        </span>
                                                    ) : notificationPermission === "default" ? (
                                                        <button
                                                            type="button"
                                                            onClick={() =>
                                                                void requestWebCallPermissions({
                                                                    idle: false,
                                                                    notifications: true,
                                                                    microphone: false
                                                                })
                                                            }
                                                            className="shrink-0 rounded bg-blue-600/20 px-2 py-0.5 text-[10px] font-semibold text-blue-300 hover:bg-blue-600/30 transition"
                                                        >
                                                            Enable
                                                        </button>
                                                    ) : notificationPermission === "denied" ? (
                                                        <span className="shrink-0 rounded bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-300">
                                                            Blocked
                                                        </span>
                                                    ) : (
                                                        <span className="shrink-0 rounded bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-400">
                                                            N/A
                                                        </span>
                                                    )}
                                                </div>

                                                <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-900/70 px-3 py-2">
                                                    <div className="flex items-center gap-2 min-w-0">
                                                        <IconMicrophone className="h-4 w-4 shrink-0 text-blue-400" />
                                                        <div className="min-w-0">
                                                            <p className="text-xs font-medium text-slate-200 truncate">
                                                                Microphone Access
                                                            </p>
                                                            <p className="text-[10px] text-slate-400 truncate">
                                                                Instant call pickup
                                                            </p>
                                                        </div>
                                                    </div>
                                                    {micPermission === "granted" ? (
                                                        <span className="shrink-0 rounded bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-400">
                                                            Ready
                                                        </span>
                                                    ) : micPermission === "denied" ? (
                                                        <span className="shrink-0 rounded bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-300">
                                                            Blocked
                                                        </span>
                                                    ) : (
                                                        <button
                                                            type="button"
                                                            onClick={() =>
                                                                void requestWebCallPermissions({
                                                                    idle: false,
                                                                    notifications: false,
                                                                    microphone: true
                                                                })
                                                            }
                                                            className="shrink-0 rounded bg-blue-600/20 px-2 py-0.5 text-[10px] font-semibold text-blue-300 hover:bg-blue-600/30 transition"
                                                        >
                                                            Enable
                                                        </button>
                                                    )}
                                                </div>

                                                <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-900/70 px-3 py-2">
                                                    <div className="flex items-center gap-2 min-w-0">
                                                        <IconPictureInPicture className="h-4 w-4 shrink-0 text-blue-400" />
                                                        <div className="min-w-0">
                                                            <p className="text-xs font-medium text-slate-200 truncate">
                                                                Floating Call Window
                                                            </p>
                                                            <p className="text-[10px] text-slate-400 truncate">
                                                                {isPipSupported
                                                                    ? "Display over other apps (PiP)"
                                                                    : "Requires Chrome/Edge desktop"}
                                                            </p>
                                                        </div>
                                                    </div>
                                                    {isPipSupported ? (
                                                        <button
                                                            type="button"
                                                            onClick={() => void toggleCallPip()}
                                                            className="shrink-0 rounded bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-200 hover:bg-slate-700 transition"
                                                        >
                                                            {isPipOpen ? "Close" : "Open PiP"}
                                                        </button>
                                                    ) : (
                                                        <span className="shrink-0 rounded bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-slate-400">
                                                            Unsupported
                                                        </span>
                                                    )}
                                                </div>
                                            </div>
                                        </div>
                                    )}

                                    <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/60 p-3.5 cursor-pointer hover:border-slate-700 transition">
                                        <div>
                                            <p className="text-sm font-medium text-white">Do Not Disturb</p>
                                            <p className="text-xs text-slate-400">
                                                Temporarily route calls directly to the backup host even if you are on
                                                duty
                                            </p>
                                        </div>
                                        <input
                                            type="checkbox"
                                            checked={dnd}
                                            onChange={(e) => setDnd(e.target.checked)}
                                            className="h-4 w-4 rounded border-slate-700 text-blue-600 focus:ring-blue-500 focus:ring-offset-slate-900"
                                        />
                                    </label>

                                    <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/60 p-3.5 cursor-pointer hover:border-slate-700 transition">
                                        <div>
                                            <p className="text-sm font-medium text-white">
                                                SMS Notification for Missed Calls
                                            </p>
                                            <p className="text-xs text-slate-400">
                                                Receive a direct text alert when a renter misses you or leaves a
                                                voicemail
                                            </p>
                                        </div>
                                        <input
                                            type="checkbox"
                                            checked={smsNotify}
                                            onChange={(e) => setSmsNotify(e.target.checked)}
                                            className="h-4 w-4 rounded border-slate-700 text-blue-600 focus:ring-blue-500 focus:ring-offset-slate-900"
                                        />
                                    </label>
                                </div>

                                {profileError && (
                                    <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
                                        {profileError}
                                    </div>
                                )}

                                <div className="pt-3 flex justify-end">
                                    <button
                                        type="submit"
                                        disabled={isSavingProfile}
                                        className="rounded-xl bg-blue-600 px-5 py-2.5 text-xs sm:text-sm font-semibold text-white shadow-lg shadow-blue-500/20 hover:bg-blue-500 transition disabled:opacity-60"
                                    >
                                        {isSavingProfile ? "Saving changes..." : "Save Profile Settings"}
                                    </button>
                                </div>
                            </form>
                        </div>

                        {/* Sign-In Methods & Linked Accounts Card */}
                        <LinkedAuthMethodsCard
                            prefillPhone={phone}
                            onShowToast={showToast}
                            onConflictFound={(opts) => setLinkConflictModal(opts)}
                        />

                        {/* Organizations List Card */}
                        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
                            <div className="flex items-center justify-between pb-4 border-b border-slate-800">
                                <div className="flex items-center gap-2.5 text-white font-semibold">
                                    <IconBuilding className="h-5 w-5 text-blue-400" />
                                    <h2>My Organizations ({tenants.length})</h2>
                                </div>
                                <Link
                                    to="/org/new"
                                    className="flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 transition"
                                >
                                    <IconPlus className="h-3.5 w-3.5 text-blue-400" />
                                    New Org Setup
                                </Link>
                            </div>

                            <div className="mt-4 space-y-3">
                                {tenants.length === 0 ? (
                                    <p className="rounded-xl border border-dashed border-slate-800 p-8 text-center text-xs text-slate-500">
                                        You are not a member of any organization yet. Click "+ New Org" to create one or
                                        enter an invite code on the right to join.
                                    </p>
                                ) : (
                                    tenants.map((t) => {
                                        const isCurrent = t.id === currentTenant?.id;
                                        return (
                                            <div
                                                key={t.id}
                                                className={`flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 rounded-xl border p-4 transition ${
                                                    isCurrent
                                                        ? "border-blue-500/50 bg-blue-500/10 shadow-sm"
                                                        : "border-slate-800 bg-slate-950/60 hover:border-slate-700"
                                                }`}
                                            >
                                                <div className="flex items-center gap-3">
                                                    <div className="grid h-10 w-10 place-items-center rounded-xl bg-slate-800 border border-slate-700 text-sm font-bold text-white">
                                                        {t.name[0]}
                                                    </div>
                                                    <div>
                                                        <div className="flex items-center gap-2">
                                                            <p className="font-semibold text-white">{t.name}</p>
                                                            {isCurrent && (
                                                                <span className="rounded bg-blue-500 px-1.5 py-0.2 text-[10px] font-bold uppercase text-white">
                                                                    Active
                                                                </span>
                                                            )}
                                                        </div>
                                                        <div className="flex items-center gap-2 mt-0.5">
                                                            <span
                                                                className={`rounded px-2 py-0.2 text-[10px] font-bold uppercase ${ROLE_BADGE_STYLE[t.role]}`}
                                                            >
                                                                {t.role}
                                                            </span>
                                                            <span className="text-xs text-slate-500">ID: {t.id}</span>
                                                        </div>
                                                    </div>
                                                </div>

                                                <div className="flex items-center gap-2">
                                                    {!isCurrent && (
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                switchTenant(t.id);
                                                                showToast(`Switched active organization to ${t.name}`);
                                                            }}
                                                            className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 transition"
                                                        >
                                                            Switch To Org
                                                        </button>
                                                    )}
                                                    {t.role === "owner" ? (
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                setOrgToDelete({ id: t.id, name: t.name });
                                                                setDeleteConfirmName("");
                                                            }}
                                                            className="rounded-lg border border-red-500/30 px-2.5 py-1.5 text-xs text-red-400 hover:bg-red-500/10 transition"
                                                            title="Delete this organization (soft delete)"
                                                        >
                                                            Delete
                                                        </button>
                                                    ) : (
                                                        <button
                                                            type="button"
                                                            onClick={() => setOrgToLeave({ id: t.id, name: t.name })}
                                                            disabled={tenants.length <= 1}
                                                            className="rounded-lg border border-slate-700 px-2.5 py-1.5 text-xs text-red-400 hover:bg-red-500/10 transition disabled:opacity-30 disabled:pointer-events-none"
                                                            title={
                                                                tenants.length <= 1
                                                                    ? "You must belong to at least one organization."
                                                                    : "Leave this organization"
                                                            }
                                                        >
                                                            Leave
                                                        </button>
                                                    )}
                                                </div>
                                            </div>
                                        );
                                    })
                                )}
                            </div>

                            {/* Archived / Soft-Deleted Organizations Section */}
                            <div className="mt-6 pt-4 border-t border-slate-800">
                                <div className="flex items-center justify-between">
                                    <button
                                        type="button"
                                        onClick={() => setShowArchived((prev) => !prev)}
                                        className="text-xs font-semibold text-slate-400 hover:text-slate-200 flex items-center gap-1.5 transition"
                                    >
                                        <span>{showArchived ? "▼" : "▶"}</span>
                                        <span>Archived Organizations ({deletedTenants.length})</span>
                                    </button>
                                    {deletedTenants.length > 0 && (
                                        <span className="text-[11px] text-slate-500">
                                            Soft-deleted records can be recovered
                                        </span>
                                    )}
                                </div>

                                {showArchived && (
                                    <div className="mt-3 space-y-3">
                                        {deletedTenants.length === 0 ? (
                                            <p className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-xs text-slate-500">
                                                No archived organizations found.
                                            </p>
                                        ) : (
                                            deletedTenants.map((dt) => (
                                                <div
                                                    key={dt.id}
                                                    className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 rounded-xl border border-red-900/30 bg-red-950/10 p-3.5"
                                                >
                                                    <div>
                                                        <div className="flex items-center gap-2">
                                                            <p className="font-semibold text-slate-300 line-through opacity-75">
                                                                {dt.name}
                                                            </p>
                                                            <span className="rounded bg-red-500/20 px-1.5 py-0.2 text-[10px] font-bold uppercase text-red-400">
                                                                Archived
                                                            </span>
                                                        </div>
                                                        <p className="text-[11px] text-slate-500 mt-0.5">
                                                            ID: {dt.id}
                                                            {dt.deletedAt
                                                                ? ` • Deleted ${new Date(dt.deletedAt).toLocaleDateString()}`
                                                                : ""}
                                                        </p>
                                                    </div>
                                                    <button
                                                        type="button"
                                                        disabled={isRestoringId === dt.id}
                                                        onClick={() => handleRestoreOrg(dt.id, dt.name)}
                                                        className="rounded-lg bg-emerald-600/20 border border-emerald-500/40 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-600 hover:text-white transition disabled:opacity-50"
                                                    >
                                                        {isRestoringId === dt.id
                                                            ? "Restoring..."
                                                            : "Restore Org & Records"}
                                                    </button>
                                                </div>
                                            ))
                                        )}
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>

                    {/* Right Column: Join with code & Actions */}
                    <div className="space-y-6">
                        {/* Join with Invite Code Card */}
                        <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/5 p-6 shadow-xl">
                            <div className="flex items-center gap-2 text-emerald-400 font-semibold mb-2">
                                <IconShield className="h-5 w-5" />
                                <h3>Join an Organization</h3>
                            </div>
                            <p className="text-xs text-slate-400 mb-4">
                                Have an invite code from your team or facility administrator? Enter it here to join.
                            </p>

                            <form onSubmit={handleJoinOrg} className="space-y-3">
                                <div>
                                    <input
                                        type="text"
                                        required
                                        value={joinCode}
                                        onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                                        placeholder="e.g. HALL-8821"
                                        className="w-full uppercase tracking-wider rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm font-mono text-slate-100 placeholder:text-slate-600 focus:border-emerald-500 focus:outline-none"
                                    />
                                </div>
                                {joinError && <p className="text-xs text-red-400">{joinError}</p>}
                                <button
                                    type="submit"
                                    disabled={isJoining}
                                    className="w-full rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-emerald-600/20 hover:bg-emerald-500 transition disabled:opacity-60"
                                >
                                    {isJoining ? "Joining..." : "Join with Code"}
                                </button>
                            </form>
                        </div>

                        {/* Create Another Org Card */}
                        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl">
                            <h3 className="font-semibold text-white mb-1">Create Another Organization</h3>
                            <p className="text-xs text-slate-400 mb-4">
                                Need to manage a separate league, sports hall, or event space with its own dedicated
                                numbers?
                            </p>
                            <button
                                type="button"
                                onClick={() => setIsCreateModalOpen(true)}
                                className="w-full flex items-center justify-center gap-2 rounded-xl border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 hover:text-white transition"
                            >
                                <IconPlus className="h-4 w-4 text-blue-400" />
                                Register New Organization
                            </button>
                        </div>
                    </div>
                </div>
            </main>

            {/* Modal: Create Organization */}
            {isCreateModalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
                    <form
                        onSubmit={handleCreateNewOrg}
                        className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-2xl space-y-4"
                    >
                        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                            <h3 className="text-lg font-bold text-white">Create New Organization</h3>
                            <button
                                type="button"
                                onClick={() => setIsCreateModalOpen(false)}
                                className="text-slate-400 hover:text-white"
                            >
                                ✕
                            </button>
                        </div>

                        <div>
                            <label className="block text-xs font-medium text-slate-300">Organization Name</label>
                            <input
                                type="text"
                                required
                                value={newOrgName}
                                onChange={(e) => setNewOrgName(e.target.value)}
                                placeholder="e.g. North End Gymnasium"
                                className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                            />
                        </div>

                        <div>
                            <label className="block text-xs font-medium text-slate-300">
                                Primary Phone Number (Optional)
                            </label>
                            <input
                                type="tel"
                                value={newOrgPhone}
                                onChange={(e) => setNewOrgPhone(e.target.value)}
                                placeholder="+19789972789"
                                className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                            />
                        </div>

                        <div className="flex justify-end gap-3 pt-3 border-t border-slate-800">
                            <button
                                type="button"
                                onClick={() => setIsCreateModalOpen(false)}
                                className="rounded-xl px-4 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800"
                            >
                                Cancel
                            </button>
                            <button
                                type="submit"
                                disabled={isCreatingOrg}
                                className="rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition shadow disabled:opacity-60"
                            >
                                {isCreatingOrg ? "Creating..." : "Create Organization"}
                            </button>
                        </div>
                    </form>
                </div>
            )}

            {/* Modal: Confirm Leave Organization */}
            {orgToLeave && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
                    <div className="w-full max-w-sm rounded-2xl border border-red-500/30 bg-slate-900 p-6 shadow-2xl space-y-4">
                        <h3 className="text-lg font-bold text-white">Leave Organization?</h3>
                        <p className="text-xs text-slate-400">
                            Are you sure you want to remove yourself from{" "}
                            <span className="font-semibold text-white">{orgToLeave.name}</span>? You will lose access to
                            this organization's numbers and events unless reinvited.
                        </p>
                        <div className="flex justify-end gap-3 pt-3">
                            <button
                                type="button"
                                onClick={() => setOrgToLeave(null)}
                                className="rounded-xl px-4 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                onClick={confirmLeaveOrg}
                                className="rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-500 transition shadow"
                            >
                                Leave Org
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Modal: Confirm Delete Organization */}
            {orgToDelete && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
                    <div className="w-full max-w-md rounded-2xl border border-red-500/30 bg-slate-900 p-6 shadow-2xl space-y-4">
                        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                            <h3 className="text-lg font-bold text-red-400 flex items-center gap-2">
                                <IconTrash className="h-5 w-5" />
                                Delete Organization
                            </h3>
                            <button
                                type="button"
                                onClick={() => setOrgToDelete(null)}
                                className="text-slate-400 hover:text-white"
                            >
                                ✕
                            </button>
                        </div>

                        <p className="text-sm text-slate-300">
                            Are you sure you want to delete{" "}
                            <span className="font-bold text-white">{orgToDelete.name}</span>?
                        </p>

                        <div className="rounded-xl bg-red-500/10 border border-red-500/20 p-3 text-xs text-red-300 space-y-1">
                            <p className="font-medium">• Inbound calls and texts will no longer route to members.</p>
                            <p>
                                • All phone numbers, scheduled events, member accesses, and call records will be
                                deactivated.
                            </p>
                            <p className="text-slate-300 font-semibold">
                                • All records are preserved in a soft-deleted state and can be restored at any time.
                            </p>
                        </div>

                        <div>
                            <label className="block text-xs font-medium text-slate-300 mb-1">
                                Please type{" "}
                                <span className="font-mono text-white select-all font-semibold">
                                    "{orgToDelete.name}"
                                </span>{" "}
                                to confirm:
                            </label>
                            <input
                                type="text"
                                value={deleteConfirmName}
                                onChange={(e) => setDeleteConfirmName(e.target.value)}
                                placeholder={orgToDelete.name}
                                className="block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600 focus:border-red-500 focus:outline-none"
                            />
                        </div>

                        <div className="flex justify-end gap-3 pt-3 border-t border-slate-800">
                            <button
                                type="button"
                                onClick={() => setOrgToDelete(null)}
                                className="rounded-xl px-4 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                disabled={deleteConfirmName.trim() !== orgToDelete.name || isDeletingOrg}
                                onClick={handleSoftDeleteOrg}
                                className="rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-500 transition shadow disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                                {isDeletingOrg ? "Deleting..." : "Confirm Soft Delete"}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {user && linkConflictModal && (
                <AccountLinkModal
                    isOpen={true}
                    title={linkConflictModal.title}
                    description={linkConflictModal.description}
                    conflict={linkConflictModal.conflict}
                    currentUser={user}
                    preferKeep="auto"
                    onSuccess={async () => {
                        setLinkConflictModal(null);
                        setProfileError(null);
                        await refreshAuthUser();
                        showToast("Accounts verified and linked together!");
                    }}
                    onCancel={async () => {
                        setLinkConflictModal(null);
                    }}
                />
            )}

            {/* Toast Feedback */}
            {toastMessage && (
                <div className="fixed bottom-6 right-6 z-50 flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-900 px-4 py-3 text-sm text-white shadow-2xl animate-fade-in">
                    <IconCheckCircle className="h-5 w-5 text-green-400" />
                    <span>{toastMessage}</span>
                </div>
            )}
        </>
    );
}
