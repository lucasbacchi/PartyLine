import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { onAuthStateChanged, signOut as fbSignOut, updateProfile, type User } from "firebase/auth";
import { doc, onSnapshot, updateDoc } from "firebase/firestore";
import { auth, db } from "../firebase";
import { patchCurrentUserProfile, reconcileAuthSession } from "../utils/userAuthApi";
import {
    isDocumentPipSupported,
    isIdleDetectionSupported,
    queryIdleDetectionPermission,
    queryMicPermission,
    queryNotificationPermission,
    requestIdleDetectionPermission,
    requestMicPermission,
    requestNotificationPermission,
    type IdlePermissionState,
    type MicPermissionState,
    type NotificationPermissionState
} from "../utils/webCallPermissions";

export type UserProfile = {
    displayName: string;
    email: string;
    phoneNumber: string;
    doNotDisturb: boolean;
    notifySmsOnMissedCalls: boolean;
    enableWebCalls: boolean;
    webStatus: "active" | "idle" | "offline";
};

export type PresenceMode = "computer_idle_detector" | "background_active" | "disabled";

type PermissionRequestOptions = {
    idle?: boolean;
    notifications?: boolean;
    microphone?: boolean;
};

type UserContextType = {
    user: User | null;
    userProfile: UserProfile;
    linkedProviders: string[];
    isAuthLoading: boolean;
    idlePermission: IdlePermissionState;
    notificationPermission: NotificationPermissionState;
    micPermission: MicPermissionState;
    isComputerActivitySupported: boolean;
    isPipSupported: boolean;
    presenceMode: PresenceMode;
    requestWebCallPermissions: (opts?: PermissionRequestOptions) => Promise<{
        idle: IdlePermissionState;
        notifications: NotificationPermissionState;
        microphone: MicPermissionState;
    }>;
    refreshWebCallPermissions: () => Promise<void>;
    updateUserProfile: (profile: Partial<UserProfile>) => Promise<void>;
    toggleWebCalls: () => Promise<void>;
    refreshAuthUser: () => Promise<User | null>;
    setAuthFlowActive: (active: boolean) => void;
    signOut: () => Promise<void>;
};

const EMPTY_PROFILE: UserProfile = {
    displayName: "",
    email: "",
    phoneNumber: "",
    doNotDisturb: false,
    notifySmsOnMissedCalls: true,
    enableWebCalls: true,
    webStatus: "offline"
};

const UserContext = createContext<UserContextType | undefined>(undefined);

function getProvidersFromUser(u: User | null): string[] {
    if (!u) return [];
    const set = new Set<string>();
    for (const p of u.providerData) {
        if (p.providerId) set.add(p.providerId);
    }
    if (u.phoneNumber) set.add("phone");
    return [...set];
}

export function UserProvider({ children }: { children: React.ReactNode }) {
    const [user, setUser] = useState<User | null>(null);
    const [userProfile, setUserProfile] = useState<UserProfile>(EMPTY_PROFILE);
    const [isAuthLoading, setIsAuthLoading] = useState(true);
    const [authRevision, setAuthRevision] = useState(0);
    const authFlowActiveRef = useRef(false);
    const hasUserDocRef = useRef(false);

    const [idlePermission, setIdlePermission] = useState<IdlePermissionState>(() =>
        isIdleDetectionSupported() ? "prompt" : "unsupported"
    );
    const [notificationPermission, setNotificationPermission] = useState<NotificationPermissionState>(() =>
        queryNotificationPermission()
    );
    const [micPermission, setMicPermission] = useState<MicPermissionState>("unknown");
    const isComputerActivitySupported = useMemo(() => isIdleDetectionSupported(), []);
    const isPipSupported = useMemo(() => isDocumentPipSupported(), []);

    const refreshWebCallPermissions = useCallback(async () => {
        const [idle, mic] = await Promise.all([queryIdleDetectionPermission(), queryMicPermission()]);
        setIdlePermission(idle);
        setNotificationPermission(queryNotificationPermission());
        setMicPermission(mic);
    }, []);

    useEffect(() => {
        if (typeof window === "undefined") return;
        void refreshWebCallPermissions();

        const cleanups: Array<() => void> = [];
        if (navigator.permissions?.query) {
            const watchPerm = (name: string, onChange: () => void) => {
                navigator.permissions
                    .query({ name: name as PermissionName })
                    .then((status) => {
                        status.addEventListener("change", onChange);
                        cleanups.push(() => status.removeEventListener("change", onChange));
                    })
                    .catch(() => {});
            };
            watchPerm("idle-detection", () => {
                void queryIdleDetectionPermission().then(setIdlePermission);
            });
            watchPerm("notifications", () => {
                setNotificationPermission(queryNotificationPermission());
            });
            watchPerm("microphone", () => {
                void queryMicPermission().then(setMicPermission);
            });
        }

        const handleFocusRefresh = () => {
            void refreshWebCallPermissions();
        };
        window.addEventListener("focus", handleFocusRefresh);

        return () => {
            window.removeEventListener("focus", handleFocusRefresh);
            cleanups.forEach((fn) => fn());
        };
    }, [refreshWebCallPermissions]);

    const requestWebCallPermissions = useCallback(async (opts?: PermissionRequestOptions) => {
        const wantIdle = opts?.idle ?? true;
        const wantNotifications = opts?.notifications ?? true;
        const wantMicrophone = opts?.microphone ?? false;

        let nextIdle = await queryIdleDetectionPermission();
        if (wantIdle && nextIdle === "prompt") {
            nextIdle = await requestIdleDetectionPermission();
        }
        setIdlePermission(nextIdle);

        let nextNotif = queryNotificationPermission();
        if (wantNotifications && nextNotif === "default") {
            nextNotif = await requestNotificationPermission();
        }
        setNotificationPermission(nextNotif);

        let nextMic = await queryMicPermission();
        if (wantMicrophone && nextMic !== "granted") {
            nextMic = await requestMicPermission();
        }
        setMicPermission(nextMic);

        return {
            idle: nextIdle,
            notifications: nextNotif,
            microphone: nextMic
        };
    }, []);

    const setAuthFlowActive = useCallback((active: boolean) => {
        authFlowActiveRef.current = active;
    }, []);

    const refreshAuthUser = useCallback(async (): Promise<User | null> => {
        const current = auth.currentUser;
        if (!current) {
            setUser(null);
            setAuthRevision((r) => r + 1);
            return null;
        }
        await current.reload();
        setUser(auth.currentUser);
        setAuthRevision((r) => r + 1);
        return auth.currentUser;
    }, []);

    useEffect(() => {
        let unsubscribeDoc: (() => void) | undefined;
        let attemptedAutoReconcileUid: string | null = null;

        const unsubscribeAuth = onAuthStateChanged(auth, async (nextUser) => {
            hasUserDocRef.current = false;
            setUser(nextUser);
            setAuthRevision((r) => r + 1);
            setIsAuthLoading(false);

            if (unsubscribeDoc) {
                unsubscribeDoc();
                unsubscribeDoc = undefined;
            }

            if (nextUser) {
                const initial: UserProfile = {
                    displayName: nextUser.displayName || "",
                    email: nextUser.email?.toLowerCase() || "",
                    phoneNumber: nextUser.phoneNumber || "",
                    doNotDisturb: false,
                    notifySmsOnMissedCalls: true,
                    enableWebCalls: true,
                    webStatus: "active"
                };
                setUserProfile(initial);

                const userDocRef = doc(db, "users", nextUser.uid);
                unsubscribeDoc = onSnapshot(
                    userDocRef,
                    (snapshot) => {
                        const data = snapshot.exists() ? snapshot.data() : null;
                        const isCompleteDoc = Boolean(data && (data.uid || data.createdAt));

                        if (data && isCompleteDoc) {
                            const wasLoaded = hasUserDocRef.current;
                            hasUserDocRef.current = true;
                            setUserProfile({
                                displayName: data.displayName || nextUser.displayName || "",
                                email: data.email || nextUser.email?.toLowerCase() || "",
                                phoneNumber: data.phoneNumber || nextUser.phoneNumber || "",
                                doNotDisturb: data.doNotDisturb === true,
                                notifySmsOnMissedCalls: data.notifySmsOnMissedCalls !== false,
                                enableWebCalls: data.enableWebCalls !== false,
                                webStatus: (data.webStatus as "active" | "idle" | "offline") || "active"
                            });
                            if (!wasLoaded && typeof window !== "undefined") {
                                window.dispatchEvent(new Event("partyline:user-active"));
                            }
                        } else if (!authFlowActiveRef.current && attemptedAutoReconcileUid !== nextUser.uid) {
                            hasUserDocRef.current = false;
                            // Never auto-create a duplicate or blank Firestore doc for a phone-only session
                            const providers = getProvidersFromUser(nextUser);
                            const isPhoneOnly = providers.length === 1 && providers[0] === "phone";
                            if (!isPhoneOnly) {
                                attemptedAutoReconcileUid = nextUser.uid;
                                reconcileAuthSession(nextUser, { mode: "signin" }).catch((err) =>
                                    console.warn("Failed to reconcile initial user doc:", err)
                                );
                            }
                        }
                    },
                    (error) => {
                        console.warn("User Firestore listener warning:", error);
                    }
                );
            } else {
                setUserProfile(EMPTY_PROFILE);
            }
        });

        return () => {
            unsubscribeAuth();
            if (unsubscribeDoc) unsubscribeDoc();
        };
    }, []);

    // Computer-Wide Presence & Idle Activity Tracker
    useEffect(() => {
        if (!user || typeof window === "undefined") return;

        const uid = user.uid;
        const IDLE_THRESHOLD_MS = 3 * 60 * 1000;
        const HEARTBEAT_INTERVAL_MS = 30 * 1000;

        const updateFirestoreStatus = (status: "active" | "idle" | "offline") => {
            if (authFlowActiveRef.current || !hasUserDocRef.current) return;
            const userDocRef = doc(db, "users", uid);
            updateDoc(userDocRef, {
                webStatus: status,
                webLastActiveAt: new Date()
            }).catch(() => {});
        };

        if (userProfile.enableWebCalls === false) {
            updateFirestoreStatus("offline");
            return;
        }

        let lastActiveTime = Date.now();
        let currentStatus: "active" | "idle" | "offline" = "active";
        let isDisposed = false;
        let idleController: AbortController | null = null;
        let idleDetectorRunning = false;
        let lastScreenLocked = false;

        const setAndSyncStatus = (status: "active" | "idle" | "offline") => {
            currentStatus = status;
            updateFirestoreStatus(status);
        };

        setAndSyncStatus("active");

        const markActive = () => {
            if (isDisposed || lastScreenLocked) return;
            lastActiveTime = Date.now();
            if (currentStatus !== "active") {
                setAndSyncStatus("active");
            }
        };

        const activityEvents = ["mousemove", "keydown", "click", "touchstart", "scroll", "focus"] as const;
        activityEvents.forEach((evt) => window.addEventListener(evt, markActive, { passive: true }));
        window.addEventListener("partyline:user-active", markActive);

        // Switching to another tab or app means the user is active at their computer;
        // never mark them idle solely because the PartyLine tab is hidden.
        const handleBlurOrVisibility = () => {
            if (isDisposed || lastScreenLocked) return;
            lastActiveTime = Date.now();
            if (!idleDetectorRunning && currentStatus !== "active") {
                setAndSyncStatus("active");
            } else if (document.visibilityState === "visible") {
                setAndSyncStatus(currentStatus === "idle" ? "idle" : "active");
            }
        };
        window.addEventListener("blur", handleBlurOrVisibility);
        document.addEventListener("visibilitychange", handleBlurOrVisibility);

        // Start OS-wide IdleDetector if permission was granted
        if (idlePermission === "granted" && typeof window.IdleDetector === "function") {
            idleController = new AbortController();
            const detector = new window.IdleDetector();
            const handleDetectorChange = () => {
                if (isDisposed) return;
                lastScreenLocked = detector.screenState === "locked";
                if (lastScreenLocked || detector.userState === "idle") {
                    if (currentStatus !== "idle") {
                        setAndSyncStatus("idle");
                    }
                } else {
                    lastActiveTime = Date.now();
                    if (currentStatus !== "active") {
                        setAndSyncStatus("active");
                    }
                }
            };
            detector.addEventListener("change", handleDetectorChange);
            detector
                .start({
                    threshold: IDLE_THRESHOLD_MS,
                    signal: idleController.signal
                })
                .then(() => {
                    if (!isDisposed) {
                        idleDetectorRunning = true;
                        handleDetectorChange();
                    }
                })
                .catch(() => {
                    idleDetectorRunning = false;
                });
        }

        const runHeartbeat = () => {
            if (isDisposed) return;
            if (idleDetectorRunning) {
                // IdleDetector handles OS-wide active/idle/locked transitions;
                // heartbeat keeps webLastActiveAt fresh in Firestore even in background tabs.
                updateFirestoreStatus(currentStatus === "idle" ? "idle" : "active");
                return;
            }

            // Fallback when IdleDetector is not granted/supported:
            // Only mark idle when the user is focused right on this tab with no input for 3+ min.
            // While the tab is in the background or unfocused, keep webStatus "active" so calls try web.
            const isFocusedOnTab = document.visibilityState === "visible" && document.hasFocus();
            const isTabInactive = Date.now() - lastActiveTime > IDLE_THRESHOLD_MS;

            if (isFocusedOnTab && isTabInactive) {
                setAndSyncStatus("idle");
            } else {
                setAndSyncStatus("active");
            }
        };

        // Use a dedicated Web Worker timer when available so background tab throttling
        // doesn't delay presence heartbeats beyond backend freshness windows.
        let worker: Worker | null = null;
        let workerUrl: string | null = null;
        let fallbackInterval: ReturnType<typeof setInterval> | null = null;

        try {
            const workerScript = `setInterval(() => postMessage("tick"), ${HEARTBEAT_INTERVAL_MS});`;
            workerUrl = URL.createObjectURL(new Blob([workerScript], { type: "application/javascript" }));
            worker = new Worker(workerUrl);
            worker.onmessage = () => runHeartbeat();
        } catch {
            fallbackInterval = setInterval(runHeartbeat, HEARTBEAT_INTERVAL_MS);
        }

        const handleOnline = () => runHeartbeat();
        window.addEventListener("online", handleOnline);

        const handleUnload = () => {
            updateFirestoreStatus("offline");
        };
        const handlePageHide = (e: PageTransitionEvent) => {
            if (!e.persisted) {
                updateFirestoreStatus("offline");
            }
        };
        window.addEventListener("beforeunload", handleUnload);
        window.addEventListener("pagehide", handlePageHide);

        return () => {
            isDisposed = true;
            if (idleController) {
                idleController.abort();
            }
            if (worker) {
                worker.terminate();
            }
            if (workerUrl) {
                URL.revokeObjectURL(workerUrl);
            }
            if (fallbackInterval) {
                clearInterval(fallbackInterval);
            }
            activityEvents.forEach((evt) => window.removeEventListener(evt, markActive));
            window.removeEventListener("partyline:user-active", markActive);
            window.removeEventListener("blur", handleBlurOrVisibility);
            document.removeEventListener("visibilitychange", handleBlurOrVisibility);
            window.removeEventListener("online", handleOnline);
            window.removeEventListener("beforeunload", handleUnload);
            window.removeEventListener("pagehide", handlePageHide);
            updateFirestoreStatus("offline");
        };
    }, [user?.uid, userProfile.enableWebCalls, idlePermission]);

    const updateUserProfile = async (profile: Partial<UserProfile>) => {
        if (!user) throw new Error("Must be signed in to update profile.");

        // Enforce backend uniqueness checks, normalization, and member syncing
        const updated = await patchCurrentUserProfile(user, profile);

        if (profile.displayName !== undefined && profile.displayName !== user.displayName) {
            await updateProfile(user, { displayName: profile.displayName }).catch(() => {});
        }

        setUserProfile((prev) => ({
            ...prev,
            ...profile,
            displayName: (updated.displayName as string) ?? profile.displayName ?? prev.displayName,
            email: (updated.email as string) ?? profile.email ?? prev.email,
            phoneNumber: (updated.phoneNumber as string) ?? profile.phoneNumber ?? prev.phoneNumber
        }));
    };

    const toggleWebCalls = async () => {
        const nextVal = !userProfile.enableWebCalls;
        await updateUserProfile({
            enableWebCalls: nextVal,
            webStatus: nextVal ? "active" : "offline"
        });
    };

    const signOut = async () => {
        if (user && hasUserDocRef.current) {
            await updateDoc(doc(db, "users", user.uid), {
                webStatus: "offline",
                webLastActiveAt: new Date()
            }).catch(() => {});
        }
        await fbSignOut(auth);
        setUser(null);
        setUserProfile(EMPTY_PROFILE);
        setAuthRevision((r) => r + 1);
    };

    const linkedProviders = useMemo(() => {
        void authRevision;
        return getProvidersFromUser(user);
    }, [user, authRevision]);

    const presenceMode: PresenceMode =
        userProfile.enableWebCalls === false
            ? "disabled"
            : idlePermission === "granted" && isComputerActivitySupported
              ? "computer_idle_detector"
              : "background_active";

    return (
        <UserContext.Provider
            value={{
                user,
                userProfile,
                linkedProviders,
                isAuthLoading,
                idlePermission,
                notificationPermission,
                micPermission,
                isComputerActivitySupported,
                isPipSupported,
                presenceMode,
                requestWebCallPermissions,
                refreshWebCallPermissions,
                updateUserProfile,
                toggleWebCalls,
                refreshAuthUser,
                setAuthFlowActive,
                signOut
            }}
        >
            {children}
        </UserContext.Provider>
    );
}

export function useUser() {
    const context = useContext(UserContext);
    if (!context) {
        throw new Error("useUser must be used within a UserProvider");
    }
    return context;
}
