import { formatPhoneDisplay, normalizePhoneNumber } from "./phone";

export type OrgContact = {
    id: string;
    phoneNumber: string;
    nickname: string;
    firstName: string;
    lastName: string;
    email: string;
    organization: string;
    linkedOrgId: string | null;
    notes: string;
    createdAt: string;
    updatedAt: string;
    createdByUid?: string | null;
};

export type ContactOrganization = {
    id: string;
    name: string;
    notes: string;
    email: string;
    phone: string;
    website: string;
    createdAt: string;
    updatedAt: string;
    createdByUid?: string | null;
};

export type OrgContactInput = {
    phoneNumber: string;
    nickname?: string;
    firstName?: string;
    lastName?: string;
    email?: string;
    organization?: string;
    linkedOrgId?: string | null;
    notes?: string;
};

export type ContactOrganizationInput = {
    name: string;
    notes?: string;
    email?: string;
    phone?: string;
    website?: string;
};

export function normalizeOrgKey(name: string): string {
    return name.trim().toLowerCase().replace(/\s+/g, " ");
}

export function getContactFullName(contact: Pick<OrgContact, "firstName" | "lastName">): string {
    return [contact.firstName?.trim(), contact.lastName?.trim()].filter(Boolean).join(" ").trim();
}

export function getContactDisplayName(
    contact: Pick<OrgContact, "firstName" | "lastName" | "nickname" | "organization" | "phoneNumber">
): string {
    const fullName = getContactFullName(contact);
    if (fullName) return fullName;
    if (contact.nickname?.trim()) return contact.nickname.trim();
    if (contact.organization?.trim()) return contact.organization.trim();
    return formatPhoneDisplay(contact.phoneNumber);
}

export function getContactInitials(
    contact: Pick<OrgContact, "firstName" | "lastName" | "nickname" | "organization" | "phoneNumber">
): string {
    const label = getContactDisplayName(contact);
    const parts = label
        .replace(/[^A-Za-z0-9\s]/g, " ")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    if (parts.length >= 2) {
        return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    }
    if (parts.length === 1 && parts[0].length >= 2) {
        return parts[0].slice(0, 2).toUpperCase();
    }
    return label.slice(0, 2).toUpperCase() || "#";
}

export function phonesMatch(a?: string | null, b?: string | null): boolean {
    if (!a || !b) return false;
    const normA = normalizePhoneNumber(a);
    const normB = normalizePhoneNumber(b);
    if (normA && normB) return normA === normB;
    const digitsA = a.replace(/\D/g, "");
    const digitsB = b.replace(/\D/g, "");
    if (!digitsA || !digitsB) return false;
    return digitsA === digitsB;
}

export function findContactByPhone(contacts: OrgContact[], phone?: string | null): OrgContact | undefined {
    if (!phone) return undefined;
    return contacts.find((c) => phonesMatch(c.phoneNumber, phone));
}

export function getContactsForOrganization(
    contacts: OrgContact[],
    org: Pick<ContactOrganization, "id" | "name">
): OrgContact[] {
    const targetKey = normalizeOrgKey(org.name);
    return contacts.filter((c) => {
        if (org.id && c.linkedOrgId && c.linkedOrgId === org.id) return true;
        if (targetKey && c.organization && normalizeOrgKey(c.organization) === targetKey) return true;
        return false;
    });
}

export function findOrganizationForContact(
    contact: Pick<OrgContact, "linkedOrgId" | "organization">,
    organizations: ContactOrganization[]
): ContactOrganization | undefined {
    if (contact.linkedOrgId) {
        const byId = organizations.find((o) => o.id === contact.linkedOrgId);
        if (byId) return byId;
    }
    if (contact.organization?.trim()) {
        const key = normalizeOrgKey(contact.organization);
        return organizations.find((o) => normalizeOrgKey(o.name) === key);
    }
    return undefined;
}
