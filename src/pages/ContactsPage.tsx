import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import Navbar from "../components/Navbar";
import Footer from "../components/Footer";
import { ContactFormModal, ContactOrganizationModal, ContactQuickViewModal } from "../components/ContactModals";
import { useApp, type ContactOrganization, type OrgContact } from "../context/AppContext";
import { useWebRTCCall } from "../context/WebRTCCallContext";
import {
    getContactDisplayName,
    getContactFullName,
    getContactInitials,
    getContactsForOrganization,
    normalizeOrgKey
} from "../utils/contacts";
import { formatPhoneDisplay } from "../utils/phone";
import {
    IconAddressBook,
    IconBuilding,
    IconCheckCircle,
    IconEdit,
    IconLink,
    IconMail,
    IconMessageSquare,
    IconPhone,
    IconPlus,
    IconSearch,
    IconTrash
} from "../components/Icons";

export function meta() {
    return [
        { title: "Contacts & Linked Organizations | PartyLine" },
        {
            name: "description",
            content: "Manage organization phone contacts, nicknames, notes, and linked external groups."
        }
    ];
}

type ViewTab = "contacts" | "organizations";

type OrgGroupDisplay = {
    id: string;
    name: string;
    record: ContactOrganization | null;
    contacts: OrgContact[];
};

export default function ContactsPage() {
    const {
        currentTenant,
        isLoadingTenants,
        contacts,
        contactOrganizations,
        isLoadingContacts,
        deleteContact,
        deleteContactOrganization
    } = useApp();
    const { startCall } = useWebRTCCall();
    const navigate = useNavigate();

    const isViewer = currentTenant?.userRole === "viewer";
    const isAdminOrOwner = currentTenant?.userRole === "owner" || currentTenant?.userRole === "admin";

    const [viewTab, setViewTab] = useState<ViewTab>("contacts");
    const [searchQuery, setSearchQuery] = useState("");
    const [orgFilter, setOrgFilter] = useState<string>("all");
    const [toastMessage, setToastMessage] = useState<string | null>(null);

    // Modals
    const [contactModalProps, setContactModalProps] = useState<{
        contact?: OrgContact | null;
        initialOrganization?: string;
        initialLinkedOrgId?: string | null;
    } | null>(null);
    const [orgModalTarget, setOrgModalTarget] = useState<{ org: ContactOrganization | null } | null>(null);
    const [quickViewContact, setQuickViewContact] = useState<OrgContact | null>(null);

    const showToast = (msg: string) => {
        setToastMessage(msg);
        window.setTimeout(() => setToastMessage(null), 3000);
    };

    const orgGroups = useMemo<OrgGroupDisplay[]>(() => {
        const groups = new Map<string, OrgGroupDisplay>();

        for (const org of contactOrganizations) {
            const key = org.id;
            groups.set(key, {
                id: org.id,
                name: org.name,
                record: org,
                contacts: getContactsForOrganization(contacts, org)
            });
        }

        // Include any contact with a string organization not backed by a ContactOrganization doc yet
        for (const c of contacts) {
            if (!c.organization?.trim()) continue;
            const keyNorm = normalizeOrgKey(c.organization);
            const matchedExisting = Array.from(groups.values()).find(
                (g) => (c.linkedOrgId && g.id === c.linkedOrgId) || normalizeOrgKey(g.name) === keyNorm
            );
            if (matchedExisting) {
                if (!matchedExisting.contacts.some((item) => item.id === c.id)) {
                    matchedExisting.contacts.push(c);
                }
            } else {
                const synthKey = `unlinked:${keyNorm}`;
                const existingSynth = groups.get(synthKey);
                if (existingSynth) {
                    existingSynth.contacts.push(c);
                } else {
                    groups.set(synthKey, {
                        id: synthKey,
                        name: c.organization.trim(),
                        record: null,
                        contacts: [c]
                    });
                }
            }
        }

        return Array.from(groups.values()).sort((a, b) => a.name.localeCompare(b.name));
    }, [contactOrganizations, contacts]);

    const filteredContacts = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        return contacts.filter((c) => {
            if (orgFilter !== "all") {
                if (orgFilter === "__none") {
                    if (c.linkedOrgId || c.organization.trim()) return false;
                } else {
                    const selectedGroup = orgGroups.find((g) => g.id === orgFilter);
                    const matchesId = c.linkedOrgId === orgFilter;
                    const matchesName =
                        selectedGroup && normalizeOrgKey(c.organization) === normalizeOrgKey(selectedGroup.name);
                    if (!matchesId && !matchesName) return false;
                }
            }
            if (!q) return true;
            return (
                getContactDisplayName(c).toLowerCase().includes(q) ||
                c.nickname.toLowerCase().includes(q) ||
                c.phoneNumber.toLowerCase().includes(q) ||
                formatPhoneDisplay(c.phoneNumber).toLowerCase().includes(q) ||
                c.email.toLowerCase().includes(q) ||
                c.organization.toLowerCase().includes(q) ||
                c.notes.toLowerCase().includes(q)
            );
        });
    }, [contacts, orgFilter, orgGroups, searchQuery]);

    const filteredOrgGroups = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        if (!q) return orgGroups;
        return orgGroups.filter(
            (g) =>
                g.name.toLowerCase().includes(q) ||
                (g.record?.notes && g.record.notes.toLowerCase().includes(q)) ||
                (g.record?.email && g.record.email.toLowerCase().includes(q)) ||
                g.contacts.some(
                    (c) =>
                        getContactDisplayName(c).toLowerCase().includes(q) ||
                        c.phoneNumber.toLowerCase().includes(q) ||
                        c.nickname.toLowerCase().includes(q)
                )
        );
    }, [orgGroups, searchQuery]);

    const handleDeleteContact = async (contact: OrgContact) => {
        const name = getContactDisplayName(contact);
        if (!window.confirm(`Delete saved contact "${name}" (${formatPhoneDisplay(contact.phoneNumber)})?`)) return;
        await deleteContact(contact.id);
        showToast(`Deleted contact ${name}`);
    };

    const handleDeleteOrg = async (org: ContactOrganization) => {
        if (!window.confirm(`Delete linked organization "${org.name}"? Contacts will remain saved but unlinked.`)) {
            return;
        }
        await deleteContactOrganization(org.id);
        if (orgFilter === org.id) setOrgFilter("all");
        showToast(`Removed organization "${org.name}"`);
    };

    return (
        <div className="flex min-h-screen flex-col bg-slate-950 text-slate-100">
            <Navbar />

            <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-8 sm:px-6">
                {/* Header */}
                <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                    <div>
                        <h1 className="text-3xl font-bold text-white flex items-center gap-2.5">
                            <IconAddressBook className="h-8 w-8 text-blue-500" />
                            Contacts &amp; Linked Organizations
                        </h1>
                        <p className="mt-1 text-xs text-slate-400">
                            {currentTenant
                                ? `Save renters, nicknames, notes, and linked groups for ${currentTenant.name}.`
                                : "Select or join an organization to manage contacts."}
                        </p>
                    </div>

                    {currentTenant && isAdminOrOwner && (
                        <div className="flex flex-wrap items-center gap-2">
                            <button
                                type="button"
                                onClick={() => setOrgModalTarget({ org: null })}
                                className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3.5 py-2 text-xs font-semibold text-indigo-300 hover:bg-indigo-500/20 transition cursor-pointer"
                            >
                                <IconLink className="h-4 w-4" />
                                New Linked Org
                            </button>
                            <button
                                type="button"
                                onClick={() => setContactModalProps({ contact: null })}
                                className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition shadow-lg shadow-blue-500/20 cursor-pointer"
                            >
                                <IconPlus className="h-4 w-4" />
                                New Contact
                            </button>
                        </div>
                    )}
                </div>

                {!currentTenant && !isLoadingTenants ? (
                    <div className="rounded-2xl border border-dashed border-slate-800 p-12 text-center">
                        <IconBuilding className="mx-auto h-12 w-12 text-slate-600 mb-3" />
                        <h3 className="text-lg font-semibold text-white">No active organization</h3>
                        <p className="mt-1 text-xs text-slate-400 max-w-sm mx-auto">
                            Select or create an organization before saving contacts and external rental groups.
                        </p>
                        <Link
                            to="/org/new"
                            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition"
                        >
                            Create or Join Organization
                        </Link>
                    </div>
                ) : (
                    <>
                        {!isAdminOrOwner && currentTenant && (
                            <div className="mb-5 rounded-xl border border-slate-800 bg-slate-900/70 px-4 py-2.5 text-xs text-slate-300">
                                Viewing saved contacts as{" "}
                                <span className="font-semibold capitalize">{currentTenant.userRole}</span>. Organization
                                admins and owners can add, edit, or delete contacts.
                            </div>
                        )}

                        {/* Tabs & Search Toolbar */}
                        <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                            <div className="inline-flex rounded-xl border border-slate-800 bg-slate-900 p-1 self-start">
                                <button
                                    type="button"
                                    onClick={() => setViewTab("contacts")}
                                    className={`flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition ${
                                        viewTab === "contacts"
                                            ? "bg-blue-600 text-white shadow"
                                            : "text-slate-400 hover:text-white"
                                    }`}
                                >
                                    <IconAddressBook className="h-3.5 w-3.5" />
                                    All Contacts ({contacts.length})
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setViewTab("organizations")}
                                    className={`flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition ${
                                        viewTab === "organizations"
                                            ? "bg-indigo-600 text-white shadow"
                                            : "text-slate-400 hover:text-white"
                                    }`}
                                >
                                    <IconLink className="h-3.5 w-3.5" />
                                    Linked Organizations ({orgGroups.length})
                                </button>
                            </div>

                            <div className="flex flex-wrap items-center gap-2.5">
                                {viewTab === "contacts" && orgGroups.length > 0 && (
                                    <select
                                        value={orgFilter}
                                        onChange={(e) => setOrgFilter(e.target.value)}
                                        aria-label="Filter by linked organization"
                                        className="rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 text-xs text-slate-200 focus:border-blue-500 focus:outline-none"
                                    >
                                        <option value="all">All Organizations</option>
                                        {orgGroups.map((g) => (
                                            <option key={g.id} value={g.id}>
                                                {g.name} ({g.contacts.length})
                                            </option>
                                        ))}
                                        <option value="__none">No Organization</option>
                                    </select>
                                )}

                                <div className="relative min-w-64 flex-1 sm:flex-none">
                                    <IconSearch className="absolute left-3.5 top-2.5 h-4 w-4 text-slate-500" />
                                    <input
                                        type="text"
                                        value={searchQuery}
                                        onChange={(e) => setSearchQuery(e.target.value)}
                                        placeholder={
                                            viewTab === "contacts"
                                                ? "Search name, nickname, phone, org..."
                                                : "Search linked organizations or people..."
                                        }
                                        className="w-full rounded-xl border border-slate-800 bg-slate-900 pl-10 pr-4 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                    />
                                </div>
                            </div>
                        </div>

                        {isLoadingContacts || isLoadingTenants ? (
                            <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-12 text-center text-xs text-slate-400">
                                Loading organization contacts...
                            </div>
                        ) : viewTab === "contacts" ? (
                            filteredContacts.length === 0 ? (
                                <div className="rounded-2xl border border-dashed border-slate-800 p-12 text-center">
                                    <IconAddressBook className="mx-auto h-10 w-10 text-slate-600 mb-3" />
                                    <p className="text-sm font-semibold text-white">
                                        {contacts.length === 0
                                            ? "No saved contacts yet"
                                            : "No contacts match your current search or filter"}
                                    </p>
                                    <p className="mt-1 text-xs text-slate-400">
                                        {contacts.length === 0
                                            ? "Save renters ahead of events or bookmark callers directly from SMS Inbox and Call History."
                                            : "Try clearing the search query or switching the organization filter."}
                                    </p>
                                    {contacts.length === 0 && isAdminOrOwner && (
                                        <button
                                            type="button"
                                            onClick={() => setContactModalProps({ contact: null })}
                                            className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition"
                                        >
                                            <IconPlus className="h-4 w-4" />
                                            Create First Contact
                                        </button>
                                    )}
                                </div>
                            ) : (
                                <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                                    {filteredContacts.map((contact) => {
                                        const displayName = getContactDisplayName(contact);
                                        const fullName = getContactFullName(contact);
                                        const orgGroup = orgGroups.find(
                                            (g) =>
                                                (contact.linkedOrgId && g.id === contact.linkedOrgId) ||
                                                (contact.organization &&
                                                    normalizeOrgKey(g.name) === normalizeOrgKey(contact.organization))
                                        );

                                        return (
                                            <div
                                                key={contact.id}
                                                className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-lg hover:border-slate-700 transition"
                                            >
                                                <div>
                                                    <div className="flex items-start justify-between gap-3">
                                                        <button
                                                            type="button"
                                                            onClick={() => setQuickViewContact(contact)}
                                                            className="flex items-center gap-3 min-w-0 text-left group"
                                                        >
                                                            <div className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-blue-500/30 bg-blue-600/15 text-xs font-bold text-blue-200 group-hover:border-blue-400">
                                                                {getContactInitials(contact)}
                                                            </div>
                                                            <div className="min-w-0">
                                                                <h3 className="truncate text-sm font-bold text-white group-hover:text-blue-300">
                                                                    {displayName}
                                                                </h3>
                                                                <p className="truncate font-mono text-xs text-slate-300">
                                                                    {formatPhoneDisplay(contact.phoneNumber)}
                                                                </p>
                                                            </div>
                                                        </button>

                                                        {contact.nickname && fullName && (
                                                            <span className="shrink-0 rounded-full border border-indigo-500/30 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-semibold text-indigo-300">
                                                                {contact.nickname}
                                                            </span>
                                                        )}
                                                    </div>

                                                    <div className="mt-3 space-y-1.5 text-xs">
                                                        {contact.organization && (
                                                            <button
                                                                type="button"
                                                                onClick={() => {
                                                                    if (orgGroup) {
                                                                        setOrgFilter(orgGroup.id);
                                                                        setViewTab("organizations");
                                                                    } else {
                                                                        setQuickViewContact(contact);
                                                                    }
                                                                }}
                                                                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-1 text-[11px] font-medium text-indigo-300 hover:bg-indigo-500/20 transition cursor-pointer"
                                                                title="View all contacts linked to this organization"
                                                            >
                                                                <IconLink className="h-3 w-3" />
                                                                <span>{contact.organization}</span>
                                                                {orgGroup && orgGroup.contacts.length > 1 && (
                                                                    <span className="rounded bg-indigo-500/30 px-1 text-[10px] text-indigo-100">
                                                                        {orgGroup.contacts.length}
                                                                    </span>
                                                                )}
                                                            </button>
                                                        )}

                                                        {contact.email && (
                                                            <p className="flex items-center gap-1.5 text-slate-300 truncate">
                                                                <IconMail className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                                                                <a
                                                                    href={`mailto:${contact.email}`}
                                                                    className="truncate hover:text-blue-300 hover:underline"
                                                                >
                                                                    {contact.email}
                                                                </a>
                                                            </p>
                                                        )}

                                                        {contact.notes && (
                                                            <p className="line-clamp-2 text-xs text-slate-400 leading-relaxed pt-1">
                                                                {contact.notes}
                                                            </p>
                                                        )}
                                                    </div>
                                                </div>

                                                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3">
                                                    {!isViewer ? (
                                                        <div className="flex items-center gap-1.5">
                                                            <button
                                                                type="button"
                                                                onClick={() =>
                                                                    void startCall(contact.phoneNumber, displayName)
                                                                }
                                                                className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20 transition cursor-pointer"
                                                                title={`Call ${displayName}`}
                                                            >
                                                                <IconPhone className="h-3.5 w-3.5" />
                                                                Call
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() =>
                                                                    navigate(
                                                                        `/texts?to=${encodeURIComponent(contact.phoneNumber)}`
                                                                    )
                                                                }
                                                                className="inline-flex items-center gap-1 rounded-lg border border-blue-500/30 bg-blue-500/10 px-2.5 py-1.5 text-xs font-semibold text-blue-300 hover:bg-blue-500/20 transition cursor-pointer"
                                                                title={`Message ${displayName}`}
                                                            >
                                                                <IconMessageSquare className="h-3.5 w-3.5" />
                                                                Message
                                                            </button>
                                                        </div>
                                                    ) : (
                                                        <span className="text-[11px] text-slate-500">Read-only</span>
                                                    )}

                                                    <div className="flex items-center gap-1">
                                                        <button
                                                            type="button"
                                                            onClick={() => setQuickViewContact(contact)}
                                                            className="rounded-lg px-2 py-1 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-white"
                                                        >
                                                            Details
                                                        </button>
                                                        {isAdminOrOwner && (
                                                            <>
                                                                <button
                                                                    type="button"
                                                                    onClick={() => setContactModalProps({ contact })}
                                                                    className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
                                                                    title="Edit contact"
                                                                >
                                                                    <IconEdit className="h-3.5 w-3.5" />
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    onClick={() => void handleDeleteContact(contact)}
                                                                    className="rounded-lg p-1.5 text-slate-400 hover:bg-red-500/10 hover:text-red-400"
                                                                    title="Delete contact"
                                                                >
                                                                    <IconTrash className="h-3.5 w-3.5" />
                                                                </button>
                                                            </>
                                                        )}
                                                    </div>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )
                        ) : filteredOrgGroups.length === 0 ? (
                            <div className="rounded-2xl border border-dashed border-slate-800 p-12 text-center">
                                <IconLink className="mx-auto h-10 w-10 text-slate-600 mb-3" />
                                <p className="text-sm font-semibold text-white">No linked organizations yet</p>
                                <p className="mt-1 text-xs text-slate-400 max-w-md mx-auto">
                                    Link multiple contacts under a shared rental organization (for example, a league or
                                    community group) so every point of contact is viewable in one place.
                                </p>
                                {isAdminOrOwner && (
                                    <button
                                        type="button"
                                        onClick={() => setOrgModalTarget({ org: null })}
                                        className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 transition"
                                    >
                                        <IconPlus className="h-4 w-4" />
                                        Create Linked Organization
                                    </button>
                                )}
                            </div>
                        ) : (
                            <div className="space-y-4">
                                {filteredOrgGroups.map((group) => (
                                    <div
                                        key={group.id}
                                        className="rounded-2xl border border-slate-800 bg-slate-900/90 p-5 shadow-lg"
                                    >
                                        <div className="flex flex-col gap-3 border-b border-slate-800 pb-4 sm:flex-row sm:items-start sm:justify-between">
                                            <div className="space-y-1">
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <IconBuilding className="h-5 w-5 text-indigo-400" />
                                                    <h2 className="text-lg font-bold text-white">{group.name}</h2>
                                                    <span className="rounded-full border border-indigo-500/30 bg-indigo-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-200">
                                                        {group.contacts.length} contact
                                                        {group.contacts.length === 1 ? "" : "s"}
                                                    </span>
                                                </div>
                                                {group.record && (
                                                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-300 pt-0.5">
                                                        {group.record.phone && (
                                                            <span className="inline-flex items-center gap-1.5 font-mono">
                                                                {formatPhoneDisplay(group.record.phone)}
                                                                {!isViewer && (
                                                                    <>
                                                                        <button
                                                                            type="button"
                                                                            onClick={() =>
                                                                                void startCall(
                                                                                    group.record!.phone,
                                                                                    group.name
                                                                                )
                                                                            }
                                                                            className="rounded p-1 text-emerald-300 hover:bg-emerald-500/15"
                                                                            title={`Call ${group.name}`}
                                                                        >
                                                                            <IconPhone className="h-3.5 w-3.5" />
                                                                        </button>
                                                                        <button
                                                                            type="button"
                                                                            onClick={() =>
                                                                                navigate(
                                                                                    `/texts?to=${encodeURIComponent(group.record!.phone)}`
                                                                                )
                                                                            }
                                                                            className="rounded p-1 text-blue-300 hover:bg-blue-500/15"
                                                                            title={`Message ${group.name}`}
                                                                        >
                                                                            <IconMessageSquare className="h-3.5 w-3.5" />
                                                                        </button>
                                                                    </>
                                                                )}
                                                            </span>
                                                        )}
                                                        {group.record.email && (
                                                            <a
                                                                href={`mailto:${group.record.email}`}
                                                                className="text-blue-400 hover:underline"
                                                            >
                                                                {group.record.email}
                                                            </a>
                                                        )}
                                                        {group.record.website && (
                                                            <span className="text-slate-400">
                                                                {group.record.website}
                                                            </span>
                                                        )}
                                                    </div>
                                                )}
                                                {group.record?.notes && (
                                                    <p className="text-xs text-slate-400 pt-1">{group.record.notes}</p>
                                                )}
                                            </div>

                                            {isAdminOrOwner && (
                                                <div className="flex flex-wrap items-center gap-2 shrink-0">
                                                    <button
                                                        type="button"
                                                        onClick={() =>
                                                            setContactModalProps({
                                                                contact: null,
                                                                initialOrganization: group.name,
                                                                initialLinkedOrgId: group.record?.id ?? null
                                                            })
                                                        }
                                                        className="inline-flex items-center gap-1 rounded-xl border border-blue-500/30 bg-blue-500/10 px-3 py-1.5 text-xs font-semibold text-blue-300 hover:bg-blue-500/20 transition"
                                                    >
                                                        <IconPlus className="h-3.5 w-3.5" />
                                                        Add Contact
                                                    </button>
                                                    {group.record && (
                                                        <>
                                                            <button
                                                                type="button"
                                                                onClick={() => setOrgModalTarget({ org: group.record })}
                                                                className="inline-flex items-center gap-1 rounded-xl border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 transition"
                                                            >
                                                                <IconEdit className="h-3.5 w-3.5" />
                                                                Edit / Link
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() => void handleDeleteOrg(group.record!)}
                                                                className="rounded-xl p-1.5 text-slate-400 hover:bg-red-500/10 hover:text-red-400"
                                                                title="Delete linked organization"
                                                            >
                                                                <IconTrash className="h-3.5 w-3.5" />
                                                            </button>
                                                        </>
                                                    )}
                                                </div>
                                            )}
                                        </div>

                                        {group.contacts.length === 0 ? (
                                            <p className="pt-4 text-xs text-slate-400">
                                                No contacts linked to {group.name} yet.
                                            </p>
                                        ) : (
                                            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                                                {group.contacts.map((member) => {
                                                    const memberName = getContactDisplayName(member);
                                                    const fullName = getContactFullName(member);
                                                    return (
                                                        <div
                                                            key={member.id}
                                                            className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3 hover:border-slate-700 transition"
                                                        >
                                                            <button
                                                                type="button"
                                                                onClick={() => setQuickViewContact(member)}
                                                                className="min-w-0 flex-1 text-left"
                                                            >
                                                                <div className="flex items-center gap-1.5">
                                                                    <span className="truncate text-xs font-bold text-white hover:text-blue-300">
                                                                        {memberName}
                                                                    </span>
                                                                    {member.nickname && fullName && (
                                                                        <span className="rounded bg-indigo-500/15 px-1.5 py-0.2 text-[10px] text-indigo-300 truncate">
                                                                            {member.nickname}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                                <p className="truncate font-mono text-[11px] text-slate-300 mt-0.5">
                                                                    {formatPhoneDisplay(member.phoneNumber)}
                                                                </p>
                                                                {member.email && (
                                                                    <p className="truncate text-[11px] text-slate-400">
                                                                        {member.email}
                                                                    </p>
                                                                )}
                                                            </button>

                                                            {!isViewer && (
                                                                <div className="flex items-center gap-1 shrink-0">
                                                                    <button
                                                                        type="button"
                                                                        onClick={() =>
                                                                            void startCall(
                                                                                member.phoneNumber,
                                                                                memberName
                                                                            )
                                                                        }
                                                                        className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-1.5 text-emerald-300 hover:bg-emerald-500/20 transition cursor-pointer"
                                                                        title={`Call ${memberName}`}
                                                                    >
                                                                        <IconPhone className="h-3.5 w-3.5" />
                                                                    </button>
                                                                    <button
                                                                        type="button"
                                                                        onClick={() =>
                                                                            navigate(
                                                                                `/texts?to=${encodeURIComponent(member.phoneNumber)}`
                                                                            )
                                                                        }
                                                                        className="rounded-lg border border-blue-500/30 bg-blue-500/10 p-1.5 text-blue-300 hover:bg-blue-500/20 transition cursor-pointer"
                                                                        title={`Message ${memberName}`}
                                                                    >
                                                                        <IconMessageSquare className="h-3.5 w-3.5" />
                                                                    </button>
                                                                </div>
                                                            )}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}
                    </>
                )}
            </main>

            <Footer />

            {contactModalProps && (
                <ContactFormModal
                    contact={contactModalProps.contact}
                    initialOrganization={contactModalProps.initialOrganization}
                    initialLinkedOrgId={contactModalProps.initialLinkedOrgId}
                    onClose={() => setContactModalProps(null)}
                    onSaved={(_id, summary) => showToast(`Saved contact ${summary.displayName}`)}
                />
            )}

            {orgModalTarget && (
                <ContactOrganizationModal
                    organization={orgModalTarget.org}
                    onClose={() => setOrgModalTarget(null)}
                    onSaved={() => showToast("Saved linked organization")}
                />
            )}

            {quickViewContact && (
                <ContactQuickViewModal
                    contact={quickViewContact}
                    onClose={() => setQuickViewContact(null)}
                    onEditContact={(c) => setContactModalProps({ contact: c })}
                />
            )}

            {toastMessage && (
                <div className="fixed bottom-6 right-6 z-50 flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-900 px-4 py-3 text-sm text-white shadow-2xl">
                    <IconCheckCircle className="h-5 w-5 text-emerald-400" />
                    <span>{toastMessage}</span>
                </div>
            )}
        </div>
    );
}
