import { useEffect, useMemo, useState } from "react";
import { doc, onSnapshot } from "firebase/firestore";
import { db } from "../firebase";
import type { OrgMember } from "../context/AppContext";
import type { UserProfile } from "../context/UserContext";
import { phonesMatch } from "./contacts";

export type MemberLiveStatusKey = "on_duty" | "online" | "idle" | "dnd" | "offline";

export type MemberPresenceData = {
    doNotDisturb: boolean;
    enableWebCalls: boolean;
    webStatus: "active" | "idle" | "offline";
    webLastActiveAt: Date | null;
};

export type ResolvedMemberStatus = {
    key: MemberLiveStatusKey;
    label: string;
    detail: string;
    dotClass: string;
    badgeClass: string;
};

export type ActiveEventAssignment = {
    title: string;
    primaryUid?: string;
    primaryPhone?: string;
    backupUid?: string;
    backupPhone?: string;
};

export const SESSION_FRESHNESS_MS = 210_000;

export function useNowTick(intervalMs = 30_000): number {
    const [nowTick, setNowTick] = useState<number>(() => Date.now());

    useEffect(() => {
        const timer = window.setInterval(() => setNowTick(Date.now()), intervalMs);
        return () => window.clearInterval(timer);
    }, [intervalMs]);

    return nowTick;
}

export function useMemberPresenceMap(members: OrgMember[]): Record<string, MemberPresenceData> {
    const [presenceByUid, setPresenceByUid] = useState<Record<string, MemberPresenceData>>({});

    const memberUidKey = useMemo(
        () =>
            members
                .map((m) => m.uid)
                .sort()
                .join(","),
        [members]
    );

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

    return presenceByUid;
}

export function resolveMemberStatuses({
    members,
    activeEvents,
    presenceByUid,
    currentUserUid,
    currentUserProfile,
    orgAllowsWebCalls,
    nowTick
}: {
    members: OrgMember[];
    activeEvents: ActiveEventAssignment[];
    presenceByUid: Record<string, MemberPresenceData>;
    currentUserUid?: string;
    currentUserProfile?: Pick<UserProfile, "doNotDisturb" | "enableWebCalls" | "webStatus">;
    orgAllowsWebCalls: boolean;
    nowTick: number;
}): Record<string, ResolvedMemberStatus> {
    const out: Record<string, ResolvedMemberStatus> = {};

    for (const m of members) {
        const presence: MemberPresenceData =
            presenceByUid[m.uid] ??
            (currentUserUid && currentUserProfile && m.uid === currentUserUid
                ? {
                      doNotDisturb: currentUserProfile.doNotDisturb,
                      enableWebCalls: currentUserProfile.enableWebCalls,
                      webStatus: currentUserProfile.webStatus,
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
                : !canReceiveWebCalls && hasFreshSession
                  ? "Web calls disabled"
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
}
