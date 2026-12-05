import { useMemo, useState, type SyntheticEvent } from "react";
import { useNavigate } from "react-router";
import { useApp, type ContactOrganization, type OrgContact } from "../context/AppContext";
import { useWebRTCCall } from "../context/WebRTCCallContext";
import {
    findContactByPhone,
    findOrganizationForContact,
    getContactDisplayName,
    getContactFullName,
    getContactInitials,
    getContactsForOrganization,
    normalizeOrgKey
} from "../utils/contacts";
import { formatPhoneDisplay, normalizePhoneNumber } from "../utils/phone";
import {
    IconAddressBook,
    IconBuilding,
    IconEdit,
    IconLink,
    IconMail,
    IconMessageSquare,
    IconPhone,
    IconTrash,
    IconUserPlus
} from "./Icons";

export function ContactFormModal({
    contact,
    initialPhone = "",
    initialFirstName = "",
    initialLastName = "",
    initialNickname = "",
    initialOrganization = "",
    initialLinkedOrgId = null,
    initialNotes = "",
    title,
    onClose,
    onSaved
}: {
    contact?: OrgContact | null;
    initialPhone?: string;
    initialFirstName?: string;
    initialLastName?: string;
    initialNickname?: string;
    initialOrganization?: string;
    initialLinkedOrgId?: string | null;
    initialNotes?: string;
    title?: string;
    onClose: () => void;
    onSaved?: (contactId: string, summary: { displayName: string; phoneNumber: string }) => void;
}) {
    const { saveContact, contactOrganizations } = useApp();

    const [phoneNumber, setPhoneNumber] = useState(contact?.phoneNumber ?? initialPhone);
    const [nickname, setNickname] = useState(contact?.nickname ?? initialNickname);
    const [firstName, setFirstName] = useState(contact?.firstName ?? initialFirstName);
    const [lastName, setLastName] = useState(contact?.lastName ?? initialLastName);
    const [email, setEmail] = useState(contact?.email ?? "");
    const [organization, setOrganization] = useState(contact?.organization ?? initialOrganization);
    const [linkedOrgId, setLinkedOrgId] = useState<string | null>(contact?.linkedOrgId ?? initialLinkedOrgId);
    const [notes, setNotes] = useState(contact?.notes ?? initialNotes);
    const [error, setError] = useState<string | null>(null);
    const [isSaving, setIsSaving] = useState(false);

    const matchingExistingOrg = useMemo(() => {
        if (!organization.trim()) return undefined;
        const key = normalizeOrgKey(organization);
        return contactOrganizations.find((o) => normalizeOrgKey(o.name) === key);
    }, [organization, contactOrganizations]);

    async function handleSubmit(e: SyntheticEvent) {
        e.preventDefault();
        setError(null);
        setIsSaving(true);
        try {
            const normalized = normalizePhoneNumber(phoneNumber);
            if (!normalized) {
                throw new Error("Please enter a valid phone number (e.g., (617) 555-0142 or +16175550142).");
            }
            const id = await saveContact(
                {
                    phoneNumber: normalized,
                    nickname,
                    firstName,
                    lastName,
                    email,
                    organization,
                    linkedOrgId: matchingExistingOrg ? matchingExistingOrg.id : linkedOrgId,
                    notes
                },
                contact?.id
            );
            const displayName = getContactDisplayName({
                firstName,
                lastName,
                nickname,
                organization,
                phoneNumber: normalized
            });
            onSaved?.(id, { displayName, phoneNumber: normalized });
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Unable to save contact.");
        } finally {
            setIsSaving(false);
        }
    }

    const inputClass =
        "w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none";

    return (
        <div
            className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 sm:items-center backdrop-blur-sm"
            onClick={onClose}
        >
            <form
                onSubmit={handleSubmit}
                onClick={(e) => e.stopPropagation()}
                className="max-h-[90vh] w-full overflow-y-auto rounded-2xl border border-slate-800 bg-slate-900 p-6 sm:max-w-lg shadow-2xl"
            >
                <div className="mb-4 flex items-center justify-between gap-2">
                    <h2 className="text-lg font-bold text-white flex items-center gap-2">
                        <IconAddressBook className="h-5 w-5 text-blue-400" />
                        {title || (contact ? "Edit Contact" : initialPhone ? "Save Number" : "New Contact")}
                    </h2>
                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-lg px-2 py-1 text-xs text-slate-400 hover:bg-slate-800 hover:text-white"
                    >
                        ✕
                    </button>
                </div>

                <div className="space-y-3.5">
                    <div>
                        <label className="mb-1 block text-xs font-semibold text-slate-300">
                            Phone Number <span className="text-red-400">*</span>
                        </label>
                        <input
                            type="tel"
                            required
                            value={phoneNumber}
                            onChange={(e) => setPhoneNumber(e.target.value)}
                            placeholder="+1 (617) 555-0142"
                            className={`${inputClass} font-mono`}
                        />
                    </div>

                    <div>
                        <label className="mb-1 block text-xs font-semibold text-slate-300">
                            Nickname / Label <span className="font-normal text-slate-500">(Optional)</span>
                        </label>
                        <input
                            type="text"
                            value={nickname}
                            onChange={(e) => setNickname(e.target.value)}
                            placeholder="e.g. Coach Mike, Rental Coordinator, Sound Tech"
                            className={inputClass}
                        />
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                        <div>
                            <label className="mb-1 block text-xs font-semibold text-slate-300">
                                First Name <span className="font-normal text-slate-500">(Optional)</span>
                            </label>
                            <input
                                type="text"
                                value={firstName}
                                onChange={(e) => setFirstName(e.target.value)}
                                placeholder="Jane"
                                className={inputClass}
                            />
                        </div>
                        <div>
                            <label className="mb-1 block text-xs font-semibold text-slate-300">
                                Last Name <span className="font-normal text-slate-500">(Optional)</span>
                            </label>
                            <input
                                type="text"
                                value={lastName}
                                onChange={(e) => setLastName(e.target.value)}
                                placeholder="Doe"
                                className={inputClass}
                            />
                        </div>
                    </div>

                    <div>
                        <label className="mb-1 block text-xs font-semibold text-slate-300">
                            Email Address <span className="font-normal text-slate-500">(Optional)</span>
                        </label>
                        <input
                            type="email"
                            value={email}
                            onChange={(e) => setEmail(e.target.value)}
                            placeholder="jane.doe@example.org"
                            className={inputClass}
                        />
                    </div>

                    <div>
                        <label className="mb-1 block text-xs font-semibold text-slate-300">
                            Organization{" "}
                            <span className="font-normal text-slate-500">(Optional · Links shared contacts)</span>
                        </label>
                        <input
                            type="text"
                            list="partyline-contact-org-options"
                            value={organization}
                            onChange={(e) => {
                                const val = e.target.value;
                                setOrganization(val);
                                const matched = contactOrganizations.find(
                                    (o) => normalizeOrgKey(o.name) === normalizeOrgKey(val)
                                );
                                setLinkedOrgId(matched ? matched.id : null);
                            }}
                            placeholder="e.g. Somerville Youth Soccer"
                            className={inputClass}
                        />
                        <datalist id="partyline-contact-org-options">
                            {contactOrganizations.map((org) => (
                                <option key={org.id} value={org.name} />
                            ))}
                        </datalist>

                        {contactOrganizations.length > 0 && (
                            <div className="mt-2 flex flex-wrap gap-1.5">
                                {contactOrganizations.slice(0, 6).map((org) => {
                                    const isSelected =
                                        linkedOrgId === org.id ||
                                        normalizeOrgKey(organization) === normalizeOrgKey(org.name);
                                    return (
                                        <button
                                            key={org.id}
                                            type="button"
                                            onClick={() => {
                                                setOrganization(org.name);
                                                setLinkedOrgId(org.id);
                                            }}
                                            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition ${
                                                isSelected
                                                    ? "border-blue-500/50 bg-blue-500/20 text-blue-200"
                                                    : "border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600 hover:text-slate-200"
                                            }`}
                                        >
                                            <IconLink className="h-3 w-3" />
                                            {org.name}
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                        <p className="mt-1 text-[11px] text-slate-400">
                            {matchingExistingOrg
                                ? `Links with "${matchingExistingOrg.name}" so you can view all contacts from this group together.`
                                : organization.trim()
                                  ? `Saving will create and link the "${organization.trim()}" organization group.`
                                  : "Pick an existing organization or type a new name to link related contacts."}
                        </p>
                    </div>

                    <div>
                        <label className="mb-1 block text-xs font-semibold text-slate-300">
                            Notes <span className="font-normal text-slate-500">(Optional)</span>
                        </label>
                        <textarea
                            rows={3}
                            value={notes}
                            onChange={(e) => setNotes(e.target.value)}
                            placeholder="Access codes, equipment needs, preferred contact times..."
                            className={inputClass}
                        />
                    </div>
                </div>

                {error && (
                    <p className="mt-3 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                        {error}
                    </p>
                )}

                <div className="mt-5 flex justify-end gap-2 border-t border-slate-800 pt-3">
                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-xl px-4 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800"
                    >
                        Cancel
                    </button>
                    <button
                        type="submit"
                        disabled={isSaving}
                        className="rounded-xl bg-blue-600 px-5 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition shadow disabled:opacity-50"
                    >
                        {isSaving ? "Saving..." : contact ? "Save Changes" : "Save Contact"}
                    </button>
                </div>
            </form>
        </div>
    );
}

export function ContactOrganizationModal({
    organization,
    onClose,
    onSaved
}: {
    organization?: ContactOrganization | null;
    onClose: () => void;
    onSaved?: (orgId: string) => void;
}) {
    const { contacts, saveContactOrganization, linkContactsToOrganization } = useApp();

    const [name, setName] = useState(organization?.name ?? "");
    const [phone, setPhone] = useState(organization?.phone ?? "");
    const [email, setEmail] = useState(organization?.email ?? "");
    const [website, setWebsite] = useState(organization?.website ?? "");
    const [notes, setNotes] = useState(organization?.notes ?? "");
    const [selectedContactIds, setSelectedContactIds] = useState<string[]>(() => {
        if (!organization) return [];
        return getContactsForOrganization(contacts, organization).map((c) => c.id);
    });
    const [error, setError] = useState<string | null>(null);
    const [isSaving, setIsSaving] = useState(false);

    const toggleContactSelection = (id: string) => {
        setSelectedContactIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
    };

    async function handleSubmit(e: SyntheticEvent) {
        e.preventDefault();
        setError(null);
        setIsSaving(true);
        try {
            const orgId = await saveContactOrganization({ name, phone, email, website, notes }, organization?.id);
            const previouslyLinked = organization
                ? new Set(getContactsForOrganization(contacts, organization).map((c) => c.id))
                : new Set<string>();
            const newlyLinked = selectedContactIds.filter((id) => !previouslyLinked.has(id));
            if (newlyLinked.length > 0) {
                await linkContactsToOrganization(newlyLinked, orgId);
            }
            onSaved?.(orgId);
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : "Unable to save organization.");
        } finally {
            setIsSaving(false);
        }
    }

    const inputClass =
        "w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none";

    return (
        <div
            className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 sm:items-center backdrop-blur-sm"
            onClick={onClose}
        >
            <form
                onSubmit={handleSubmit}
                onClick={(e) => e.stopPropagation()}
                className="max-h-[90vh] w-full overflow-y-auto rounded-2xl border border-slate-800 bg-slate-900 p-6 sm:max-w-lg shadow-2xl"
            >
                <div className="mb-4 flex items-center justify-between gap-2">
                    <h2 className="text-lg font-bold text-white flex items-center gap-2">
                        <IconBuilding className="h-5 w-5 text-indigo-400" />
                        {organization ? "Edit Linked Organization" : "New Linked Organization"}
                    </h2>
                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-lg px-2 py-1 text-xs text-slate-400 hover:bg-slate-800 hover:text-white"
                    >
                        ✕
                    </button>
                </div>

                <div className="space-y-3.5">
                    <div>
                        <label className="mb-1 block text-xs font-semibold text-slate-300">
                            Organization Name <span className="text-red-400">*</span>
                        </label>
                        <input
                            type="text"
                            required
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                            placeholder="e.g. Somerville Youth Soccer"
                            className={inputClass}
                        />
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                        <div>
                            <label className="mb-1 block text-xs font-semibold text-slate-300">
                                Main Phone <span className="font-normal text-slate-500">(Optional)</span>
                            </label>
                            <input
                                type="tel"
                                value={phone}
                                onChange={(e) => setPhone(e.target.value)}
                                placeholder="+1 (617) 555-0100"
                                className={`${inputClass} font-mono`}
                            />
                        </div>
                        <div>
                            <label className="mb-1 block text-xs font-semibold text-slate-300">
                                Main Email <span className="font-normal text-slate-500">(Optional)</span>
                            </label>
                            <input
                                type="email"
                                value={email}
                                onChange={(e) => setEmail(e.target.value)}
                                placeholder="info@organization.org"
                                className={inputClass}
                            />
                        </div>
                    </div>

                    <div>
                        <label className="mb-1 block text-xs font-semibold text-slate-300">
                            Website <span className="font-normal text-slate-500">(Optional)</span>
                        </label>
                        <input
                            type="text"
                            value={website}
                            onChange={(e) => setWebsite(e.target.value)}
                            placeholder="https://organization.org"
                            className={inputClass}
                        />
                    </div>

                    <div>
                        <label className="mb-1 block text-xs font-semibold text-slate-300">
                            Notes <span className="font-normal text-slate-500">(Optional)</span>
                        </label>
                        <textarea
                            rows={2}
                            value={notes}
                            onChange={(e) => setNotes(e.target.value)}
                            placeholder="Insurance info, regular rental schedule, billing notes..."
                            className={inputClass}
                        />
                    </div>

                    {contacts.length > 0 && (
                        <div>
                            <label className="mb-1.5 block text-xs font-semibold text-slate-300">
                                Link Existing Contacts <span className="font-normal text-slate-500">(Optional)</span>
                            </label>
                            <div className="max-h-40 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950/70 p-2 space-y-1">
                                {contacts.map((c) => {
                                    const checked = selectedContactIds.includes(c.id);
                                    return (
                                        <label
                                            key={c.id}
                                            className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs hover:bg-slate-800/70"
                                        >
                                            <div className="flex items-center gap-2 min-w-0">
                                                <input
                                                    type="checkbox"
                                                    checked={checked}
                                                    onChange={() => toggleContactSelection(c.id)}
                                                    className="rounded border-slate-600 bg-slate-900 text-blue-600 focus:ring-blue-500"
                                                />
                                                <span className="truncate font-medium text-slate-200">
                                                    {getContactDisplayName(c)}
                                                </span>
                                                {c.nickname && getContactFullName(c) && (
                                                    <span className="text-[11px] text-slate-400 truncate">
                                                        ({c.nickname})
                                                    </span>
                                                )}
                                            </div>
                                            <span className="shrink-0 font-mono text-[11px] text-slate-400">
                                                {formatPhoneDisplay(c.phoneNumber)}
                                            </span>
                                        </label>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                </div>

                {error && (
                    <p className="mt-3 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                        {error}
                    </p>
                )}

                <div className="mt-5 flex justify-end gap-2 border-t border-slate-800 pt-3">
                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-xl px-4 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800"
                    >
                        Cancel
                    </button>
                    <button
                        type="submit"
                        disabled={isSaving}
                        className="rounded-xl bg-indigo-600 px-5 py-2 text-xs font-semibold text-white hover:bg-indigo-500 transition shadow disabled:opacity-50"
                    >
                        {isSaving ? "Saving..." : organization ? "Save Organization" : "Create Organization"}
                    </button>
                </div>
            </form>
        </div>
    );
}

export function ContactQuickViewModal({
    contact: initialContact,
    eventContext,
    onClose,
    onEditContact
}: {
    contact: OrgContact;
    eventContext?: string;
    onClose: () => void;
    onEditContact?: (contact: OrgContact) => void;
}) {
    const { currentTenant, contacts, contactOrganizations, deleteContact } = useApp();
    const { startCall } = useWebRTCCall();
    const navigate = useNavigate();
    const [activeContact, setActiveContact] = useState<OrgContact>(initialContact);
    const [isDeleting, setIsDeleting] = useState(false);

    const isViewer = currentTenant?.userRole === "viewer";
    const isAdminOrOwner = currentTenant?.userRole === "owner" || currentTenant?.userRole === "admin";

    // Keep activeContact synced with live Firestore state
    const liveContact = contacts.find((c) => c.id === activeContact.id) ?? activeContact;
    const displayName = getContactDisplayName(liveContact);
    const fullName = getContactFullName(liveContact);
    const linkedOrg = findOrganizationForContact(liveContact, contactOrganizations);

    const orgContacts = useMemo(() => {
        if (linkedOrg) {
            return getContactsForOrganization(contacts, linkedOrg);
        }
        if (liveContact.organization?.trim()) {
            const key = normalizeOrgKey(liveContact.organization);
            return contacts.filter((c) => c.organization && normalizeOrgKey(c.organization) === key);
        }
        return [];
    }, [contacts, linkedOrg, liveContact.organization]);

    const otherOrgContacts = orgContacts.filter((c) => c.id !== liveContact.id);

    const handleMessage = (phone: string) => {
        onClose();
        navigate(`/texts?to=${encodeURIComponent(phone)}`);
    };

    const handleCall = (phone: string, label?: string) => {
        onClose();
        void startCall(phone, label, eventContext);
    };

    const handleDelete = async () => {
        if (!window.confirm(`Delete saved contact "${displayName}"?`)) return;
        setIsDeleting(true);
        try {
            await deleteContact(liveContact.id);
            onClose();
        } finally {
            setIsDeleting(false);
        }
    };

    return (
        <div
            className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 sm:items-center backdrop-blur-sm"
            onClick={onClose}
        >
            <div
                onClick={(e) => e.stopPropagation()}
                className="max-h-[90vh] w-full overflow-y-auto rounded-2xl border border-slate-800 bg-slate-900 p-6 sm:max-w-lg shadow-2xl space-y-5"
            >
                <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                        <div className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl border border-blue-500/30 bg-blue-600/20 text-sm font-bold text-blue-200">
                            {getContactInitials(liveContact)}
                        </div>
                        <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                                <h2 className="text-lg font-bold text-white truncate">{displayName}</h2>
                                {liveContact.nickname && fullName && (
                                    <span className="rounded-full border border-indigo-500/30 bg-indigo-500/15 px-2 py-0.5 text-[11px] font-medium text-indigo-300">
                                        {liveContact.nickname}
                                    </span>
                                )}
                            </div>
                            <p className="font-mono text-xs text-slate-300">
                                {formatPhoneDisplay(liveContact.phoneNumber)}
                            </p>
                        </div>
                    </div>

                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-lg px-2 py-1 text-xs text-slate-400 hover:bg-slate-800 hover:text-white"
                    >
                        ✕
                    </button>
                </div>

                {/* Primary Actions */}
                {!isViewer && (
                    <div className="flex flex-wrap gap-2">
                        <button
                            type="button"
                            onClick={() => handleCall(liveContact.phoneNumber, displayName)}
                            className="flex-1 min-w-32 inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600/20 border border-emerald-500/30 px-3.5 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-600/30 transition cursor-pointer"
                        >
                            <IconPhone className="h-4 w-4" />
                            Call Contact
                        </button>
                        <button
                            type="button"
                            onClick={() => handleMessage(liveContact.phoneNumber)}
                            className="flex-1 min-w-32 inline-flex items-center justify-center gap-1.5 rounded-xl bg-blue-600/20 border border-blue-500/30 px-3.5 py-2 text-xs font-semibold text-blue-300 hover:bg-blue-600/30 transition cursor-pointer"
                        >
                            <IconMessageSquare className="h-4 w-4" />
                            Send SMS
                        </button>
                    </div>
                )}

                {/* Details */}
                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-2.5 text-xs">
                    {liveContact.email && (
                        <div className="flex items-center justify-between gap-2">
                            <span className="text-slate-400">Email</span>
                            <a
                                href={`mailto:${liveContact.email}`}
                                className="inline-flex items-center gap-1.5 text-blue-400 hover:underline truncate"
                            >
                                <IconMail className="h-3.5 w-3.5 shrink-0" />
                                {liveContact.email}
                            </a>
                        </div>
                    )}
                    {(linkedOrg?.name || liveContact.organization) && (
                        <div className="flex items-center justify-between gap-2">
                            <span className="text-slate-400">Organization</span>
                            <span className="inline-flex items-center gap-1.5 font-semibold text-indigo-300">
                                <IconBuilding className="h-3.5 w-3.5 shrink-0" />
                                {linkedOrg?.name || liveContact.organization}
                            </span>
                        </div>
                    )}
                    {liveContact.notes && (
                        <div className="pt-2 border-t border-slate-800">
                            <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1">
                                Notes
                            </p>
                            <p className="whitespace-pre-wrap text-slate-200 leading-relaxed">{liveContact.notes}</p>
                        </div>
                    )}
                    {!liveContact.email && !liveContact.organization && !liveContact.notes && (
                        <p className="text-slate-500 italic">No additional email, organization, or notes saved yet.</p>
                    )}
                </div>

                {/* Linked Organization Contacts */}
                {(linkedOrg || liveContact.organization) && (
                    <div className="rounded-xl border border-indigo-500/20 bg-indigo-950/15 p-4 space-y-3">
                        <div className="flex items-center justify-between gap-2">
                            <h3 className="text-xs font-bold uppercase tracking-wider text-indigo-300 flex items-center gap-1.5">
                                <IconLink className="h-3.5 w-3.5" />
                                Other Contacts at {linkedOrg?.name || liveContact.organization}
                            </h3>
                            <span className="rounded-full bg-indigo-500/20 px-2 py-0.5 text-[10px] font-semibold text-indigo-200">
                                {orgContacts.length} total
                            </span>
                        </div>
                        {linkedOrg?.notes && <p className="text-xs text-slate-300">{linkedOrg.notes}</p>}

                        {otherOrgContacts.length === 0 ? (
                            <p className="text-xs text-slate-400">
                                No other contacts are linked to this organization yet.
                            </p>
                        ) : (
                            <div className="space-y-2">
                                {otherOrgContacts.map((sibling) => {
                                    const siblingName = getContactDisplayName(sibling);
                                    return (
                                        <div
                                            key={sibling.id}
                                            className="flex items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/90 px-3 py-2"
                                        >
                                            <button
                                                type="button"
                                                onClick={() => setActiveContact(sibling)}
                                                className="min-w-0 flex-1 text-left"
                                            >
                                                <p className="truncate text-xs font-semibold text-white hover:text-blue-300">
                                                    {siblingName}
                                                </p>
                                                <p className="truncate font-mono text-[11px] text-slate-400">
                                                    {formatPhoneDisplay(sibling.phoneNumber)}
                                                    {sibling.nickname && getContactFullName(sibling)
                                                        ? ` · ${sibling.nickname}`
                                                        : ""}
                                                </p>
                                            </button>
                                            {!isViewer && (
                                                <div className="flex items-center gap-1 shrink-0">
                                                    <button
                                                        type="button"
                                                        onClick={() => handleCall(sibling.phoneNumber, siblingName)}
                                                        className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-1.5 text-emerald-300 hover:bg-emerald-500/20 transition cursor-pointer"
                                                        title={`Call ${siblingName}`}
                                                    >
                                                        <IconPhone className="h-3.5 w-3.5" />
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => handleMessage(sibling.phoneNumber)}
                                                        className="rounded-lg border border-blue-500/30 bg-blue-500/10 p-1.5 text-blue-300 hover:bg-blue-500/20 transition cursor-pointer"
                                                        title={`Message ${siblingName}`}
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
                )}

                <div className="flex items-center justify-between gap-2 border-t border-slate-800 pt-3">
                    {isAdminOrOwner ? (
                        <div className="flex items-center gap-2">
                            {onEditContact && (
                                <button
                                    type="button"
                                    onClick={() => {
                                        onClose();
                                        onEditContact(liveContact);
                                    }}
                                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 transition"
                                >
                                    <IconEdit className="h-3.5 w-3.5" />
                                    Edit Contact
                                </button>
                            )}
                            <button
                                type="button"
                                disabled={isDeleting}
                                onClick={handleDelete}
                                className="inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-semibold text-red-400 hover:bg-red-500/10 transition disabled:opacity-50"
                            >
                                <IconTrash className="h-3.5 w-3.5" />
                                Delete
                            </button>
                        </div>
                    ) : (
                        <span className="text-[11px] text-slate-500">Organization admins can edit saved contacts.</span>
                    )}
                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-xl px-4 py-1.5 text-xs font-semibold text-slate-300 hover:bg-slate-800"
                    >
                        Close
                    </button>
                </div>
            </div>
        </div>
    );
}

/**
 * Compact clickable icon strip (Call, Message, and View/Save Contact) for any phone number
 * displayed inside SMS Inbox, Call History, Events, or Linked Org cards.
 */
export function ContactActionIcons({
    phoneNumber,
    fallbackName,
    eventContext,
    showCall = true,
    showMessage = true,
    onOpenSaveModal,
    onOpenViewModal
}: {
    phoneNumber: string;
    fallbackName?: string;
    eventContext?: string;
    showCall?: boolean;
    showMessage?: boolean;
    onOpenSaveModal?: (prefill: { phoneNumber: string; fallbackName?: string }) => void;
    onOpenViewModal?: (contact: OrgContact) => void;
}) {
    const { currentTenant, contacts } = useApp();
    const { startCall } = useWebRTCCall();
    const navigate = useNavigate();

    const cleanTarget = normalizePhoneNumber(phoneNumber) ?? phoneNumber.trim();
    if (!cleanTarget) return null;

    const isViewer = currentTenant?.userRole === "viewer";
    const isAdminOrOwner = currentTenant?.userRole === "owner" || currentTenant?.userRole === "admin";
    const savedContact = findContactByPhone(contacts, cleanTarget);
    const displayLabel = savedContact ? getContactDisplayName(savedContact) : fallbackName || cleanTarget;

    return (
        <span className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
            {showCall && !isViewer && (
                <button
                    type="button"
                    onClick={() => void startCall(cleanTarget, displayLabel, eventContext)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20 transition cursor-pointer"
                    title={`Call ${displayLabel} (${formatPhoneDisplay(cleanTarget)})`}
                >
                    <IconPhone className="h-3.5 w-3.5" />
                </button>
            )}
            {showMessage && !isViewer && (
                <button
                    type="button"
                    onClick={() => navigate(`/texts?to=${encodeURIComponent(cleanTarget)}`)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-lg border border-blue-500/30 bg-blue-500/10 text-blue-300 hover:bg-blue-500/20 transition cursor-pointer"
                    title={`Message ${displayLabel} (${formatPhoneDisplay(cleanTarget)})`}
                >
                    <IconMessageSquare className="h-3.5 w-3.5" />
                </button>
            )}
            {savedContact && onOpenViewModal && (
                <button
                    type="button"
                    onClick={() => onOpenViewModal(savedContact)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-lg border border-indigo-500/30 bg-indigo-500/10 text-indigo-300 hover:bg-indigo-500/20 transition cursor-pointer"
                    title={`View contact card for ${displayLabel}`}
                >
                    <IconAddressBook className="h-3.5 w-3.5" />
                </button>
            )}
            {!savedContact && isAdminOrOwner && onOpenSaveModal && (
                <button
                    type="button"
                    onClick={() => onOpenSaveModal({ phoneNumber: cleanTarget, fallbackName })}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-lg border border-amber-500/30 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20 transition cursor-pointer"
                    title={`Save ${cleanTarget} to Contacts`}
                >
                    <IconUserPlus className="h-3.5 w-3.5" />
                </button>
            )}
        </span>
    );
}
