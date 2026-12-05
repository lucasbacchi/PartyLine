import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { onAuthStateChanged, signOut as fbSignOut, updateProfile, type User } from "firebase/auth";
import { doc, onSnapshot, updateDoc } from "firebase/firestore";
import { auth, db } from "../firebase";
import { patchCurrentUserProfile, reconcileAuthSession } from "../utils/userAuthApi";

export type UserProfile = {
    displayName: string;
    email: string;
    phoneNumber: string;
    doNotDisturb: boolean;
    notifySmsOnMissedCalls: boolean;
    enableWebCalls: boolean;
    webStatus: "active" | "idle" | "offline";
};

type UserContextType = {
    user: User | null;
    userProfile: UserProfile;
    linkedProviders: string[];
    isAuthLoading: boolean;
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

    // Presence & Idle Activity Tracker
    useEffect(() => {
        if (!user || typeof window === "undefined") return;

        let lastActiveTime = Date.now();
        let currentStatus: "active" | "idle" | "offline" = "active";
        const uid = user.uid;

        const updateFirestoreStatus = (status: "active" | "idle" | "offline") => {
            if (authFlowActiveRef.current || !hasUserDocRef.current) return;
            currentStatus = status;
            const userDocRef = doc(db, "users", uid);
            updateDoc(userDocRef, {
                webStatus: status,
                webLastActiveAt: new Date()
            }).catch(() => {});
        };

        updateFirestoreStatus("active");

        const handleUserActivity = () => {
            lastActiveTime = Date.now();
            if (currentStatus !== "active") {
                updateFirestoreStatus("active");
            }
        };

        const activityEvents = ["mousemove", "keydown", "click", "touchstart", "scroll"] as const;
        activityEvents.forEach((evt) => window.addEventListener(evt, handleUserActivity, { passive: true }));

        const handleVisibilityChange = () => {
            if (document.visibilityState === "hidden") {
                updateFirestoreStatus("idle");
            } else {
                lastActiveTime = Date.now();
                updateFirestoreStatus("active");
            }
        };
        document.addEventListener("visibilitychange", handleVisibilityChange);

        const handleBeforeUnload = () => {
            updateFirestoreStatus("offline");
        };
        window.addEventListener("beforeunload", handleBeforeUnload);

        const heartbeatInterval = setInterval(() => {
            const idleThreshold = 3 * 60 * 1000;
            const isInactive = Date.now() - lastActiveTime > idleThreshold;
            const isHidden = document.visibilityState === "hidden";

            if (isInactive || isHidden) {
                if (currentStatus !== "idle") {
                    updateFirestoreStatus("idle");
                }
            } else {
                updateFirestoreStatus("active");
            }
        }, 45000);

        return () => {
            clearInterval(heartbeatInterval);
            activityEvents.forEach((evt) => window.removeEventListener(evt, handleUserActivity));
            document.removeEventListener("visibilitychange", handleVisibilityChange);
            window.removeEventListener("beforeunload", handleBeforeUnload);
            updateFirestoreStatus("offline");
        };
    }, [user?.uid]);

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

    return (
        <UserContext.Provider
            value={{
                user,
                userProfile,
                linkedProviders,
                isAuthLoading,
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
