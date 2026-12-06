import { useState, useRef, useEffect, useLayoutEffect, useCallback, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useApp } from "../context/AppContext";
import { useWebRTCCall } from "../context/WebRTCCallContext";
import {
    IconAddressBook,
    IconBell,
    IconBuilding,
    IconCog,
    IconComputer,
    IconFileText,
    IconMicrophone,
    IconPhone,
    IconPictureInPicture,
    IconPlus,
    IconUsers,
    IconCalendar,
    IconUser
} from "./Icons";
import { signOut } from "firebase/auth";
import { auth } from "../firebase";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

type NavItemConfig = {
    to: string;
    label: string;
    renderIcon: () => ReactNode;
    renderBadge?: () => ReactNode;
};

export default function Navbar() {
    const {
        user,
        currentTenant,
        tenants,
        switchTenant,
        userProfile,
        toggleWebCalls,
        unreadSmsCount,
        idlePermission,
        notificationPermission,
        micPermission,
        presenceMode,
        requestWebCallPermissions
    } = useApp();
    const { isPipSupported, isPipOpen, toggleCallPip } = useWebRTCCall();
    const location = useLocation();
    const navigate = useNavigate();
    const [isOrgMenuOpen, setIsOrgMenuOpen] = useState(false);
    const [isUserMenuOpen, setIsUserMenuOpen] = useState(false);
    const [isExtrasMenuOpen, setIsExtrasMenuOpen] = useState(false);
    const [isWebCallsMenuOpen, setIsWebCallsMenuOpen] = useState(false);

    const orgMenuRef = useRef<HTMLDivElement>(null);
    const userMenuRef = useRef<HTMLDivElement>(null);
    const extrasMenuRef = useRef<HTMLDivElement>(null);
    const webCallsMenuRef = useRef<HTMLDivElement>(null);
    const navContainerRef = useRef<HTMLElement>(null);
    const measureRowRef = useRef<HTMLDivElement>(null);
    const measureExtrasBtnRef = useRef<HTMLDivElement>(null);

    const navItems: NavItemConfig[] = [
        {
            to: "/events",
            label: "Events",
            renderIcon: () => <IconCalendar className="h-4 w-4 shrink-0" />
        },
        {
            to: "/calls",
            label: "Call History",
            renderIcon: () => <IconPhone className="h-4 w-4 shrink-0" />
        },
        {
            to: "/texts",
            label: "SMS Inbox",
            renderIcon: () => (
                <span className="relative shrink-0">
                    <IconBell className="h-4 w-4" />
                    {unreadSmsCount > 0 && (
                        <span className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-blue-500 ring-2 ring-slate-950" />
                    )}
                </span>
            ),
            renderBadge: () =>
                unreadSmsCount > 0 ? (
                    <span className="ml-0.5 inline-flex items-center justify-center rounded-full bg-blue-600 px-1.5 py-0.5 text-[10px] font-bold leading-none text-white shadow-sm shadow-blue-500/40">
                        {unreadSmsCount > 99 ? "99+" : unreadSmsCount}
                    </span>
                ) : null
        },
        {
            to: "/org/users",
            label: "Team Members",
            renderIcon: () => <IconUsers className="h-4 w-4 shrink-0" />
        },
        {
            to: "/contacts",
            label: "Contacts",
            renderIcon: () => <IconAddressBook className="h-4 w-4 shrink-0" />
        },
        {
            to: "/org/settings",
            label: "Organization Settings",
            renderIcon: () => <IconCog className="h-4 w-4 shrink-0" />
        }
    ];

    const [visibleCount, setVisibleCount] = useState<number>(navItems.length);

    const recalculateOverflow = useCallback(() => {
        const navEl = navContainerRef.current;
        const measureEl = measureRowRef.current;
        if (!navEl || !measureEl) return;

        const availableWidth = navEl.clientWidth;
        if (availableWidth <= 0) return;

        const itemNodes = Array.from(measureEl.querySelectorAll<HTMLElement>("[data-nav-measure]"));
        if (itemNodes.length === 0) return;

        const gapPx = 4; // matches gap-1 (0.25rem)
        const itemWidths = itemNodes.map((node) => Math.ceil(node.getBoundingClientRect().width));
        const totalAllWidth = itemWidths.reduce((sum, w) => sum + w, 0) + Math.max(0, itemWidths.length - 1) * gapPx;

        if (totalAllWidth <= availableWidth) {
            setVisibleCount((prev) => (prev === itemWidths.length ? prev : itemWidths.length));
            return;
        }

        const extrasWidth = measureExtrasBtnRef.current
            ? Math.ceil(measureExtrasBtnRef.current.getBoundingClientRect().width)
            : 96;

        let used = 0;
        let nextVisible = 0;
        for (let i = 0; i < itemWidths.length; i++) {
            const widthWithGap = itemWidths[i] + (i > 0 ? gapPx : 0);
            const neededWithExtras = used + widthWithGap + gapPx + extrasWidth;
            if (neededWithExtras <= availableWidth) {
                used += widthWithGap;
                nextVisible = i + 1;
            } else {
                break;
            }
        }

        setVisibleCount((prev) => (prev === nextVisible ? prev : nextVisible));
    }, []);

    useIsomorphicLayoutEffect(() => {
        if (!user) return;
        recalculateOverflow();

        const navEl = navContainerRef.current;
        if (!navEl || typeof ResizeObserver === "undefined") return;

        const observer = new ResizeObserver(() => {
            recalculateOverflow();
        });
        observer.observe(navEl);
        if (navEl.parentElement) {
            observer.observe(navEl.parentElement);
        }

        return () => observer.disconnect();
    }, [
        user,
        recalculateOverflow,
        unreadSmsCount,
        currentTenant?.name,
        userProfile.enableWebCalls,
        userProfile.webStatus,
        idlePermission,
        notificationPermission
    ]);

    // Close extras dropdown automatically if all items become visible
    useEffect(() => {
        if (visibleCount >= navItems.length) {
            setIsExtrasMenuOpen(false);
        }
    }, [visibleCount, navItems.length]);

    // Close dropdowns on outside click
    useEffect(() => {
        function handleClickOutside(e: MouseEvent) {
            if (orgMenuRef.current && !orgMenuRef.current.contains(e.target as Node)) {
                setIsOrgMenuOpen(false);
            }
            if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
                setIsUserMenuOpen(false);
            }
            if (extrasMenuRef.current && !extrasMenuRef.current.contains(e.target as Node)) {
                setIsExtrasMenuOpen(false);
            }
            if (webCallsMenuRef.current && !webCallsMenuRef.current.contains(e.target as Node)) {
                setIsWebCallsMenuOpen(false);
            }
        }
        document.addEventListener("mousedown", handleClickOutside);
        return () => document.removeEventListener("mousedown", handleClickOutside);
    }, []);

    async function handleSignOut() {
        try {
            await signOut(auth);
            setIsUserMenuOpen(false);
            navigate("/login");
        } catch (err) {
            console.error("Sign out error", err);
        }
    }

    const isActive = (path: string) => {
        if (path === "/events" && location.pathname === "/events") return true;
        if (path === "/calls" && location.pathname.startsWith("/calls")) return true;
        if (path === "/texts" && location.pathname.startsWith("/texts")) return true;
        if (path === "/contacts" && location.pathname.startsWith("/contacts")) return true;
        if (path === "/org/users" && location.pathname.startsWith("/org/users")) return true;
        if (path === "/org/settings" && location.pathname.startsWith("/org/settings")) return true;
        if (path === "/account" && location.pathname.startsWith("/account")) return true;
        return false;
    };

    const linkClasses = (path: string) =>
        `flex items-center gap-2 whitespace-nowrap shrink-0 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
            isActive(path)
                ? "bg-blue-600/15 text-blue-400 font-semibold border border-blue-500/20"
                : "text-slate-300 hover:bg-slate-800/80 hover:text-white"
        }`;

    const visibleNavItems = navItems.slice(0, visibleCount);
    const overflowNavItems = navItems.slice(visibleCount);
    const hasActiveOverflow = overflowNavItems.some((item) => isActive(item.to));
    const hasUnreadInOverflow = overflowNavItems.some((item) => item.to === "/texts") && unreadSmsCount > 0;

    const displayName = user?.displayName || userProfile.displayName || "User";
    const initials =
        displayName
            .split(" ")
            .map((n: string) => n[0])
            .join("")
            .toUpperCase()
            .slice(0, 2) || "PL";

    return (
        <header className="sticky top-0 z-40 border-b border-slate-800 bg-slate-950/90 backdrop-blur-md">
            <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
                {/* Brand & Main Links */}
                <div className="flex min-w-0 flex-1 items-center gap-5">
                    <Link
                        to="/"
                        className="flex shrink-0 items-center gap-2.5 whitespace-nowrap text-lg font-bold tracking-tight text-white"
                    >
                        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-linear-to-tr from-blue-600 to-indigo-500 text-sm font-black text-white shadow-md shadow-blue-500/20">
                            P
                        </span>
                        <span className="bg-linear-to-r from-white via-slate-100 to-slate-300 bg-clip-text text-transparent">
                            PartyLine
                        </span>
                    </Link>

                    {/* Desktop Navigation with automatic Extras overflow */}
                    {user && (
                        <nav
                            ref={navContainerRef}
                            className="relative hidden min-w-0 flex-1 items-center gap-1 md:flex"
                        >
                            {/* Hidden measurement strip for accurate responsive overflow detection */}
                            <div
                                ref={measureRowRef}
                                aria-hidden="true"
                                className="pointer-events-none invisible absolute left-0 top-0 flex items-center gap-1"
                            >
                                {navItems.map((item) => (
                                    <div key={item.to} data-nav-measure={item.to} className={linkClasses(item.to)}>
                                        {item.renderIcon()}
                                        <span>{item.label}</span>
                                        {item.renderBadge?.()}
                                    </div>
                                ))}
                                <div
                                    ref={measureExtrasBtnRef}
                                    className="flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg px-3 py-2 text-sm font-medium border border-transparent"
                                >
                                    <span>More</span>
                                    {unreadSmsCount > 0 && (
                                        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px]">
                                            {unreadSmsCount > 99 ? "99+" : unreadSmsCount}
                                        </span>
                                    )}
                                    <span className="h-3.5 w-3.5" />
                                </div>
                            </div>

                            {visibleNavItems.map((item) => (
                                <Link key={item.to} to={item.to} className={linkClasses(item.to)}>
                                    {item.renderIcon()}
                                    <span>{item.label}</span>
                                    {item.renderBadge?.()}
                                </Link>
                            ))}

                            {overflowNavItems.length > 0 && (
                                <div className="relative shrink-0" ref={extrasMenuRef}>
                                    <button
                                        type="button"
                                        onClick={() => setIsExtrasMenuOpen((prev) => !prev)}
                                        aria-expanded={isExtrasMenuOpen}
                                        className={`flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-lg px-3 py-2 text-sm font-medium transition-colors cursor-pointer ${
                                            hasActiveOverflow || isExtrasMenuOpen
                                                ? "bg-blue-600/15 text-blue-400 font-semibold border border-blue-500/20"
                                                : "text-slate-300 hover:bg-slate-800/80 hover:text-white border border-transparent"
                                        }`}
                                    >
                                        <span>More</span>
                                        {hasUnreadInOverflow && (
                                            <span className="inline-flex items-center justify-center rounded-full bg-blue-600 px-1.5 py-0.5 text-[10px] font-bold leading-none text-white">
                                                {unreadSmsCount > 99 ? "99+" : unreadSmsCount}
                                            </span>
                                        )}
                                        <svg
                                            className={`h-3.5 w-3.5 text-slate-400 transition-transform ${
                                                isExtrasMenuOpen ? "rotate-180" : ""
                                            }`}
                                            fill="none"
                                            viewBox="0 0 24 24"
                                            stroke="currentColor"
                                        >
                                            <path
                                                strokeLinecap="round"
                                                strokeLinejoin="round"
                                                strokeWidth={2}
                                                d="M19 9l-7 7-7-7"
                                            />
                                        </svg>
                                    </button>

                                    {isExtrasMenuOpen && (
                                        <div className="absolute left-0 mt-2 w-52 origin-top-left rounded-xl border border-slate-800 bg-slate-900 p-1.5 shadow-2xl ring-1 ring-black/50 z-50 space-y-0.5">
                                            {overflowNavItems.map((item) => (
                                                <Link
                                                    key={item.to}
                                                    to={item.to}
                                                    onClick={() => setIsExtrasMenuOpen(false)}
                                                    className={`flex items-center justify-between gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-xs font-medium transition ${
                                                        isActive(item.to)
                                                            ? "bg-blue-600/20 text-blue-300 font-semibold"
                                                            : "text-slate-300 hover:bg-slate-800 hover:text-white"
                                                    }`}
                                                >
                                                    <span className="flex items-center gap-2">
                                                        {item.renderIcon()}
                                                        <span>{item.label}</span>
                                                    </span>
                                                    {item.renderBadge?.()}
                                                </Link>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}
                        </nav>
                    )}
                </div>

                {/* Right controls: Org Switcher & User Menu or Auth Buttons */}
                {user ? (
                    <div className="flex shrink-0 items-center gap-3">
                        {/* Org Switcher */}
                        {currentTenant ? (
                            <div className="relative shrink-0" ref={orgMenuRef}>
                                <button
                                    type="button"
                                    onClick={() => setIsOrgMenuOpen((prev) => !prev)}
                                    className="flex items-center gap-2 whitespace-nowrap rounded-xl border border-slate-800 bg-slate-900/80 px-3 py-1.5 text-xs sm:text-sm font-medium text-slate-200 transition hover:border-slate-700 hover:bg-slate-800"
                                >
                                    <IconBuilding className="h-4 w-4 shrink-0 text-blue-400" />
                                    <span className="max-w-30 truncate sm:max-w-40">{currentTenant.name}</span>
                                    <span className="rounded bg-blue-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-blue-300">
                                        {currentTenant.userRole}
                                    </span>
                                    <svg
                                        className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform ${isOrgMenuOpen ? "rotate-180" : ""}`}
                                        fill="none"
                                        viewBox="0 0 24 24"
                                        stroke="currentColor"
                                    >
                                        <path
                                            strokeLinecap="round"
                                            strokeLinejoin="round"
                                            strokeWidth={2}
                                            d="M19 9l-7 7-7-7"
                                        />
                                    </svg>
                                </button>

                                {/* Org Switcher Dropdown */}
                                {isOrgMenuOpen && (
                                    <div className="absolute right-0 mt-2 w-64 origin-top-right rounded-xl border border-slate-800 bg-slate-900 p-2 shadow-2xl ring-1 ring-black/50 z-50">
                                        <p className="px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                                            Switch Organization
                                        </p>
                                        <div className="space-y-1">
                                            {tenants.map((t) => (
                                                <button
                                                    key={t.id}
                                                    type="button"
                                                    onClick={() => {
                                                        switchTenant(t.id);
                                                        setIsOrgMenuOpen(false);
                                                    }}
                                                    className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs transition ${
                                                        t.id === currentTenant.id
                                                            ? "bg-blue-600/20 text-blue-300 font-medium"
                                                            : "text-slate-300 hover:bg-slate-800 hover:text-white"
                                                    }`}
                                                >
                                                    <span className="truncate">{t.name}</span>
                                                    <span className="text-[10px] uppercase text-slate-500">
                                                        {t.role}
                                                    </span>
                                                </button>
                                            ))}
                                        </div>
                                        <div className="mt-2 border-t border-slate-800 pt-2">
                                            <Link
                                                to="/org/new"
                                                onClick={() => setIsOrgMenuOpen(false)}
                                                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs text-blue-400 hover:bg-blue-600/10 font-medium"
                                            >
                                                <IconPlus className="h-3.5 w-3.5" />
                                                New Organization Setup
                                            </Link>
                                        </div>
                                    </div>
                                )}
                            </div>
                        ) : (
                            <Link
                                to="/org/new"
                                className="flex items-center gap-1.5 whitespace-nowrap rounded-xl border border-dashed border-slate-700 bg-slate-900/50 px-3 py-1.5 text-xs font-medium text-slate-300 hover:border-slate-500 hover:text-white transition"
                            >
                                <IconPlus className="h-3.5 w-3.5 shrink-0 text-blue-400" />
                                <span>Create or Join Org</span>
                            </Link>
                        )}

                        {/* Global Web Calls status & background permissions popover */}
                        <div className="relative hidden sm:block shrink-0" ref={webCallsMenuRef}>
                            <button
                                type="button"
                                onClick={() => setIsWebCallsMenuOpen((prev) => !prev)}
                                aria-expanded={isWebCallsMenuOpen}
                                className={`flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full px-2.5 py-1 text-xs font-medium border transition cursor-pointer ${
                                    userProfile.enableWebCalls !== false
                                        ? userProfile.webStatus === "idle"
                                            ? "border-amber-500/30 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20"
                                            : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20"
                                        : "border-slate-700 bg-slate-900/60 text-slate-400 hover:bg-slate-800"
                                }`}
                                title={
                                    userProfile.enableWebCalls !== false
                                        ? userProfile.webStatus === "idle"
                                            ? "Web Calls Enabled (Idle — Calls ring cell phone first). Click for controls & permissions."
                                            : "Web Calls Enabled (Active in background). Click for controls & permissions."
                                        : "Web Calls Disabled (All calls route to cell phone). Click to enable."
                                }
                            >
                                <span
                                    className={`h-2 w-2 shrink-0 rounded-full ${
                                        userProfile.enableWebCalls !== false
                                            ? userProfile.webStatus === "idle"
                                                ? "bg-amber-400 animate-pulse"
                                                : "bg-emerald-400 animate-pulse"
                                            : "bg-slate-500"
                                    }`}
                                />
                                <span className="inline-grid place-items-center">
                                    <span
                                        className={`col-start-1 row-start-1 ${
                                            userProfile.enableWebCalls !== false && userProfile.webStatus === "idle"
                                                ? ""
                                                : "invisible"
                                        }`}
                                        aria-hidden={
                                            !(userProfile.enableWebCalls !== false && userProfile.webStatus === "idle")
                                        }
                                    >
                                        Idle: Cell First
                                    </span>
                                    <span
                                        className={`col-start-1 row-start-1 ${
                                            userProfile.enableWebCalls !== false && userProfile.webStatus !== "idle"
                                                ? ""
                                                : "invisible"
                                        }`}
                                        aria-hidden={
                                            !(userProfile.enableWebCalls !== false && userProfile.webStatus !== "idle")
                                        }
                                    >
                                        Web Calls: On
                                    </span>
                                    <span
                                        className={`col-start-1 row-start-1 ${
                                            userProfile.enableWebCalls === false ? "" : "invisible"
                                        }`}
                                        aria-hidden={userProfile.enableWebCalls !== false}
                                    >
                                        Calls: Cell Only
                                    </span>
                                </span>
                                {userProfile.enableWebCalls !== false &&
                                    (idlePermission === "prompt" || notificationPermission === "default") && (
                                        <span
                                            className="ml-0.5 h-1.5 w-1.5 rounded-full bg-blue-400"
                                            title="Background permissions available"
                                        />
                                    )}
                            </button>

                            {isWebCallsMenuOpen && (
                                <div className="absolute right-0 mt-2 w-80 origin-top-right rounded-2xl border border-slate-800 bg-slate-900 p-3 shadow-2xl ring-1 ring-black/50 z-50 space-y-3">
                                    <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-slate-800">
                                        <div>
                                            <p className="text-xs font-semibold text-white">Receive Web Calls</p>
                                            <p className="text-[11px] text-slate-400">
                                                {userProfile.enableWebCalls === false
                                                    ? "Off: Always rings cell phone"
                                                    : userProfile.webStatus === "idle"
                                                      ? "Idle (computer away/locked)"
                                                      : presenceMode === "computer_idle_detector"
                                                        ? "Active at computer (background OK)"
                                                        : "Active while tab is open"}
                                            </p>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() => void toggleWebCalls()}
                                            aria-label="Toggle Receive Web Calls"
                                            className={`w-9 h-5 flex items-center rounded-full p-0.5 transition-colors cursor-pointer ${
                                                userProfile.enableWebCalls !== false
                                                    ? "bg-emerald-600 justify-end"
                                                    : "bg-slate-700 justify-start"
                                            }`}
                                        >
                                            <div className="bg-white w-4 h-4 rounded-full shadow-md" />
                                        </button>
                                    </div>

                                    {userProfile.enableWebCalls !== false && (
                                        <>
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
                                                    className="w-full rounded-xl bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition shadow-sm shadow-blue-600/30"
                                                >
                                                    Enable Background Call Permissions
                                                </button>
                                            )}

                                            <div className="space-y-1.5 text-xs">
                                                <div className="flex items-center justify-between rounded-lg bg-slate-950/60 px-2.5 py-1.5">
                                                    <span className="flex items-center gap-2 text-slate-300">
                                                        <IconComputer className="h-3.5 w-3.5 text-slate-400" />
                                                        Computer Activity
                                                    </span>
                                                    {idlePermission === "granted" ? (
                                                        <span className="text-[11px] font-semibold text-emerald-400">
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
                                                            className="text-[11px] font-semibold text-blue-400 hover:text-blue-300"
                                                        >
                                                            Enable
                                                        </button>
                                                    ) : idlePermission === "denied" ? (
                                                        <span className="text-[11px] text-rose-400">Blocked</span>
                                                    ) : (
                                                        <span className="text-[11px] text-slate-400">Bg Active</span>
                                                    )}
                                                </div>

                                                <div className="flex items-center justify-between rounded-lg bg-slate-950/60 px-2.5 py-1.5">
                                                    <span className="flex items-center gap-2 text-slate-300">
                                                        <IconBell className="h-3.5 w-3.5 text-slate-400" />
                                                        Desktop Alerts
                                                    </span>
                                                    {notificationPermission === "granted" ? (
                                                        <span className="text-[11px] font-semibold text-emerald-400">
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
                                                            className="text-[11px] font-semibold text-blue-400 hover:text-blue-300"
                                                        >
                                                            Enable
                                                        </button>
                                                    ) : notificationPermission === "denied" ? (
                                                        <span className="text-[11px] text-rose-400">Blocked</span>
                                                    ) : (
                                                        <span className="text-[11px] text-slate-500">Unsupported</span>
                                                    )}
                                                </div>

                                                <div className="flex items-center justify-between rounded-lg bg-slate-950/60 px-2.5 py-1.5">
                                                    <span className="flex items-center gap-2 text-slate-300">
                                                        <IconMicrophone className="h-3.5 w-3.5 text-slate-400" />
                                                        Microphone
                                                    </span>
                                                    {micPermission === "granted" ? (
                                                        <span className="text-[11px] font-semibold text-emerald-400">
                                                            Ready
                                                        </span>
                                                    ) : micPermission === "denied" ? (
                                                        <span className="text-[11px] text-rose-400">Blocked</span>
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
                                                            className="text-[11px] font-semibold text-blue-400 hover:text-blue-300"
                                                        >
                                                            Enable
                                                        </button>
                                                    )}
                                                </div>
                                            </div>

                                            {isPipSupported && (
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        void toggleCallPip();
                                                        setIsWebCallsMenuOpen(false);
                                                    }}
                                                    className="flex w-full items-center justify-center gap-2 rounded-xl border border-slate-700 bg-slate-800/80 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 hover:text-white transition"
                                                >
                                                    <IconPictureInPicture className="h-3.5 w-3.5 text-blue-400" />
                                                    {isPipOpen
                                                        ? "Close Floating Call Monitor"
                                                        : "Float Over Other Apps (PiP)"}
                                                </button>
                                            )}
                                        </>
                                    )}
                                </div>
                            )}
                        </div>

                        {/* User profile dropdown */}
                        <div className="relative shrink-0" ref={userMenuRef}>
                            <button
                                type="button"
                                onClick={() => setIsUserMenuOpen((prev) => !prev)}
                                className="flex items-center gap-2 rounded-full border border-slate-700 bg-slate-800 p-1 text-slate-200 transition hover:border-slate-500 hover:ring-2 hover:ring-blue-500/30"
                                title={displayName}
                            >
                                <span className="grid h-7 w-7 place-items-center rounded-full bg-linear-to-tr from-blue-600 to-indigo-500 text-xs font-bold text-white shadow-sm">
                                    {initials}
                                </span>
                            </button>

                            {isUserMenuOpen && (
                                <div className="absolute right-0 mt-2 w-64 origin-top-right rounded-xl border border-slate-800 bg-slate-900 p-2 shadow-2xl ring-1 ring-black/50 z-50">
                                    <div className="border-b border-slate-800 px-3 py-2">
                                        <p className="text-sm font-semibold text-white truncate">{displayName}</p>
                                        <p className="text-xs text-slate-400 truncate">
                                            {user?.email || userProfile.email}
                                        </p>
                                    </div>
                                    <div className="border-b border-slate-800 p-1.5">
                                        <button
                                            type="button"
                                            onClick={() => toggleWebCalls()}
                                            className="flex w-full items-center justify-between rounded-lg p-2 text-left hover:bg-slate-800 transition"
                                        >
                                            <div>
                                                <p className="text-xs font-semibold text-white">Receive Web Calls</p>
                                                <p className="text-[10px] text-slate-400">
                                                    {userProfile.enableWebCalls !== false
                                                        ? userProfile.webStatus === "idle"
                                                            ? "Idle (away — rings cell phone first)"
                                                            : "Active (works in background tabs)"
                                                        : "Off: Always rings cell phone"}
                                                </p>
                                            </div>
                                            <div
                                                className={`w-8 h-4 flex items-center rounded-full p-0.5 transition-colors ${
                                                    userProfile.enableWebCalls !== false
                                                        ? "bg-blue-600 justify-end"
                                                        : "bg-slate-700 justify-start"
                                                }`}
                                            >
                                                <div className="bg-white w-3 h-3 rounded-full shadow-md" />
                                            </div>
                                        </button>
                                    </div>
                                    <div className="py-1">
                                        <Link
                                            to="/account"
                                            onClick={() => setIsUserMenuOpen(false)}
                                            className="flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
                                        >
                                            <IconUser className="h-4 w-4 text-slate-400" />
                                            Account Settings
                                        </Link>
                                        <Link
                                            to="/org/new"
                                            onClick={() => setIsUserMenuOpen(false)}
                                            className="flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
                                        >
                                            <IconBuilding className="h-4 w-4 text-blue-400" />
                                            New Organization Setup
                                        </Link>
                                        <Link
                                            to="/org/users"
                                            onClick={() => setIsUserMenuOpen(false)}
                                            className="flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white md:hidden"
                                        >
                                            <IconUsers className="h-4 w-4 text-slate-400" />
                                            Team Members
                                        </Link>
                                        <Link
                                            to="/contacts"
                                            onClick={() => setIsUserMenuOpen(false)}
                                            className="flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white md:hidden"
                                        >
                                            <IconAddressBook className="h-4 w-4 text-slate-400" />
                                            Contacts
                                        </Link>
                                        <Link
                                            to="/org/settings"
                                            onClick={() => setIsUserMenuOpen(false)}
                                            className="flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white md:hidden"
                                        >
                                            <IconCog className="h-4 w-4 text-slate-400" />
                                            Organization Settings
                                        </Link>
                                        <Link
                                            to="/events"
                                            onClick={() => setIsUserMenuOpen(false)}
                                            className="flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white md:hidden"
                                        >
                                            <IconCalendar className="h-4 w-4 text-slate-400" />
                                            Events Schedule
                                        </Link>
                                        <Link
                                            to="/admin/debug"
                                            onClick={() => setIsUserMenuOpen(false)}
                                            className="flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
                                        >
                                            <IconPhone className="h-4 w-4 text-slate-400" />
                                            System Debug
                                        </Link>
                                        <Link
                                            to="/admin/audit"
                                            onClick={() => setIsUserMenuOpen(false)}
                                            className="flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
                                        >
                                            <IconFileText className="h-4 w-4 text-slate-400" />
                                            Audit Logs
                                        </Link>
                                    </div>
                                    <div className="border-t border-slate-800 pt-1">
                                        <button
                                            type="button"
                                            onClick={handleSignOut}
                                            className="w-full text-left rounded-lg px-3 py-2 text-xs font-medium text-red-400 hover:bg-red-500/10"
                                        >
                                            Sign out
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                ) : (
                    <div className="flex shrink-0 items-center gap-2">
                        <Link
                            to="/login"
                            className="whitespace-nowrap rounded-xl px-3.5 py-1.5 text-xs sm:text-sm font-medium text-slate-300 hover:text-white hover:bg-slate-800/60 transition"
                        >
                            Log in
                        </Link>
                        <Link
                            to="/signup"
                            className="whitespace-nowrap rounded-xl bg-blue-600 px-3.5 py-1.5 text-xs sm:text-sm font-semibold text-white shadow-sm shadow-blue-600/30 hover:bg-blue-500 transition"
                        >
                            Sign up
                        </Link>
                    </div>
                )}
            </div>

            {/* Mobile Navigation bar */}
            {user && (
                <div className="flex border-t border-slate-800/80 px-2 py-2 md:hidden items-center justify-around gap-1 overflow-x-auto bg-slate-950">
                    <Link to="/events" className={linkClasses("/events")}>
                        <IconCalendar className="h-4 w-4 shrink-0" />
                        <span className="text-xs">Events</span>
                    </Link>
                    <Link to="/calls" className={linkClasses("/calls")}>
                        <IconPhone className="h-4 w-4 shrink-0" />
                        <span className="text-xs">Calls</span>
                    </Link>
                    <Link to="/texts" className={linkClasses("/texts")}>
                        <span className="relative shrink-0">
                            <IconBell className="h-4 w-4" />
                            {unreadSmsCount > 0 && (
                                <span className="absolute -right-1.5 -top-1.5 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-blue-600 px-1 text-[9px] font-bold leading-none text-white ring-2 ring-slate-950">
                                    {unreadSmsCount > 99 ? "99+" : unreadSmsCount}
                                </span>
                            )}
                        </span>
                        <span className="text-xs">SMS</span>
                    </Link>
                    <Link to="/org/users" className={linkClasses("/org/users")}>
                        <IconUsers className="h-4 w-4 shrink-0" />
                        <span className="text-xs">Team</span>
                    </Link>
                    <Link to="/contacts" className={linkClasses("/contacts")}>
                        <IconAddressBook className="h-4 w-4 shrink-0" />
                        <span className="text-xs">Contacts</span>
                    </Link>
                    <Link to="/org/settings" className={linkClasses("/org/settings")}>
                        <IconCog className="h-4 w-4 shrink-0" />
                        <span className="text-xs">Settings</span>
                    </Link>
                </div>
            )}
        </header>
    );
}
