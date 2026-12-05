/**
 * Normalizes user-entered phone numbers into E.164 format (e.g. "+19785550142").
 * Returns null when the value cannot be parsed into a valid E.164 number.
 */
export function normalizePhoneNumber(input: string, defaultCountryCode = "1"): string | null {
    const trimmed = input.trim();
    if (!trimmed) return null;

    let cleaned = trimmed.replace(/[\s\-().]/g, "");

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

    if (digitsOnly.length === 10 && defaultCountryCode === "1") {
        if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(digitsOnly)) {
            return null;
        }
        return `+1${digitsOnly}`;
    }

    if (digitsOnly.length === 11 && digitsOnly.startsWith("1") && defaultCountryCode === "1") {
        if (!/^1[2-9]\d{2}[2-9]\d{6}$/.test(digitsOnly)) {
            return null;
        }
        return `+${digitsOnly}`;
    }

    if (digitsOnly.length >= 8 && digitsOnly.length <= 15 && !digitsOnly.startsWith("0")) {
        const candidate = `+${digitsOnly}`;
        return /^\+[1-9]\d{7,14}$/.test(candidate) ? candidate : null;
    }

    return null;
}

export function requireNormalizedPhoneNumber(value: unknown, fieldName = "phoneNumber"): string {
    if (typeof value !== "string") {
        throw new Error(`${fieldName} must be a valid phone number.`);
    }
    const normalized = normalizePhoneNumber(value);
    if (!normalized) {
        throw new Error(`${fieldName} must be a valid phone number (e.g. (978) 555-0142 or +19785550142).`);
    }
    return normalized;
}
