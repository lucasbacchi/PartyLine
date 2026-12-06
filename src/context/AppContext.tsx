import React, { createContext, useContext, useEffect, useState } from "react";
import {
    collection,
    doc,
    onSnapshot,
    setDoc,
    updateDoc,
    deleteDoc,
    getDoc,
    getDocs,
    query,
    where,
    writeBatch
} from "firebase/firestore";
import { db, getFirebaseAppCheckToken } from "../firebase";
import { useUser, type PresenceMode, type UserProfile } from "./UserContext";
import type { IdlePermissionState, MicPermissionState, NotificationPermissionState } from "../utils/webCallPermissions";
import { normalizePhoneNumber } from "../utils/phone";
import { logClientAuditEvent } from "../utils/auditClient";
import type { User } from "firebase/auth";
import { fetchTwilioTexts, type TwilioTextHistoryItem } from "../twilioHistory";
import { getApiBaseUrl } from "../utils/apiUrl";
import {
    getContactDisplayName,
    normalizeOrgKey,
    phonesMatch,
    type ContactOrganization,
    type ContactOrganizationInput,
    type OrgContact,
    type OrgContactInput
} from "../utils/contacts";

export type { OrgContact, ContactOrganization, OrgContactInput, ContactOrganizationInput };

export type TenantRole = "owner" | "admin" | "member" | "viewer";

export const ROLE_RANK: Record<TenantRole, number> = {
    viewer: 0,
    member: 1,
    admin: 2,
    owner: 3
};

export type PhoneNumberItem = {
    id: string;
    number: string;
    label: string;
    isPrimary: boolean;
};

export type OrgSettings = {
    routingStrategy: "round_robin" | "sequential" | "simultaneous";
    ringTimeoutSeconds: number;
    answerMessage: string;
    fallbackAction: "voicemail" | "member" | "forward" | "hangup";
    fallbackPhone: string;
    fallbackMemberUid?: string;
    smsAutoReplyEnabled: boolean;
    smsAutoReplyMessage: string;
    timezone: string;
    enableWebCalls?: boolean;
};

export type MemberSmsOptInStatus = "opted_in" | "pending" | "opted_out" | "not_sent";

export type OrgMember = {
    uid: string;
    displayName: string;
    email: string;
    phoneNumber?: string;
    notes?: string;
    role: TenantRole;
    active: boolean;
    joinedAt: string;
    hasAccount?: boolean;
    emailVerified?: boolean;
    phoneVerified?: boolean;
    googleLinked?: boolean;
    smsOptInStatus?: MemberSmsOptInStatus;
};

export type OrgInvite = {
    id: string;
    code: string;
    role: TenantRole;
    createdAt: string;
    expiresAt: string;
    tenantId: string;
    tenantName: string;
};

export type TenantInfo = {
    id: string;
    name: string;
    ownerUid: string;
    inviteCode: string;
    phoneNumbers: PhoneNumberItem[];
    settings: OrgSettings;
    userRole: TenantRole;
};

export type UserInvite = {
    id: string;
    tenantId: string;
    tenantName: string;
    role: TenantRole;
    invitedAt: string;
};

type AppContextType = {
    currentTenant: TenantInfo | null;
    tenants: Array<{ id: string; name: string; role: TenantRole }>;
    members: OrgMember[];
    invites: OrgInvite[];
    userInvites: UserInvite[];
    contacts: OrgContact[];
    contactOrganizations: ContactOrganization[];
    isLoadingTenants: boolean;
    isLoadingMembers: boolean;
    isLoadingContacts: boolean;
    saveContact: (input: OrgContactInput, existingId?: string) => Promise<string>;
    deleteContact: (contactId: string) => Promise<void>;
    saveContactOrganization: (input: ContactOrganizationInput, existingId?: string) => Promise<string>;
    deleteContactOrganization: (orgId: string) => Promise<void>;
    linkContactsToOrganization: (contactIds: string[], orgId: string) => Promise<void>;
    switchTenant: (tenantId: string) => void;
    createOrganization: (
        name: string,
        initialPhone?: string,
        initialSettings?: Partial<OrgSettings>,
        initialMembers?: Array<{ email: string; displayName?: string; phoneNumber?: string; role?: TenantRole }>
    ) => Promise<string>;
    updateOrgSettings: (newSettings: Partial<OrgSettings>, newName?: string) => Promise<void>;
    addPhoneNumber: (phone: { number: string; label: string; isPrimary?: boolean }) => Promise<void>;
    removePhoneNumber: (id: string) => Promise<void>;
    setPrimaryPhoneNumber: (id: string) => Promise<void>;
    addMember: (member: {
        displayName: string;
        email: string;
        phoneNumber?: string;
        role: TenantRole;
        notes?: string;
        sendOptInInvite?: boolean;
    }) => Promise<{ optInSmsSent?: boolean; optInSmsError?: string | null }>;
    updateMember: (
        uid: string,
        updates: {
            displayName?: string;
            phoneNumber?: string;
            role?: TenantRole;
            active?: boolean;
            notes?: string;
        }
    ) => Promise<void>;
    resendMemberOptIn: (uid: string) => Promise<{ sent: boolean; sid?: string }>;
    refreshMembersAuthStatus: () => Promise<void>;
    updateMemberRole: (uid: string, role: TenantRole) => Promise<void>;
    toggleMemberActive: (uid: string, active: boolean) => Promise<void>;
    removeMember: (uid: string) => Promise<void>;
    createInvite: (role: TenantRole) => Promise<string>;
    revokeInvite: (inviteId: string) => Promise<void>;
    joinOrganizationByCode: (code: string) => Promise<boolean>;
    leaveOrganization: (tenantId: string) => Promise<void>;
    softDeleteTenant: (tenantId: string) => Promise<void>;
    restoreTenant: (tenantId: string) => Promise<void>;
    getDeletedTenants: () => Promise<Array<{ id: string; name: string; role: TenantRole; deletedAt?: string }>>;
    respondToUserInvite: (inviteId: string, accept: boolean) => Promise<void>;
    // Passthroughs from user context for convenience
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
    requestWebCallPermissions: (opts?: { idle?: boolean; notifications?: boolean; microphone?: boolean }) => Promise<{
        idle: IdlePermissionState;
        notifications: NotificationPermissionState;
        microphone: MicPermissionState;
    }>;
    refreshWebCallPermissions: () => Promise<void>;
    updateUserProfile: (profile: Partial<UserProfile>) => Promise<void>;
    toggleWebCalls: () => Promise<void>;
    refreshAuthUser: () => Promise<User | null>;
    setAuthFlowActive: (active: boolean) => void;
    // SMS inbox & per-user unread tracking
    smsMessages: TwilioTextHistoryItem[];
    isLoadingSms: boolean;
    smsError: string | null;
    unreadSmsCount: number;
    isSmsMessageUnread: (msg: TwilioTextHistoryItem) => boolean;
    markContactAsRead: (contactNumber: string, upToTimestamp?: number) => Promise<void>;
    markAllSmsAsRead: () => Promise<void>;
    refreshSmsMessages: () => Promise<void>;
    prependSmsMessage: (msg: TwilioTextHistoryItem) => void;
};

const DEFAULT_SETTINGS: OrgSettings = {
    routingStrategy: "sequential",
    ringTimeoutSeconds: 20,
    answerMessage: "Thank you for calling PartyLine. Connecting your call to our on-duty team member...",
    fallbackAction: "voicemail",
    fallbackPhone: "",
    fallbackMemberUid: "",
    smsAutoReplyEnabled: true,
    smsAutoReplyMessage:
        "Thank you for reaching out to PartyLine! A host on duty has received your message and will reply shortly.",
    timezone: "America/New_York",
    enableWebCalls: true
};

const AppContext = createContext<AppContextType | undefined>(undefined);

export function AppProvider({ children }: { children: React.ReactNode }) {
    const {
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
        setAuthFlowActive
    } = useUser();

    const [currentTenant, setCurrentTenant] = useState<TenantInfo | null>(null);
    const [tenants, setTenants] = useState<Array<{ id: string; name: string; role: TenantRole }>>([]);
    const [rawMembers, setRawMembers] = useState<OrgMember[]>([]);
    const [memberAuthByUid, setMemberAuthByUid] = useState<
        Record<
            string,
            Pick<OrgMember, "hasAccount" | "emailVerified" | "phoneVerified" | "googleLinked" | "smsOptInStatus">
        >
    >({});
    const [invites, setInvites] = useState<OrgInvite[]>([]);
    const [userInvites, setUserInvites] = useState<UserInvite[]>([]);
    const [contacts, setContacts] = useState<OrgContact[]>([]);
    const [contactOrganizations, setContactOrganizations] = useState<ContactOrganization[]>([]);

    const [isLoadingTenants, setIsLoadingTenants] = useState(true);
    const [isLoadingMembers, setIsLoadingMembers] = useState(false);
    const [isLoadingContacts, setIsLoadingContacts] = useState(false);

    // SMS Inbox & per-user unread tracking state
    const [smsMessages, setSmsMessages] = useState<TwilioTextHistoryItem[]>([]);
    const [isLoadingSms, setIsLoadingSms] = useState(false);
    const [smsError, setSmsError] = useState<string | null>(null);
    const [smsReadUntilByContact, setSmsReadUntilByContact] = useState<Record<string, number>>({});

    // 1. Listen to real organizations user belongs to in Firestore: users/{uid}/memberships
    useEffect(() => {
        if (!user) {
            setTenants([]);
            setCurrentTenant(null);
            setRawMembers([]);
            setMemberAuthByUid({});
            setInvites([]);
            setIsLoadingTenants(false);
            return;
        }

        setIsLoadingTenants(true);
        const membershipsRef = collection(db, "users", user.uid, "memberships");

        const unsubscribe = onSnapshot(
            membershipsRef,
            (snapshot) => {
                const loadedTenants = snapshot.docs
                    .filter((docSnap) => {
                        const data = docSnap.data();
                        return !data.isDeleted && data.status !== "deleted";
                    })
                    .map((docSnap) => {
                        const data = docSnap.data();
                        return {
                            id: docSnap.id,
                            name: data.tenantName || data.name || "Organization",
                            role: (data.role as TenantRole) || "member"
                        };
                    });

                setTenants(loadedTenants);
                setIsLoadingTenants(false);

                // Auto-select active tenant if not set or if current one was removed
                setCurrentTenant((prev) => {
                    if (loadedTenants.length === 0) return null;
                    if (prev && loadedTenants.some((t) => t.id === prev.id)) {
                        return prev; // keep existing selected
                    }
                    // otherwise pick first
                    const first = loadedTenants[0];
                    return {
                        id: first.id,
                        name: first.name,
                        ownerUid: "",
                        inviteCode: "",
                        phoneNumbers: [],
                        settings: { ...DEFAULT_SETTINGS },
                        userRole: first.role
                    };
                });
            },
            (error) => {
                console.warn("Firestore memberships listener error:", error);
                setIsLoadingTenants(false);
            }
        );

        return () => unsubscribe();
    }, [user]);

    // 2. Listen to active tenant details from Firestore: tenants/{tenantId}
    useEffect(() => {
        if (!currentTenant?.id) {
            setRawMembers([]);
            setInvites([]);
            return;
        }

        const tenantDocRef = doc(db, "tenants", currentTenant.id);
        const unsubscribe = onSnapshot(
            tenantDocRef,
            (snapshot) => {
                if (snapshot.exists()) {
                    const data = snapshot.data();
                    setCurrentTenant((prev) => {
                        if (!prev) return null;
                        return {
                            ...prev,
                            name: data.name || prev.name,
                            ownerUid: data.ownerUid || "",
                            inviteCode: data.inviteCode || "",
                            phoneNumbers: Array.isArray(data.phoneNumbers) ? data.phoneNumbers : [],
                            settings: data.settings ? { ...DEFAULT_SETTINGS, ...data.settings } : prev.settings
                        };
                    });
                }
            },
            (error) => {
                console.warn("Firestore tenant doc listener error:", error);
            }
        );

        return () => unsubscribe();
    }, [currentTenant?.id]);

    // 3. Listen to live members from Firestore: tenants/{tenantId}/members
    useEffect(() => {
        if (!currentTenant?.id) {
            setRawMembers([]);
            setMemberAuthByUid({});
            return;
        }

        setIsLoadingMembers(true);
        const membersRef = collection(db, "tenants", currentTenant.id, "members");

        const unsubscribe = onSnapshot(
            membersRef,
            (snapshot) => {
                const loadedMembers: OrgMember[] = snapshot.docs
                    .filter((d) => !d.data().isDeleted && d.data().status !== "deleted")
                    .map((d) => {
                        const data = d.data();
                        const joined = data.joinedAt?.toDate
                            ? data.joinedAt.toDate().toISOString().split("T")[0]
                            : typeof data.joinedAt === "string"
                              ? data.joinedAt.split("T")[0]
                              : "Recently";

                        return {
                            uid: d.id,
                            displayName: data.displayName || "Member",
                            email: data.email || "",
                            phoneNumber: data.phoneNumber || "",
                            notes: typeof data.notes === "string" ? data.notes : "",
                            role: (data.role as TenantRole) || "member",
                            active: data.active !== false,
                            joinedAt: joined,
                            phoneVerified: typeof data.phoneVerified === "boolean" ? data.phoneVerified : undefined
                        };
                    });

                setRawMembers(loadedMembers);
                setIsLoadingMembers(false);
            },
            (error) => {
                console.warn("Firestore members listener error:", error);
                setIsLoadingMembers(false);
            }
        );

        return () => unsubscribe();
    }, [currentTenant?.id]);

    const refreshMembersAuthStatus = async () => {
        if (!currentTenant?.id || !user) {
            setMemberAuthByUid({});
            return;
        }
        try {
            const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
            const res = await fetch(`${getApiBaseUrl()}/api/tenants/${encodeURIComponent(currentTenant.id)}/members`, {
                headers: {
                    Authorization: `Bearer ${idToken}`,
                    "X-Firebase-AppCheck": appCheckToken
                }
            });
            if (!res.ok) return;
            const body = (await res.json()) as {
                members?: Array<{
                    uid: string;
                    hasAccount?: boolean;
                    emailVerified?: boolean;
                    phoneVerified?: boolean;
                    googleLinked?: boolean;
                    smsOptInStatus?: MemberSmsOptInStatus;
                }>;
            };
            const map: Record<
                string,
                Pick<OrgMember, "hasAccount" | "emailVerified" | "phoneVerified" | "googleLinked" | "smsOptInStatus">
            > = {};
            for (const m of body.members ?? []) {
                map[m.uid] = {
                    hasAccount: m.hasAccount,
                    emailVerified: m.emailVerified,
                    phoneVerified: m.phoneVerified,
                    googleLinked: m.googleLinked,
                    smsOptInStatus: m.smsOptInStatus
                };
            }
            setMemberAuthByUid(map);
        } catch (err) {
            console.warn("Unable to enrich member verification status:", err);
        }
    };

    const memberSignature = React.useMemo(
        () => rawMembers.map((m) => `${m.uid}:${m.phoneNumber || ""}:${m.email || ""}`).join("|"),
        [rawMembers]
    );

    useEffect(() => {
        if (!currentTenant?.id || !user) return;
        void refreshMembersAuthStatus();
    }, [currentTenant?.id, user?.uid, memberSignature]);

    const members = React.useMemo(() => {
        return rawMembers.map((m) => {
            const enriched = memberAuthByUid[m.uid];
            if (!enriched) return m;
            return {
                ...m,
                ...enriched
            };
        });
    }, [rawMembers, memberAuthByUid]);

    // 4. Listen to live invites for current tenant from Firestore: tenants/{tenantId}/invites
    useEffect(() => {
        if (!currentTenant?.id) {
            setInvites([]);
            return;
        }

        const invitesRef = collection(db, "tenants", currentTenant.id, "invites");
        const unsubscribe = onSnapshot(
            invitesRef,
            (snapshot) => {
                const loadedInvites: OrgInvite[] = snapshot.docs
                    .filter((d) => !d.data().isDeleted && d.data().status !== "deleted")
                    .map((d) => {
                        const data = d.data();
                        const created = data.createdAt?.toDate
                            ? data.createdAt.toDate().toISOString().split("T")[0]
                            : typeof data.createdAt === "string"
                              ? data.createdAt.split("T")[0]
                              : "";
                        const exp = data.expiresAt?.toDate
                            ? data.expiresAt.toDate().toISOString().split("T")[0]
                            : typeof data.expiresAt === "string"
                              ? data.expiresAt.split("T")[0]
                              : "";

                        return {
                            id: d.id,
                            code: data.code || "",
                            role: (data.role as TenantRole) || "member",
                            createdAt: created,
                            expiresAt: exp,
                            tenantId: currentTenant.id,
                            tenantName: data.tenantName || currentTenant.name
                        };
                    })
                    .filter((inv) => Boolean(inv.code));

                setInvites(loadedInvites);
            },
            (error) => {
                console.warn("Firestore invites listener error:", error);
            }
        );

        return () => unsubscribe();
    }, [currentTenant?.id, currentTenant?.name]);

    // 4b. Listen to live contacts and linked organizations: tenants/{tenantId}/contacts & contactOrganizations
    useEffect(() => {
        if (!currentTenant?.id) {
            setContacts([]);
            setContactOrganizations([]);
            setIsLoadingContacts(false);
            return;
        }

        setIsLoadingContacts(true);
        const contactsRef = collection(db, "tenants", currentTenant.id, "contacts");
        const orgsRef = collection(db, "tenants", currentTenant.id, "contactOrganizations");

        const toIso = (value: unknown): string => {
            if (
                value &&
                typeof value === "object" &&
                "toDate" in value &&
                typeof (value as { toDate: () => Date }).toDate === "function"
            ) {
                return (value as { toDate: () => Date }).toDate().toISOString();
            }
            if (typeof value === "string") return value;
            return new Date().toISOString();
        };

        const unsubContacts = onSnapshot(
            contactsRef,
            (snapshot) => {
                const loaded: OrgContact[] = snapshot.docs
                    .map((d) => {
                        const data = d.data();
                        return {
                            id: d.id,
                            phoneNumber: String(data.phoneNumber || ""),
                            nickname: String(data.nickname || ""),
                            firstName: String(data.firstName || ""),
                            lastName: String(data.lastName || ""),
                            email: String(data.email || ""),
                            organization: String(data.organization || ""),
                            linkedOrgId:
                                typeof data.linkedOrgId === "string" && data.linkedOrgId ? data.linkedOrgId : null,
                            notes: String(data.notes || ""),
                            createdAt: toIso(data.createdAt),
                            updatedAt: toIso(data.updatedAt),
                            createdByUid: typeof data.createdByUid === "string" ? data.createdByUid : null
                        };
                    })
                    .sort((a, b) => getContactDisplayName(a).localeCompare(getContactDisplayName(b)));

                setContacts(loaded);
                setIsLoadingContacts(false);
            },
            (error) => {
                console.warn("Firestore contacts listener error:", error);
                setIsLoadingContacts(false);
            }
        );

        const unsubOrgs = onSnapshot(
            orgsRef,
            (snapshot) => {
                const loaded: ContactOrganization[] = snapshot.docs
                    .map((d) => {
                        const data = d.data();
                        return {
                            id: d.id,
                            name: String(data.name || ""),
                            notes: String(data.notes || ""),
                            email: String(data.email || ""),
                            phone: String(data.phone || ""),
                            website: String(data.website || ""),
                            createdAt: toIso(data.createdAt),
                            updatedAt: toIso(data.updatedAt),
                            createdByUid: typeof data.createdByUid === "string" ? data.createdByUid : null
                        };
                    })
                    .sort((a, b) => a.name.localeCompare(b.name));

                setContactOrganizations(loaded);
            },
            (error) => {
                console.warn("Firestore contactOrganizations listener error:", error);
            }
        );

        return () => {
            unsubContacts();
            unsubOrgs();
        };
    }, [currentTenant?.id]);

    const requireTenantAdminRole = () => {
        if (!currentTenant || !user) {
            throw new Error("You must belong to an active organization.");
        }
        if (currentTenant.userRole !== "owner" && currentTenant.userRole !== "admin") {
            throw new Error("Only organization admins or owners can manage saved contacts.");
        }
    };

    const saveContact = async (input: OrgContactInput, existingId?: string): Promise<string> => {
        requireTenantAdminRole();
        const tenantId = currentTenant!.id;
        const normalizedPhone = normalizePhoneNumber(input.phoneNumber);
        if (!normalizedPhone) {
            throw new Error("Please enter a valid phone number (for example, (617) 555-0142 or +16175550142).");
        }

        const duplicate = contacts.find((c) => c.id !== existingId && phonesMatch(c.phoneNumber, normalizedPhone));
        if (duplicate) {
            throw new Error(
                `A contact (${getContactDisplayName(duplicate)}) already exists for ${normalizedPhone}. Edit that contact instead.`
            );
        }

        const now = new Date();
        const batch = writeBatch(db);

        let resolvedOrgId: string | null = input.linkedOrgId ?? null;
        let resolvedOrgName = (input.organization ?? "").trim().slice(0, 120);

        if (resolvedOrgId) {
            const matchedOrg = contactOrganizations.find((o) => o.id === resolvedOrgId);
            if (matchedOrg) {
                resolvedOrgName = matchedOrg.name;
            }
        } else if (resolvedOrgName) {
            const key = normalizeOrgKey(resolvedOrgName);
            const existingOrg = contactOrganizations.find((o) => normalizeOrgKey(o.name) === key);
            if (existingOrg) {
                resolvedOrgId = existingOrg.id;
                resolvedOrgName = existingOrg.name;
            } else {
                const newOrgRef = doc(collection(db, "tenants", tenantId, "contactOrganizations"));
                resolvedOrgId = newOrgRef.id;
                batch.set(newOrgRef, {
                    name: resolvedOrgName,
                    notes: "",
                    email: "",
                    phone: "",
                    website: "",
                    createdAt: now,
                    updatedAt: now,
                    createdByUid: user!.uid
                });
            }
        }

        const contactRef = existingId
            ? doc(db, "tenants", tenantId, "contacts", existingId)
            : doc(collection(db, "tenants", tenantId, "contacts"));

        const payload = {
            phoneNumber: normalizedPhone,
            nickname: (input.nickname ?? "").trim().slice(0, 80),
            firstName: (input.firstName ?? "").trim().slice(0, 80),
            lastName: (input.lastName ?? "").trim().slice(0, 80),
            email: (input.email ?? "").trim().toLowerCase().slice(0, 150),
            organization: resolvedOrgName,
            linkedOrgId: resolvedOrgId,
            notes: (input.notes ?? "").trim().slice(0, 2000),
            updatedAt: now
        };

        if (existingId) {
            batch.set(contactRef, payload, { merge: true });
        } else {
            batch.set(contactRef, { ...payload, createdAt: now, createdByUid: user!.uid });
        }

        await batch.commit();

        const displayName = getContactDisplayName({
            firstName: payload.firstName,
            lastName: payload.lastName,
            nickname: payload.nickname,
            organization: payload.organization,
            phoneNumber: payload.phoneNumber
        });

        void logClientAuditEvent(user, {
            category: "contact",
            action: existingId ? "contact.updated" : "contact.created",
            summary: `${existingId ? "Updated" : "Saved"} contact ${displayName} (${payload.phoneNumber})`,
            tenantId,
            tenantName: currentTenant!.name,
            targetId: contactRef.id,
            metadata: {
                phoneNumber: payload.phoneNumber,
                nickname: payload.nickname || null,
                organization: payload.organization || null
            }
        });

        return contactRef.id;
    };

    const deleteContact = async (contactId: string): Promise<void> => {
        requireTenantAdminRole();
        const tenantId = currentTenant!.id;
        const target = contacts.find((c) => c.id === contactId);
        await deleteDoc(doc(db, "tenants", tenantId, "contacts", contactId));

        void logClientAuditEvent(user, {
            category: "contact",
            action: "contact.deleted",
            summary: `Deleted contact ${target ? `${getContactDisplayName(target)} (${target.phoneNumber})` : contactId}`,
            severity: "warning",
            tenantId,
            tenantName: currentTenant!.name,
            targetId: contactId
        });
    };

    const saveContactOrganization = async (input: ContactOrganizationInput, existingId?: string): Promise<string> => {
        requireTenantAdminRole();
        const tenantId = currentTenant!.id;
        const cleanName = input.name.trim().slice(0, 120);
        if (!cleanName) {
            throw new Error("Organization name is required.");
        }

        const key = normalizeOrgKey(cleanName);
        const duplicate = contactOrganizations.find((o) => o.id !== existingId && normalizeOrgKey(o.name) === key);
        if (duplicate) {
            throw new Error(`An organization named "${duplicate.name}" already exists.`);
        }

        const now = new Date();
        const batch = writeBatch(db);
        const orgRef = existingId
            ? doc(db, "tenants", tenantId, "contactOrganizations", existingId)
            : doc(collection(db, "tenants", tenantId, "contactOrganizations"));

        const cleanPhone = input.phone?.trim()
            ? (normalizePhoneNumber(input.phone) ?? input.phone.trim().slice(0, 40))
            : "";

        const payload = {
            name: cleanName,
            notes: (input.notes ?? "").trim().slice(0, 2000),
            email: (input.email ?? "").trim().toLowerCase().slice(0, 150),
            phone: cleanPhone,
            website: (input.website ?? "").trim().slice(0, 250),
            updatedAt: now
        };

        if (existingId) {
            batch.set(orgRef, payload, { merge: true });
            const oldOrg = contactOrganizations.find((o) => o.id === existingId);
            const oldKey = oldOrg ? normalizeOrgKey(oldOrg.name) : "";
            for (const c of contacts) {
                if (c.linkedOrgId === existingId || (oldKey && normalizeOrgKey(c.organization) === oldKey)) {
                    batch.set(
                        doc(db, "tenants", tenantId, "contacts", c.id),
                        { linkedOrgId: existingId, organization: cleanName, updatedAt: now },
                        { merge: true }
                    );
                }
            }
        } else {
            batch.set(orgRef, { ...payload, createdAt: now, createdByUid: user!.uid });
            for (const c of contacts) {
                if (!c.linkedOrgId && c.organization && normalizeOrgKey(c.organization) === key) {
                    batch.set(
                        doc(db, "tenants", tenantId, "contacts", c.id),
                        { linkedOrgId: orgRef.id, organization: cleanName, updatedAt: now },
                        { merge: true }
                    );
                }
            }
        }

        await batch.commit();

        void logClientAuditEvent(user, {
            category: "contact",
            action: existingId ? "contact.org_updated" : "contact.org_created",
            summary: `${existingId ? "Updated" : "Created"} linked organization "${cleanName}"`,
            tenantId,
            tenantName: currentTenant!.name,
            targetId: orgRef.id
        });

        return orgRef.id;
    };

    const deleteContactOrganization = async (orgId: string): Promise<void> => {
        requireTenantAdminRole();
        const tenantId = currentTenant!.id;
        const org = contactOrganizations.find((o) => o.id === orgId);
        const now = new Date();
        const batch = writeBatch(db);
        batch.delete(doc(db, "tenants", tenantId, "contactOrganizations", orgId));

        for (const c of contacts) {
            if (c.linkedOrgId === orgId || (org && normalizeOrgKey(c.organization) === normalizeOrgKey(org.name))) {
                batch.set(
                    doc(db, "tenants", tenantId, "contacts", c.id),
                    { linkedOrgId: null, organization: "", updatedAt: now },
                    { merge: true }
                );
            }
        }

        await batch.commit();

        void logClientAuditEvent(user, {
            category: "contact",
            action: "contact.org_deleted",
            summary: `Removed linked organization "${org?.name || orgId}"`,
            severity: "warning",
            tenantId,
            tenantName: currentTenant!.name,
            targetId: orgId
        });
    };

    const linkContactsToOrganization = async (contactIds: string[], orgId: string): Promise<void> => {
        requireTenantAdminRole();
        const tenantId = currentTenant!.id;
        const org = contactOrganizations.find((o) => o.id === orgId);
        if (!org) throw new Error("Selected organization was not found.");

        const now = new Date();
        const batch = writeBatch(db);
        for (const id of contactIds) {
            batch.set(
                doc(db, "tenants", tenantId, "contacts", id),
                { linkedOrgId: org.id, organization: org.name, updatedAt: now },
                { merge: true }
            );
        }
        await batch.commit();

        void logClientAuditEvent(user, {
            category: "contact",
            action: "contact.org_linked",
            summary: `Linked ${contactIds.length} contact(s) to "${org.name}"`,
            tenantId,
            tenantName: currentTenant!.name,
            targetId: org.id,
            metadata: { contactIds }
        });
    };

    // 5. Switch active tenant
    const switchTenant = (tenantId: string) => {
        const found = tenants.find((t) => t.id === tenantId);
        if (!found) return;

        setCurrentTenant({
            id: found.id,
            name: found.name,
            ownerUid: "",
            inviteCode: "",
            phoneNumbers: [],
            settings: { ...DEFAULT_SETTINGS },
            userRole: found.role
        });
    };

    // 6. Create new organization in Firestore
    const createOrganization = async (
        name: string,
        initialPhone?: string,
        initialSettings?: Partial<OrgSettings>,
        initialMembers?: Array<{ email: string; displayName?: string; phoneNumber?: string; role?: TenantRole }>
    ): Promise<string> => {
        if (!user) throw new Error("Must be signed in to create an organization.");

        const cleanName = name.trim().slice(0, 100);
        const tenantId = `org-${cleanName
            .toLowerCase()
            .replace(/[^a-z0-9]/g, "-")
            .slice(0, 25)}-${Math.floor(100 + Math.random() * 900)}`;
        const masterInviteCode = `${cleanName
            .slice(0, 4)
            .toUpperCase()
            .replace(/[^A-Z]/g, "PL")}-${Math.floor(1000 + Math.random() * 9000)}`;

        const phoneNumbersList: PhoneNumberItem[] = [];
        if (initialPhone?.trim()) {
            const normalizedOrgPhone = normalizePhoneNumber(initialPhone) ?? initialPhone.trim();
            phoneNumbersList.push({
                id: `pn-${Date.now()}`,
                number: normalizedOrgPhone,
                label: "Main Organization Line",
                isPrimary: true
            });
        }

        const now = new Date();
        const batch = writeBatch(db);

        // A. Tenant document
        const tenantDocRef = doc(db, "tenants", tenantId);
        batch.set(tenantDocRef, {
            id: tenantId,
            name: cleanName,
            ownerUid: user.uid,
            inviteCode: masterInviteCode,
            phoneNumbers: phoneNumbersList,
            settings: { ...DEFAULT_SETTINGS, ...initialSettings },
            createdAt: now,
            updatedAt: now
        });

        // B. Member record for creator as Owner
        const memberDocRef = doc(db, "tenants", tenantId, "members", user.uid);
        batch.set(memberDocRef, {
            uid: user.uid,
            displayName: userProfile.displayName || user.displayName || "Admin",
            email: userProfile.email || user.email || "",
            phoneNumber: userProfile.phoneNumber || user.phoneNumber || "",
            role: "owner",
            active: true,
            joinedAt: now,
            updatedAt: now
        });

        // C. Record membership in user's profile
        const userMembershipRef = doc(db, "users", user.uid, "memberships", tenantId);
        batch.set(userMembershipRef, {
            tenantId,
            tenantName: cleanName,
            role: "owner",
            joinedAt: now
        });

        // D. Create invite index document for join code
        const inviteIndexRef = doc(db, "invites", masterInviteCode);
        batch.set(inviteIndexRef, {
            code: masterInviteCode,
            tenantId,
            tenantName: cleanName,
            role: "member",
            createdBy: user.uid,
            createdAt: now,
            status: "active"
        });

        // E. Add initial members if specified during onboarding
        if (Array.isArray(initialMembers) && initialMembers.length > 0) {
            initialMembers.forEach((m, idx) => {
                if (m.email?.trim()) {
                    const tempMemberUid = `mem-${Date.now()}-${idx}-${Math.floor(Math.random() * 1000)}`;
                    const memRef = doc(db, "tenants", tenantId, "members", tempMemberUid);
                    batch.set(memRef, {
                        uid: tempMemberUid,
                        displayName: m.displayName?.trim() || m.email.split("@")[0],
                        email: m.email.trim(),
                        phoneNumber: m.phoneNumber?.trim() || "",
                        role: m.role || "member",
                        active: true,
                        joinedAt: now,
                        updatedAt: now
                    });
                }
            });
        }

        await batch.commit();
        void logClientAuditEvent(user, {
            category: "organization",
            action: "org.created",
            summary: `Created organization "${cleanName}"`,
            tenantId,
            tenantName: cleanName,
            targetId: tenantId
        });

        switchTenant(tenantId);
        return tenantId;
    };

    const requireAdminRole = () => {
        const role = currentTenant?.userRole;
        if (role !== "owner" && role !== "admin") {
            throw new Error("Only organization owners and admins can perform this action.");
        }
        return role;
    };

    // 7. Update organization settings & optional display name via backend API
    const updateOrgSettings = async (newSettings: Partial<OrgSettings>, newName?: string) => {
        if (!currentTenant?.id || !user) return;
        requireAdminRole();

        const normalizedFallbackPhone =
            newSettings.fallbackPhone !== undefined
                ? newSettings.fallbackPhone.trim()
                    ? (normalizePhoneNumber(newSettings.fallbackPhone) ?? newSettings.fallbackPhone.trim())
                    : ""
                : undefined;

        const cleanName = typeof newName === "string" && newName.trim() ? newName.trim().slice(0, 100) : undefined;
        const mergedSettings: OrgSettings = {
            ...currentTenant.settings,
            ...newSettings,
            ...(normalizedFallbackPhone !== undefined ? { fallbackPhone: normalizedFallbackPhone } : {})
        };

        const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
        const res = await fetch(`${getApiBaseUrl()}/api/tenants/${encodeURIComponent(currentTenant.id)}`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${idToken}`,
                "X-Firebase-AppCheck": appCheckToken
            },
            body: JSON.stringify({
                ...(cleanName && cleanName !== currentTenant.name ? { name: cleanName } : {}),
                settings: mergedSettings
            })
        });
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) {
            throw new Error(body.error || "Unable to update organization settings.");
        }
    };

    // 8. Add phone number in Firestore
    const addPhoneNumber = async (phone: { number: string; label: string; isPrimary?: boolean }) => {
        if (!currentTenant?.id) return;
        requireAdminRole();

        const normalized = normalizePhoneNumber(phone.number);
        if (!normalized) {
            throw new Error("Please enter a valid E.164 or 10-digit US/Canada phone number.");
        }
        if (currentTenant.phoneNumbers.some((p) => phonesMatch(p.number, normalized))) {
            throw new Error("This phone number is already configured for this organization.");
        }

        const newItem: PhoneNumberItem = {
            id: `pn-${Date.now()}`,
            number: normalized,
            label: phone.label.trim() || "Main Line",
            isPrimary: phone.isPrimary || currentTenant.phoneNumbers.length === 0
        };

        const list = phone.isPrimary
            ? currentTenant.phoneNumbers.map((p) => ({ ...p, isPrimary: false }))
            : [...currentTenant.phoneNumbers];

        const updatedNumbers = [...list, newItem];

        const tenantDocRef = doc(db, "tenants", currentTenant.id);
        await updateDoc(tenantDocRef, {
            phoneNumbers: updatedNumbers,
            updatedAt: new Date()
        });
        void logClientAuditEvent(user, {
            category: "phone",
            action: "phone.added",
            summary: `Added phone number ${newItem.number} (${newItem.label})`,
            tenantId: currentTenant.id,
            tenantName: currentTenant.name,
            targetId: newItem.id,
            metadata: { number: newItem.number, label: newItem.label, isPrimary: newItem.isPrimary }
        });
    };

    // 9. Remove phone number in Firestore
    const removePhoneNumber = async (id: string) => {
        if (!currentTenant?.id) return;
        requireAdminRole();

        const remaining = currentTenant.phoneNumbers.filter((p) => p.id !== id);
        if (remaining.length > 0 && !remaining.some((p) => p.isPrimary)) {
            remaining[0].isPrimary = true;
        }

        const tenantDocRef = doc(db, "tenants", currentTenant.id);
        await updateDoc(tenantDocRef, {
            phoneNumbers: remaining,
            updatedAt: new Date()
        });
        void logClientAuditEvent(user, {
            category: "phone",
            action: "phone.removed",
            summary: `Removed phone number from "${currentTenant.name}"`,
            severity: "warning",
            tenantId: currentTenant.id,
            tenantName: currentTenant.name,
            targetId: id
        });
    };

    // 10. Set primary phone number
    const setPrimaryPhoneNumber = async (id: string) => {
        if (!currentTenant?.id) return;
        requireAdminRole();

        const updatedNumbers = currentTenant.phoneNumbers.map((p) => ({
            ...p,
            isPrimary: p.id === id
        }));

        const tenantDocRef = doc(db, "tenants", currentTenant.id);
        await updateDoc(tenantDocRef, {
            phoneNumbers: updatedNumbers,
            updatedAt: new Date()
        });
        void logClientAuditEvent(user, {
            category: "phone",
            action: "phone.primary_changed",
            summary: `Changed primary phone number for "${currentTenant.name}"`,
            tenantId: currentTenant.id,
            tenantName: currentTenant.name,
            targetId: id
        });
    };

    // 11. Add member to organization via backend (handles Auth resolution, verification status & initial A2P opt-in SMS)
    const addMember = async (member: {
        displayName: string;
        email: string;
        phoneNumber?: string;
        role: TenantRole;
        notes?: string;
        sendOptInInvite?: boolean;
    }): Promise<{ optInSmsSent?: boolean; optInSmsError?: string | null }> => {
        if (!currentTenant?.id || !user) {
            throw new Error("You must belong to an active organization.");
        }
        const actorRole = requireAdminRole();
        if (ROLE_RANK[member.role] > ROLE_RANK[actorRole]) {
            throw new Error("You cannot add a member with a role higher than your own.");
        }

        const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
        const res = await fetch(`${getApiBaseUrl()}/api/tenants/${encodeURIComponent(currentTenant.id)}/members`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${idToken}`,
                "X-Firebase-AppCheck": appCheckToken
            },
            body: JSON.stringify({
                displayName: member.displayName.trim(),
                email: member.email.trim().toLowerCase(),
                phoneNumber: member.phoneNumber?.trim() || undefined,
                role: member.role,
                notes: member.notes?.trim() || "",
                sendOptInInvite: member.sendOptInInvite !== false
            })
        });
        const body = (await res.json().catch(() => ({}))) as {
            error?: string;
            optInSmsSent?: boolean;
            optInSmsError?: string | null;
        };
        if (!res.ok) {
            throw new Error(body.error || "Unable to add member.");
        }
        void refreshMembersAuthStatus();
        return { optInSmsSent: body.optInSmsSent, optInSmsError: body.optInSmsError };
    };

    // 12. Update member details (name, phone, role, active, notes)
    const updateMember = async (
        uid: string,
        updates: {
            displayName?: string;
            phoneNumber?: string;
            role?: TenantRole;
            active?: boolean;
            notes?: string;
        }
    ) => {
        if (!currentTenant?.id || !user) return;
        const actorRole = requireAdminRole();
        const targetMember = members.find((m) => m.uid === uid);
        if (targetMember && ROLE_RANK[targetMember.role] > ROLE_RANK[actorRole]) {
            throw new Error("You cannot modify a team member with a higher role than your own.");
        }
        if (updates.role !== undefined && ROLE_RANK[updates.role] > ROLE_RANK[actorRole]) {
            throw new Error("You cannot assign a role higher than your own.");
        }

        const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
        const res = await fetch(
            `${getApiBaseUrl()}/api/tenants/${encodeURIComponent(currentTenant.id)}/members/${encodeURIComponent(uid)}`,
            {
                method: "PATCH",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${idToken}`,
                    "X-Firebase-AppCheck": appCheckToken
                },
                body: JSON.stringify({
                    ...(updates.displayName !== undefined ? { displayName: updates.displayName.trim() } : {}),
                    ...(updates.phoneNumber !== undefined ? { phoneNumber: updates.phoneNumber.trim() } : {}),
                    ...(updates.role !== undefined ? { role: updates.role } : {}),
                    ...(updates.active !== undefined ? { active: Boolean(updates.active) } : {}),
                    ...(updates.notes !== undefined ? { notes: updates.notes.trim() } : {})
                })
            }
        );
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) {
            throw new Error(body.error || "Unable to update team member.");
        }
        void refreshMembersAuthStatus();
    };

    const resendMemberOptIn = async (uid: string): Promise<{ sent: boolean; sid?: string }> => {
        if (!currentTenant?.id || !user) {
            throw new Error("No active organization.");
        }
        requireAdminRole();
        const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
        const res = await fetch(
            `${getApiBaseUrl()}/api/tenants/${encodeURIComponent(currentTenant.id)}/members/${encodeURIComponent(uid)}/resend-optin`,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${idToken}`,
                    "X-Firebase-AppCheck": appCheckToken
                }
            }
        );
        const body = (await res.json().catch(() => ({}))) as { sent?: boolean; sid?: string; error?: string };
        if (!res.ok) {
            throw new Error(body.error || "Unable to send opt-in SMS.");
        }
        void refreshMembersAuthStatus();
        return { sent: Boolean(body.sent), sid: body.sid };
    };

    // 13. Update member role
    const updateMemberRole = async (uid: string, role: TenantRole) => {
        await updateMember(uid, { role });
    };

    // 14. Toggle member active status
    const toggleMemberActive = async (uid: string, active: boolean) => {
        await updateMember(uid, { active });
    };

    // 14. Remove member
    const removeMember = async (uid: string) => {
        if (!currentTenant?.id) return;
        const actorRole = requireAdminRole();
        const targetMember = members.find((m) => m.uid === uid);
        if (targetMember && ROLE_RANK[targetMember.role] > ROLE_RANK[actorRole]) {
            throw new Error("You cannot remove a team member with a higher role than your own.");
        }

        const memberDocRef = doc(db, "tenants", currentTenant.id, "members", uid);
        await deleteDoc(memberDocRef);
        void logClientAuditEvent(user, {
            category: "member",
            action: "member.removed",
            summary: `Removed member ${targetMember?.displayName || uid} from "${currentTenant.name}"`,
            severity: "warning",
            tenantId: currentTenant.id,
            tenantName: currentTenant.name,
            targetId: uid
        });

        const userMembershipRef = doc(db, "users", uid, "memberships", currentTenant.id);
        deleteDoc(userMembershipRef).catch(() => {});
    };

    // 15. Create shareable invite
    const createInvite = async (role: TenantRole): Promise<string> => {
        if (!currentTenant?.id || !user) throw new Error("Organization required.");
        const actorRole = requireAdminRole();
        if (ROLE_RANK[role] > ROLE_RANK[actorRole]) {
            throw new Error("You cannot create an invite for a role higher than your own.");
        }

        const prefix = currentTenant.name
            .slice(0, 3)
            .toUpperCase()
            .replace(/[^A-Z]/g, "PL");
        const code = `${prefix}-${Math.floor(1000 + Math.random() * 9000)}`;

        const now = new Date();
        const exp = new Date();
        exp.setDate(exp.getDate() + 30);

        const inviteData = {
            code,
            role,
            tenantId: currentTenant.id,
            tenantName: currentTenant.name,
            createdBy: user.uid,
            createdAt: now,
            expiresAt: exp,
            status: "active"
        };

        const batch = writeBatch(db);

        // Subcollection
        const inviteDocRef = doc(collection(db, "tenants", currentTenant.id, "invites"));
        batch.set(inviteDocRef, { id: inviteDocRef.id, ...inviteData });

        // Global index
        const globalRef = doc(db, "invites", code);
        batch.set(globalRef, { inviteId: inviteDocRef.id, ...inviteData });

        await batch.commit();
        void logClientAuditEvent(user, {
            category: "invite",
            action: "invite.created",
            summary: `Created invite ${code} (${role}) for "${currentTenant.name}"`,
            tenantId: currentTenant.id,
            tenantName: currentTenant.name,
            targetId: code,
            metadata: { role }
        });
        return code;
    };

    // 16. Revoke invite
    const revokeInvite = async (inviteId: string) => {
        if (!currentTenant?.id) return;

        const invite = invites.find((i) => i.id === inviteId);
        const inviteDocRef = doc(db, "tenants", currentTenant.id, "invites", inviteId);
        await deleteDoc(inviteDocRef);
        void logClientAuditEvent(user, {
            category: "invite",
            action: "invite.revoked",
            summary: `Revoked invite ${invite?.code || inviteId} for "${currentTenant.name}"`,
            severity: "warning",
            tenantId: currentTenant.id,
            tenantName: currentTenant.name,
            targetId: invite?.code || inviteId
        });

        if (invite?.code) {
            deleteDoc(doc(db, "invites", invite.code)).catch(() => {});
        }
    };

    // 17. Join organization by invite code
    const joinOrganizationByCode = async (code: string): Promise<boolean> => {
        if (!user) throw new Error("Must be signed in to join an organization.");

        const cleanCode = code.trim().toUpperCase();
        if (!cleanCode) return false;

        let tenantId = "";
        let tenantName = "";
        let assignedRole: TenantRole = "member";

        // Check global invites collection
        const inviteDocRef = doc(db, "invites", cleanCode);
        const inviteDoc = await getDoc(inviteDocRef);

        if (inviteDoc.exists()) {
            const data = inviteDoc.data();
            tenantId = data.tenantId;
            tenantName = data.tenantName;
            assignedRole = (data.role as TenantRole) || "member";
        } else {
            // Check if matches master inviteCode on tenant
            const q = query(collection(db, "tenants"), where("inviteCode", "==", cleanCode));
            const querySnap = await getDocs(q);
            if (!querySnap.empty) {
                const matchDoc = querySnap.docs[0];
                tenantId = matchDoc.id;
                tenantName = matchDoc.data().name;
                assignedRole = "member";
            } else {
                return false;
            }
        }

        const now = new Date();
        const batch = writeBatch(db);

        // Add to tenant members
        const memberDocRef = doc(db, "tenants", tenantId, "members", user.uid);
        batch.set(
            memberDocRef,
            {
                uid: user.uid,
                displayName: userProfile.displayName || user.displayName || "Member",
                email: userProfile.email || user.email || "",
                phoneNumber: userProfile.phoneNumber || user.phoneNumber || "",
                role: assignedRole,
                active: true,
                joinedAt: now,
                updatedAt: now
            },
            { merge: true }
        );

        // Add to user memberships
        const userMembershipRef = doc(db, "users", user.uid, "memberships", tenantId);
        batch.set(userMembershipRef, {
            tenantId,
            tenantName,
            role: assignedRole,
            joinedAt: now
        });

        await batch.commit();
        void logClientAuditEvent(user, {
            category: "invite",
            action: "invite.joined",
            summary: `Joined "${tenantName}" via code ${cleanCode} (${assignedRole})`,
            tenantId,
            tenantName,
            targetId: cleanCode,
            metadata: { role: assignedRole }
        });

        switchTenant(tenantId);
        return true;
    };

    // 18. Leave organization
    const leaveOrganization = async (tenantId: string) => {
        if (!user) return;

        const memberDocRef = doc(db, "tenants", tenantId, "members", user.uid);
        await deleteDoc(memberDocRef);

        const userMembershipRef = doc(db, "users", user.uid, "memberships", tenantId);
        await deleteDoc(userMembershipRef);
        void logClientAuditEvent(user, {
            category: "member",
            action: "member.left",
            summary: `Left organization (${tenantId})`,
            severity: "warning",
            tenantId,
            targetId: user.uid
        });

        if (currentTenant?.id === tenantId) {
            const remaining = tenants.filter((t) => t.id !== tenantId);
            if (remaining.length > 0) {
                switchTenant(remaining[0].id);
            } else {
                setCurrentTenant(null);
            }
        }
    };

    // 19. Soft delete organization and all its records
    const softDeleteTenant = async (tenantId: string) => {
        if (!user) return;
        const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
        const res = await fetch(`${getApiBaseUrl()}/api/tenants/${encodeURIComponent(tenantId)}`, {
            method: "DELETE",
            headers: {
                Authorization: `Bearer ${idToken}`,
                "X-Firebase-AppCheck": appCheckToken
            }
        });

        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || "Failed to delete organization.");
        }

        try {
            const now = new Date();
            const batch = writeBatch(db);
            batch.set(
                doc(db, "users", user.uid, "memberships", tenantId),
                { isDeleted: true, status: "deleted", deletedAt: now },
                { merge: true }
            );
            batch.set(
                doc(db, "tenants", tenantId),
                { isDeleted: true, status: "deleted", deletedAt: now },
                { merge: true }
            );
            await batch.commit();
        } catch {
            // Handled by backend
        }

        if (currentTenant?.id === tenantId) {
            const remaining = tenants.filter((t) => t.id !== tenantId);
            if (remaining.length > 0) {
                switchTenant(remaining[0].id);
            } else {
                setCurrentTenant(null);
            }
        }
    };

    // 20. Restore soft-deleted organization and its records
    const restoreTenant = async (tenantId: string) => {
        if (!user) return;
        const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
        const res = await fetch(`${getApiBaseUrl()}/api/tenants/${encodeURIComponent(tenantId)}/restore`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${idToken}`,
                "X-Firebase-AppCheck": appCheckToken
            }
        });

        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || "Failed to restore organization.");
        }

        try {
            const batch = writeBatch(db);
            batch.set(
                doc(db, "users", user.uid, "memberships", tenantId),
                { isDeleted: false, status: "active", deletedAt: null },
                { merge: true }
            );
            batch.set(
                doc(db, "tenants", tenantId),
                { isDeleted: false, status: "active", deletedAt: null },
                { merge: true }
            );
            await batch.commit();
        } catch {
            // Handled by backend
        }

        switchTenant(tenantId);
    };

    // 21. Query soft-deleted organizations for current user
    const getDeletedTenants = async () => {
        if (!user) return [];
        try {
            const [appCheckToken, idToken] = await Promise.all([getFirebaseAppCheckToken(), user.getIdToken()]);
            const res = await fetch(`${getApiBaseUrl()}/api/tenants?includeDeleted=true`, {
                headers: {
                    Authorization: `Bearer ${idToken}`,
                    "X-Firebase-AppCheck": appCheckToken
                }
            });
            if (res.ok) {
                const data = await res.json();
                if (Array.isArray(data.tenants)) {
                    return data.tenants
                        .filter((t: { isDeleted?: boolean }) => t.isDeleted === true)
                        .map((t: { id: string; name: string; userRole?: TenantRole; deletedAt?: string }) => ({
                            id: t.id,
                            name: t.name || "Organization",
                            role: t.userRole || "member",
                            deletedAt: t.deletedAt
                        }));
                }
            }
        } catch (e) {
            console.warn("Failed to fetch deleted tenants from API:", e);
        }

        try {
            const snap = await getDocs(collection(db, "users", user.uid, "memberships"));
            return snap.docs
                .filter((d) => d.data().isDeleted === true || d.data().status === "deleted")
                .map((d) => ({
                    id: d.id,
                    name: d.data().tenantName || d.data().name || "Organization",
                    role: (d.data().role as TenantRole) || "member",
                    deletedAt: d.data().deletedAt
                }));
        } catch {
            return [];
        }
    };

    const respondToUserInvite = async (inviteId: string, accept: boolean) => {
        const invite = userInvites.find((i) => i.id === inviteId);
        if (invite && accept) {
            await joinOrganizationByCode(invite.tenantId);
        }
        setUserInvites((prev) => prev.filter((i) => i.id !== inviteId));
    };

    // Listen to per-user SMS read state in Firestore: tenants/{tenantId}/smsReadState/{uid}
    useEffect(() => {
        if (!currentTenant?.id || !user?.uid) {
            setSmsReadUntilByContact({});
            return;
        }

        const readStateRef = doc(db, "tenants", currentTenant.id, "smsReadState", user.uid);
        const unsubscribe = onSnapshot(
            readStateRef,
            (snapshot) => {
                if (snapshot.exists()) {
                    const data = snapshot.data();
                    const map = data?.readUntilByContact;
                    if (map && typeof map === "object") {
                        setSmsReadUntilByContact(map as Record<string, number>);
                    } else {
                        setSmsReadUntilByContact({});
                    }
                } else {
                    setSmsReadUntilByContact({});
                }
            },
            (err) => {
                console.warn("SMS read state listener error:", err);
            }
        );

        return () => unsubscribe();
    }, [currentTenant?.id, user?.uid]);

    const refreshSmsMessages = async () => {
        if (!currentTenant?.id || !user) {
            setSmsMessages([]);
            setSmsError(null);
            setIsLoadingSms(false);
            return;
        }
        setIsLoadingSms(true);
        setSmsError(null);
        try {
            const list = await fetchTwilioTexts(user, currentTenant.id);
            setSmsMessages(list);
        } catch (caught: unknown) {
            setSmsError(caught instanceof Error ? caught.message : "Unable to load text history.");
        } finally {
            setIsLoadingSms(false);
        }
    };

    const smsUserRef = React.useRef(user);
    useEffect(() => {
        smsUserRef.current = user;
    }, [user]);

    // Fetch SMS messages on tenant/user change and poll every 60s when visible for unread badge updates
    useEffect(() => {
        if (isLoadingTenants) return;
        const activeUser = smsUserRef.current;
        if (!currentTenant?.id || !activeUser) {
            setSmsMessages([]);
            setSmsError(null);
            setIsLoadingSms(false);
            return;
        }

        const tenantId = currentTenant.id;
        const controller = new AbortController();
        let lastFetchedAt = Date.now();
        setIsLoadingSms(true);
        setSmsError(null);

        fetchTwilioTexts(activeUser, tenantId, controller.signal)
            .then((list) => {
                setSmsMessages(list);
            })
            .catch((caught: unknown) => {
                if (!controller.signal.aborted) {
                    setSmsError(caught instanceof Error ? caught.message : "Unable to load text history.");
                }
            })
            .finally(() => {
                if (!controller.signal.aborted) setIsLoadingSms(false);
            });

        const refreshSmsInBackground = () => {
            const currentUser = smsUserRef.current;
            if (!currentUser || document.visibilityState === "hidden") return;
            lastFetchedAt = Date.now();
            fetchTwilioTexts(currentUser, tenantId)
                .then((list) => setSmsMessages(list))
                .catch(() => {
                    // Ignore background poll errors
                });
        };

        const handleVisibilityChange = () => {
            if (document.visibilityState === "visible" && Date.now() - lastFetchedAt > 30_000) {
                refreshSmsInBackground();
            }
        };

        const intervalId = window.setInterval(refreshSmsInBackground, 60_000);
        document.addEventListener("visibilitychange", handleVisibilityChange);

        return () => {
            controller.abort();
            window.clearInterval(intervalId);
            document.removeEventListener("visibilitychange", handleVisibilityChange);
        };
    }, [currentTenant?.id, isLoadingTenants, user?.uid]);

    // Compute latest human reply timestamp per contact (outbound-api or outbound-proxy)
    // Auto-replies (outbound-reply) do NOT mark inbound messages as read.
    const latestReplyByContact = React.useMemo(() => {
        const map = new Map<string, number>();
        for (const msg of smsMessages) {
            if ((msg.direction === "outbound-api" || msg.direction === "outbound-proxy") && msg.to) {
                const t = Date.parse(msg.sentAt || msg.createdAt || "") || 0;
                const prev = map.get(msg.to) ?? 0;
                if (t > prev) {
                    map.set(msg.to, t);
                }
            }
        }
        return map;
    }, [smsMessages]);

    const isSmsMessageUnread = (msg: TwilioTextHistoryItem): boolean => {
        if (msg.direction !== "inbound" || !msg.from) return false;
        const msgTime = Date.parse(msg.sentAt || msg.createdAt || "") || 0;
        const repliedUntil = latestReplyByContact.get(msg.from) ?? 0;
        if (msgTime <= repliedUntil) return false;
        const userReadUntil = smsReadUntilByContact[msg.from] ?? 0;
        return msgTime > userReadUntil;
    };

    const unreadSmsCount = React.useMemo(() => {
        let count = 0;
        for (const msg of smsMessages) {
            if (isSmsMessageUnread(msg)) count++;
        }
        return count;
    }, [smsMessages, latestReplyByContact, smsReadUntilByContact]);

    const markContactAsRead = async (contactNumber: string, upToTimestamp?: number) => {
        if (!currentTenant?.id || !user?.uid || !contactNumber) return;

        let maxTime = upToTimestamp ?? 0;
        if (!maxTime) {
            for (const msg of smsMessages) {
                const contact = msg.direction === "inbound" ? msg.from : msg.to;
                if (contact === contactNumber) {
                    const t = Date.parse(msg.sentAt || msg.createdAt || "") || 0;
                    if (t > maxTime) maxTime = t;
                }
            }
        }
        if (!maxTime) maxTime = Date.now();

        const currentRead = smsReadUntilByContact[contactNumber] ?? 0;
        if (maxTime <= currentRead) return;

        setSmsReadUntilByContact((prev) => ({
            ...prev,
            [contactNumber]: maxTime
        }));

        try {
            const readStateRef = doc(db, "tenants", currentTenant.id, "smsReadState", user.uid);
            await setDoc(
                readStateRef,
                {
                    readUntilByContact: {
                        [contactNumber]: maxTime
                    },
                    updatedAt: new Date()
                },
                { merge: true }
            );
        } catch (err) {
            console.warn("Failed to persist SMS read state:", err);
        }
    };

    const markAllSmsAsRead = async () => {
        if (!currentTenant?.id || !user?.uid) return;
        const updates: Record<string, number> = {};

        for (const msg of smsMessages) {
            if (msg.direction === "inbound" && msg.from) {
                const t = Date.parse(msg.sentAt || msg.createdAt || "") || 0;
                const prev = updates[msg.from] ?? smsReadUntilByContact[msg.from] ?? 0;
                if (t > prev) {
                    updates[msg.from] = t;
                }
            }
        }

        if (Object.keys(updates).length === 0) return;

        setSmsReadUntilByContact((prev) => ({ ...prev, ...updates }));

        try {
            const readStateRef = doc(db, "tenants", currentTenant.id, "smsReadState", user.uid);
            await setDoc(
                readStateRef,
                {
                    readUntilByContact: updates,
                    updatedAt: new Date()
                },
                { merge: true }
            );
        } catch (err) {
            console.warn("Failed to mark all SMS as read:", err);
        }
    };

    const prependSmsMessage = (msg: TwilioTextHistoryItem) => {
        setSmsMessages((prev) => [msg, ...prev]);
    };

    return (
        <AppContext.Provider
            value={{
                currentTenant,
                tenants,
                members,
                invites,
                userInvites,
                contacts,
                contactOrganizations,
                isLoadingTenants,
                isLoadingMembers,
                isLoadingContacts,
                saveContact,
                deleteContact,
                saveContactOrganization,
                deleteContactOrganization,
                linkContactsToOrganization,
                switchTenant,
                createOrganization,
                updateOrgSettings,
                addPhoneNumber,
                removePhoneNumber,
                setPrimaryPhoneNumber,
                addMember,
                updateMember,
                resendMemberOptIn,
                refreshMembersAuthStatus,
                updateMemberRole,
                toggleMemberActive,
                removeMember,
                createInvite,
                revokeInvite,
                joinOrganizationByCode,
                leaveOrganization,
                softDeleteTenant,
                restoreTenant,
                getDeletedTenants,
                respondToUserInvite,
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
                smsMessages,
                isLoadingSms,
                smsError,
                unreadSmsCount,
                isSmsMessageUnread,
                markContactAsRead,
                markAllSmsAsRead,
                refreshSmsMessages,
                prependSmsMessage
            }}
        >
            {children}
        </AppContext.Provider>
    );
}

export function useApp() {
    const context = useContext(AppContext);
    if (!context) {
        throw new Error("useApp must be used within an AppProvider");
    }
    return context;
}
