const LOCAL_API_URL = "http://localhost:8080";
const LIVE_API_URL = "https://api.partyline.lucasbacchi.com";

function isLocalhostHostname(hostname: string): boolean {
    const normalized = hostname.trim().toLowerCase();
    return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]";
}

/**
 * Resolve the backend API base URL exclusively from the runtime host:
 * - Localhost origins (localhost / 127.0.0.1 / ::1) always target http://localhost:8080.
 * - Live origins always target https://api.partyline.lucasbacchi.com.
 */
export function getApiBaseUrl(): string {
    if (typeof window !== "undefined") {
        return isLocalhostHostname(window.location.hostname) ? LOCAL_API_URL : LIVE_API_URL;
    }
    return import.meta.env.DEV ? LOCAL_API_URL : LIVE_API_URL;
}
