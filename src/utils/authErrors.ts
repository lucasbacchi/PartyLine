export function formatFirebaseAuthError(error: unknown, fallback = "Authentication failed."): string {
    if (!error || typeof error !== "object") {
        return fallback;
    }

    const code = "code" in error && typeof error.code === "string" ? error.code : "";
    switch (code) {
        case "auth/invalid-credential":
        case "auth/wrong-password":
        case "auth/user-not-found":
            return "Invalid email or password. If you usually sign in with Google or Phone, use that method and set a password in Account Settings.";
        case "auth/email-already-in-use":
            return "An account with this email address already exists. Please sign in instead, or sign in with Google if you registered with Google.";
        case "auth/account-exists-with-different-credential":
            return "An account with this email already exists using a different sign-in method. Sign in with that method first, then link Google in Account Settings.";
        case "auth/credential-already-in-use":
            return "This sign-in credential is already linked to another PartyLine account.";
        case "auth/invalid-phone-number":
            return "Please enter a valid phone number (e.g. (978) 555-0142 or +1 978-555-0142).";
        case "auth/invalid-verification-code":
            return "Invalid verification code. Please double-check the 6-digit SMS code.";
        case "auth/code-expired":
            return "That verification code has expired. Request a new code and try again.";
        case "auth/too-many-requests":
            return "Too many attempts. Please wait a moment before trying again.";
        case "auth/requires-recent-login":
            return "For security, please re-verify your current sign-in before making this security change.";
        case "auth/popup-closed-by-user":
            return "Google sign-in popup was closed before finishing.";
        case "auth/weak-password":
            return "Password must be at least 6 characters long.";
        default:
            return error instanceof Error ? error.message : fallback;
    }
}

export function formatProviderList(providers: string[]): string {
    const labels: string[] = [];
    if (providers.includes("google.com")) labels.push("Google");
    if (providers.includes("password")) labels.push("Email & Password");
    if (providers.includes("phone")) labels.push("Phone SMS");
    return labels.length > 0 ? labels.join(", ") : "existing credentials";
}
