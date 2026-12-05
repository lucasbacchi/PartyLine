/**
 * Normalizes user-entered phone numbers into E.164 format (e.g. "+19785550142").
 * Accepts formats such as "(978) 555-0142", "978-555-0142", "9785550142",
 * "19785550142", "+1 978 555 0142", or international "+44 20 7946 0958".
 * Returns null if the input cannot be normalized to a valid E.164 number.
 */
export function normalizePhoneNumber(input: string, defaultCountryCode = "1"): string | null {
    const trimmed = input.trim();
    if (!trimmed) return null;

    // Strip spaces, dashes, parentheses, dots, and other common separators
    let cleaned = trimmed.replace(/[\s\-().]/g, "");

    // Convert international "00" prefix to "+"
    if (cleaned.startsWith("00")) {
        cleaned = `+${cleaned.slice(2)}`;
    }

    if (cleaned.startsWith("+")) {
        const digits = cleaned.slice(1).replace(/\D/g, "");
        const candidate = `+${digits}`;
        return /^\+[1-9]\d{7,14}$/.test(candidate) ? candidate : null;
    }

    const digitsOnly = cleaned.replace(/\D/g, "");
    if (!digitsOnly) return null;

    // 10-digit US/Canada (NANP) number without country code
    if (digitsOnly.length === 10 && defaultCountryCode === "1") {
        // NANP area codes and exchange codes start with 2-9
        if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(digitsOnly)) {
            return null;
        }
        return `+1${digitsOnly}`;
    }

    // 11-digit NANP number starting with "1"
    if (digitsOnly.length === 11 && digitsOnly.startsWith("1") && defaultCountryCode === "1") {
        if (!/^1[2-9]\d{2}[2-9]\d{6}$/.test(digitsOnly)) {
            return null;
        }
        return `+${digitsOnly}`;
    }

    // Fallback: if international digits with country code (8-15 digits, not starting with 0)
    if (digitsOnly.length >= 8 && digitsOnly.length <= 15 && !digitsOnly.startsWith("0")) {
        const candidate = `+${digitsOnly}`;
        return /^\+[1-9]\d{7,14}$/.test(candidate) ? candidate : null;
    }

    return null;
}

/**
 * Formats an E.164 phone number for readable display in the UI.
 */
export function formatPhoneDisplay(phone: string): string {
    const normalized = normalizePhoneNumber(phone);
    if (!normalized) return phone;

    if (normalized.startsWith("+1") && normalized.length === 12) {
        const area = normalized.slice(2, 5);
        const prefix = normalized.slice(5, 8);
        const line = normalized.slice(8);
        return `+1 (${area}) ${prefix}-${line}`;
    }

    return normalized;
}

/**
 * Formats an E.164 US/Canada phone number without country code as (XXX) XXX-XXXX.
 * Falls back to normalized international format for non-+1 numbers.
 */
export function formatPhoneLocalDisplay(phone: string): string {
    const normalized = normalizePhoneNumber(phone);
    if (!normalized) return phone;

    if (normalized.startsWith("+1") && normalized.length === 12) {
        const area = normalized.slice(2, 5);
        const prefix = normalized.slice(5, 8);
        const line = normalized.slice(8);
        return `(${area}) ${prefix}-${line}`;
    }

    return normalized;
}
