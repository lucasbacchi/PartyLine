import { useEffect, useRef, useState } from "react";
import {
    EmailAuthProvider,
    GoogleAuthProvider,
    PhoneAuthProvider,
    RecaptchaVerifier,
    linkWithCredential,
    linkWithPhoneNumber,
    linkWithPopup,
    reauthenticateWithCredential,
    reauthenticateWithPopup,
    sendEmailVerification,
    unlink,
    updatePassword,
    updatePhoneNumber,
    verifyBeforeUpdateEmail,
    type ConfirmationResult
} from "firebase/auth";
import { auth } from "../firebase";
import { useApp } from "../context/AppContext";
import { IconCheckCircle, IconMail, IconPhone, IconShield } from "./Icons";
import { formatPhoneDisplay, normalizePhoneNumber } from "../utils/phone";
import { formatFirebaseAuthError } from "../utils/authErrors";
import { checkAccountAvailability, reconcileAuthSession, type ConflictSummary } from "../utils/userAuthApi";
import { logClientAuditEvent } from "../utils/auditClient";

type LinkedAuthMethodsCardProps = {
    prefillPhone?: string;
    onShowToast: (msg: string) => void;
    onConflictFound: (opts: { title: string; description: string; conflict: ConflictSummary | null }) => void;
};

export default function LinkedAuthMethodsCard({
    prefillPhone = "",
    onShowToast,
    onConflictFound
}: LinkedAuthMethodsCardProps) {
    const { user, userProfile, linkedProviders, refreshAuthUser, updateUserProfile } = useApp();

    const hasGoogle = linkedProviders.includes("google.com");
    const hasPassword = linkedProviders.includes("password");
    const hasPhone = linkedProviders.includes("phone") || Boolean(user?.phoneNumber);
    const providerCount = [hasGoogle, hasPassword, hasPhone].filter(Boolean).length;

    const googleProviderInfo = user?.providerData.find((p) => p.providerId === "google.com");

    // Password setup / change state
    const [showPasswordSetup, setShowPasswordSetup] = useState(false);
    const [setupEmail, setSetupEmail] = useState(user?.email || userProfile.email || "");
    const [setupPassword, setSetupPassword] = useState("");
    const [setupConfirmPassword, setSetupConfirmPassword] = useState("");

    const [showChangePassword, setShowChangePassword] = useState(false);
    const [currentPasswordForReauth, setCurrentPasswordForReauth] = useState("");
    const [newPassword, setNewPassword] = useState("");
    const [confirmNewPassword, setConfirmNewPassword] = useState("");

    const [showChangeEmail, setShowChangeEmail] = useState(false);
    const [newEmailInput, setNewEmailInput] = useState("");

    // Phone link / update state
    const [showPhoneForm, setShowPhoneForm] = useState(false);
    const [phoneInput, setPhoneInput] = useState(prefillPhone || user?.phoneNumber || userProfile.phoneNumber || "");
    const [phoneOtpStep, setPhoneOtpStep] = useState(false);
    const [phoneOtpCode, setPhoneOtpCode] = useState("");
    const [pendingNormalizedPhone, setPendingNormalizedPhone] = useState<string | null>(null);
    const [pendingVerificationId, setPendingVerificationId] = useState<string | null>(null);
    const confirmationRef = useRef<ConfirmationResult | null>(null);
    const recaptchaRef = useRef<RecaptchaVerifier | null>(null);

    const [isBusy, setIsBusy] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

    useEffect(() => {
        if (!showPasswordSetup) {
            setSetupEmail(user?.email || userProfile.email || "");
        }
    }, [user?.email, userProfile.email, showPasswordSetup]);

    useEffect(() => {
        if (!showPhoneForm) {
            setPhoneInput(prefillPhone || user?.phoneNumber || userProfile.phoneNumber || "");
        }
    }, [prefillPhone, user?.phoneNumber, userProfile.phoneNumber, showPhoneForm]);

    useEffect(() => {
        return () => {
            recaptchaRef.current?.clear();
        };
    }, []);

    if (!user) return null;

    function resetRecaptcha() {
        recaptchaRef.current?.clear();
        recaptchaRef.current = null;
    }

    async function tryReauthWithGoogle(): Promise<boolean> {
        if (!user || !hasGoogle) return false;
        await reauthenticateWithPopup(user, new GoogleAuthProvider());
        return true;
    }

    // --- Google Linking ---
    async function handleLinkGoogle() {
        if (!user) return;
        setIsBusy(true);
        setErrorMessage(null);
        try {
            await linkWithPopup(user, new GoogleAuthProvider());
            await reconcileAuthSession(user, { mode: "signin" });
            await refreshAuthUser();
            void logClientAuditEvent(user, {
                category: "account",
                action: "account.provider_linked",
                summary: "Linked Google sign-in to account",
                targetId: user.uid,
                metadata: { providerId: "google.com" }
            });
            onShowToast("Google account linked! You can now sign in with Google.");
        } catch (err) {
            const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
            if (code === "auth/credential-already-in-use") {
                onConflictFound({
                    title: "Google Account Belongs to Another Profile",
                    description:
                        "That Google account is already registered separately. Verify it below to merge both profiles into one unified account.",
                    conflict: { maskedEmail: null, maskedPhone: null, providers: ["google.com"] }
                });
            } else if (code === "auth/requires-recent-login") {
                setErrorMessage("Please sign out and sign back in briefly, then try linking Google again.");
            } else {
                setErrorMessage(formatFirebaseAuthError(err, "Unable to link Google account."));
            }
        } finally {
            setIsBusy(false);
        }
    }

    async function handleUnlinkProvider(providerId: "google.com" | "password" | "phone", label: string) {
        if (!user) return;
        if (providerCount <= 1) {
            setErrorMessage("You must keep at least one sign-in method on your account.");
            return;
        }
        setIsBusy(true);
        setErrorMessage(null);
        try {
            await unlink(user, providerId);
            await refreshAuthUser();
            void logClientAuditEvent(user, {
                category: "account",
                action: "account.provider_unlinked",
                summary: `Unlinked ${label} sign-in from account`,
                severity: "warning",
                targetId: user.uid,
                metadata: { providerId }
            });
            onShowToast(`${label} has been unlinked from your account.`);
        } catch (err) {
            setErrorMessage(formatFirebaseAuthError(err, `Unable to unlink ${label}.`));
        } finally {
            setIsBusy(false);
        }
    }

    // --- Email & Password Setup / Change ---
    async function handleSetupEmailPassword(e: React.FormEvent) {
        e.preventDefault();
        if (!user) return;
        setErrorMessage(null);

        const cleanEmail = setupEmail.trim().toLowerCase();
        if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
            setErrorMessage("Please enter a valid email address.");
            return;
        }
        if (setupPassword.length < 6) {
            setErrorMessage("Password must be at least 6 characters.");
            return;
        }
        if (setupPassword !== setupConfirmPassword) {
            setErrorMessage("Passwords do not match.");
            return;
        }

        setIsBusy(true);
        try {
            const availability = await checkAccountAvailability(user, { email: cleanEmail });
            if (!availability.emailAvailable) {
                onConflictFound({
                    title: "Email Address Already Registered",
                    description:
                        "An account with this email address already exists. Verify it below to merge and link your accounts.",
                    conflict: availability.emailConflict
                });
                return;
            }

            const cred = EmailAuthProvider.credential(cleanEmail, setupPassword);
            try {
                await linkWithCredential(user, cred);
            } catch (linkErr) {
                const code = linkErr && typeof linkErr === "object" && "code" in linkErr ? String(linkErr.code) : "";
                if (code === "auth/requires-recent-login" && (await tryReauthWithGoogle())) {
                    await linkWithCredential(user, cred);
                } else {
                    throw linkErr;
                }
            }

            if (!user.emailVerified) {
                await sendEmailVerification(user).catch(() => {});
            }
            await reconcileAuthSession(user, { mode: "signin", email: cleanEmail });
            await refreshAuthUser();
            void logClientAuditEvent(user, {
                category: "account",
                action: "account.provider_linked",
                summary: `Enabled Email & Password login (${cleanEmail})`,
                targetId: user.uid,
                metadata: { providerId: "password", email: cleanEmail }
            });

            setShowPasswordSetup(false);
            setSetupPassword("");
            setSetupConfirmPassword("");
            onShowToast("Email & Password login is now enabled on your account!");
        } catch (err) {
            const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
            if (code === "auth/email-already-in-use" || code === "auth/credential-already-in-use") {
                onConflictFound({
                    title: "Email Address Already Registered",
                    description:
                        "An account with this email address already exists. Verify it below to link your accounts together.",
                    conflict: { maskedEmail: cleanEmail, maskedPhone: null, providers: ["password", "google.com"] }
                });
            } else {
                setErrorMessage(formatFirebaseAuthError(err, "Unable to set up email & password login."));
            }
        } finally {
            setIsBusy(false);
        }
    }

    async function handleChangePassword(e: React.FormEvent) {
        e.preventDefault();
        if (!user) return;
        setErrorMessage(null);

        if (newPassword.length < 6) {
            setErrorMessage("New password must be at least 6 characters.");
            return;
        }
        if (newPassword !== confirmNewPassword) {
            setErrorMessage("New passwords do not match.");
            return;
        }

        setIsBusy(true);
        try {
            if (currentPasswordForReauth && user.email) {
                await reauthenticateWithCredential(
                    user,
                    EmailAuthProvider.credential(user.email, currentPasswordForReauth)
                );
            }
            try {
                await updatePassword(user, newPassword);
            } catch (err) {
                const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
                if (code === "auth/requires-recent-login" && hasGoogle) {
                    await tryReauthWithGoogle();
                    await updatePassword(user, newPassword);
                } else {
                    throw err;
                }
            }
            setShowChangePassword(false);
            setCurrentPasswordForReauth("");
            setNewPassword("");
            setConfirmNewPassword("");
            void logClientAuditEvent(user, {
                category: "account",
                action: "account.password_changed",
                summary: "Updated account password",
                targetId: user.uid
            });
            onShowToast("Password updated successfully.");
        } catch (err) {
            setErrorMessage(
                formatFirebaseAuthError(err, "Unable to update password. Enter your current password and try again.")
            );
        } finally {
            setIsBusy(false);
        }
    }

    async function handleChangeEmail(e: React.FormEvent) {
        e.preventDefault();
        if (!user) return;
        setErrorMessage(null);

        const cleanEmail = newEmailInput.trim().toLowerCase();
        if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
            setErrorMessage("Please enter a valid email address.");
            return;
        }

        setIsBusy(true);
        try {
            const availability = await checkAccountAvailability(user, { email: cleanEmail });
            if (!availability.emailAvailable) {
                onConflictFound({
                    title: "Email Address Already Registered",
                    description:
                        "Another PartyLine account already uses this email address. Verify that account below to link them together.",
                    conflict: availability.emailConflict
                });
                return;
            }

            try {
                await verifyBeforeUpdateEmail(user, cleanEmail);
            } catch (err) {
                const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
                if (code === "auth/requires-recent-login" && hasGoogle) {
                    await tryReauthWithGoogle();
                    await verifyBeforeUpdateEmail(user, cleanEmail);
                } else {
                    throw err;
                }
            }

            setShowChangeEmail(false);
            setNewEmailInput("");
            void logClientAuditEvent(user, {
                category: "account",
                action: "account.email_change_requested",
                summary: `Requested email change verification to ${cleanEmail}`,
                targetId: user.uid,
                metadata: { newEmail: cleanEmail }
            });
            onShowToast(`Verification link sent to ${cleanEmail}. Click it to complete your email change.`);
        } catch (err) {
            setErrorMessage(formatFirebaseAuthError(err, "Unable to initiate email update."));
        } finally {
            setIsBusy(false);
        }
    }

    async function handleResendEmailVerification() {
        if (!user) return;
        setIsBusy(true);
        setErrorMessage(null);
        try {
            await sendEmailVerification(user);
            onShowToast(`Verification email sent to ${user.email}.`);
        } catch (err) {
            setErrorMessage(formatFirebaseAuthError(err, "Unable to send verification email."));
        } finally {
            setIsBusy(false);
        }
    }

    // --- Phone SMS Linking / Updating ---
    async function handleSendPhoneLinkCode() {
        if (!user) return;
        setErrorMessage(null);

        const normalized = normalizePhoneNumber(phoneInput);
        if (!normalized) {
            setErrorMessage("Please enter a valid phone number (e.g. (978) 555-0142 or +19785550142).");
            return;
        }

        setIsBusy(true);
        try {
            const availability = await checkAccountAvailability(user, { phoneNumber: normalized });
            if (!availability.phoneAvailable) {
                onConflictFound({
                    title: "Phone Number Linked to Another Account",
                    description:
                        "Another PartyLine account already uses this phone number. Verify that account below to merge and link them.",
                    conflict: availability.phoneConflict
                });
                return;
            }

            resetRecaptcha();
            recaptchaRef.current = new RecaptchaVerifier(auth, "account-link-recaptcha", {
                size: "invisible"
            });

            if (hasPhone) {
                const phoneProvider = new PhoneAuthProvider(auth);
                const verificationId = await phoneProvider.verifyPhoneNumber(normalized, recaptchaRef.current);
                setPendingVerificationId(verificationId);
                confirmationRef.current = null;
            } else {
                const confirmation = await linkWithPhoneNumber(user, normalized, recaptchaRef.current);
                confirmationRef.current = confirmation;
                setPendingVerificationId(null);
            }

            setPendingNormalizedPhone(normalized);
            setPhoneOtpStep(true);
            onShowToast(`SMS verification code sent to ${formatPhoneDisplay(normalized)}.`);
        } catch (err) {
            resetRecaptcha();
            const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
            if (code === "auth/requires-recent-login" && hasGoogle) {
                try {
                    await tryReauthWithGoogle();
                    setErrorMessage("Session refreshed—please click Send Code once more.");
                } catch (reauthErr) {
                    setErrorMessage(formatFirebaseAuthError(reauthErr, "Please re-authenticate and try again."));
                }
            } else {
                setErrorMessage(formatFirebaseAuthError(err, "Failed to send SMS verification code."));
            }
        } finally {
            setIsBusy(false);
        }
    }

    async function handleConfirmPhoneLinkCode() {
        if (!user || !pendingNormalizedPhone) return;
        if (!phoneOtpCode.trim()) {
            setErrorMessage("Please enter the 6-digit SMS code.");
            return;
        }

        setIsBusy(true);
        setErrorMessage(null);
        try {
            if (pendingVerificationId) {
                const cred = PhoneAuthProvider.credential(pendingVerificationId, phoneOtpCode.trim());
                await updatePhoneNumber(user, cred);
            } else if (confirmationRef.current) {
                await confirmationRef.current.confirm(phoneOtpCode.trim());
            } else {
                throw new Error("No pending SMS verification. Request a new code.");
            }

            await updateUserProfile({ phoneNumber: pendingNormalizedPhone });
            await refreshAuthUser();
            void logClientAuditEvent(user, {
                category: "account",
                action: "account.provider_linked",
                summary: `Verified & linked phone number ${pendingNormalizedPhone} for SMS sign-in`,
                targetId: user.uid,
                metadata: { providerId: "phone", phoneNumber: pendingNormalizedPhone }
            });

            setShowPhoneForm(false);
            setPhoneOtpStep(false);
            setPhoneOtpCode("");
            setPendingVerificationId(null);
            confirmationRef.current = null;
            onShowToast("Phone number verified and linked for SMS sign-in!");
        } catch (err) {
            const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
            if (code === "auth/credential-already-in-use") {
                onConflictFound({
                    title: "Phone Number Linked to Another Account",
                    description:
                        "This phone number is already linked to another PartyLine account. Verify it below to merge both accounts.",
                    conflict: {
                        maskedEmail: null,
                        maskedPhone: formatPhoneDisplay(pendingNormalizedPhone),
                        providers: ["phone", "google.com", "password"]
                    }
                });
            } else {
                setErrorMessage(formatFirebaseAuthError(err, "Invalid SMS verification code."));
            }
        } finally {
            setIsBusy(false);
        }
    }

    const previewNormalizedPhone = phoneInput.trim() ? normalizePhoneNumber(phoneInput) : null;

    return (
        <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-xl space-y-5">
            <div className="flex items-center justify-between pb-4 border-b border-slate-800">
                <div className="flex items-center gap-2.5 text-white font-semibold">
                    <IconShield className="h-5 w-5 text-indigo-400" />
                    <div>
                        <h2>Sign-In Methods & Linked Accounts</h2>
                        <p className="text-xs font-normal text-slate-400">
                            Link Google, Email & Password, and Phone SMS so all three sign into this same account.
                        </p>
                    </div>
                </div>
            </div>

            {errorMessage && (
                <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
                    {errorMessage}
                </div>
            )}

            <div className="space-y-3">
                {/* 1. Google Sign-In */}
                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4">
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                        <div>
                            <div className="flex items-center gap-2">
                                <span className="text-sm font-semibold text-white">Google Account</span>
                                {hasGoogle ? (
                                    <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-300">
                                        <IconCheckCircle className="h-3 w-3" /> Linked
                                    </span>
                                ) : (
                                    <span className="rounded bg-slate-800 border border-slate-700 px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-400">
                                        Not Linked
                                    </span>
                                )}
                            </div>
                            <p className="text-xs text-slate-400 mt-0.5">
                                {hasGoogle
                                    ? googleProviderInfo?.email || user.email || "Connected with Google Sign-In"
                                    : "Link your Google account for one-click sign-in."}
                            </p>
                        </div>

                        <div className="flex items-center gap-2">
                            {hasGoogle ? (
                                providerCount > 1 && (
                                    <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => handleUnlinkProvider("google.com", "Google")}
                                        className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-300 hover:bg-slate-800 disabled:opacity-50"
                                    >
                                        Unlink
                                    </button>
                                )
                            ) : (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={handleLinkGoogle}
                                    className="rounded-xl bg-slate-800 border border-slate-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-700 transition disabled:opacity-50"
                                >
                                    Link Google Account
                                </button>
                            )}
                        </div>
                    </div>
                </div>

                {/* 2. Email & Password */}
                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                        <div>
                            <div className="flex items-center gap-2 flex-wrap">
                                <IconMail className="h-4 w-4 text-blue-400" />
                                <span className="text-sm font-semibold text-white">Email & Password</span>
                                {hasPassword ? (
                                    <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-300">
                                        <IconCheckCircle className="h-3 w-3" /> Linked
                                    </span>
                                ) : (
                                    <span className="rounded bg-slate-800 border border-slate-700 px-2 py-0.5 text-[10px] font-semibold uppercase text-slate-400">
                                        Not Set Up
                                    </span>
                                )}
                                {user.email && !user.emailVerified && (
                                    <span className="rounded bg-amber-500/15 border border-amber-500/30 px-2 py-0.5 text-[10px] font-semibold uppercase text-amber-300">
                                        Unverified
                                    </span>
                                )}
                            </div>
                            <p className="text-xs text-slate-400 mt-0.5">
                                {hasPassword
                                    ? user.email || userProfile.email
                                    : user.email
                                      ? `Set a password for ${user.email} so you can also sign in with email & password.`
                                      : "Add an email and password to sign in without SMS or Google."}
                            </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                            {user.email && !user.emailVerified && (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={handleResendEmailVerification}
                                    className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs font-semibold text-amber-300 hover:bg-amber-500/20 disabled:opacity-50"
                                >
                                    Verify Email
                                </button>
                            )}
                            {hasPassword ? (
                                <>
                                    <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => {
                                            setShowChangePassword((v) => !v);
                                            setShowChangeEmail(false);
                                        }}
                                        className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
                                    >
                                        Change Password
                                    </button>
                                    <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => {
                                            setShowChangeEmail((v) => !v);
                                            setShowChangePassword(false);
                                        }}
                                        className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
                                    >
                                        Change Email
                                    </button>
                                    {providerCount > 1 && (
                                        <button
                                            type="button"
                                            disabled={isBusy}
                                            onClick={() => handleUnlinkProvider("password", "Email & Password")}
                                            className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-300 hover:bg-slate-800 disabled:opacity-50"
                                        >
                                            Unlink
                                        </button>
                                    )}
                                </>
                            ) : (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => setShowPasswordSetup((v) => !v)}
                                    className="rounded-xl bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 transition disabled:opacity-50"
                                >
                                    Set Up Email & Password
                                </button>
                            )}
                        </div>
                    </div>

                    {showPasswordSetup && !hasPassword && (
                        <form onSubmit={handleSetupEmailPassword} className="space-y-3 border-t border-slate-800 pt-3">
                            <div className="grid gap-3 sm:grid-cols-3">
                                <div>
                                    <label className="block text-[11px] font-medium text-slate-300">Email</label>
                                    <input
                                        type="email"
                                        required
                                        value={setupEmail}
                                        onChange={(e) => setSetupEmail(e.target.value)}
                                        placeholder="you@example.com"
                                        className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-100"
                                    />
                                </div>
                                <div>
                                    <label className="block text-[11px] font-medium text-slate-300">New Password</label>
                                    <input
                                        type="password"
                                        required
                                        minLength={6}
                                        value={setupPassword}
                                        onChange={(e) => setSetupPassword(e.target.value)}
                                        placeholder="Min 6 characters"
                                        className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-100"
                                    />
                                </div>
                                <div>
                                    <label className="block text-[11px] font-medium text-slate-300">
                                        Confirm Password
                                    </label>
                                    <input
                                        type="password"
                                        required
                                        minLength={6}
                                        value={setupConfirmPassword}
                                        onChange={(e) => setSetupConfirmPassword(e.target.value)}
                                        placeholder="Re-enter password"
                                        className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-100"
                                    />
                                </div>
                            </div>
                            <div className="flex justify-end gap-2">
                                <button
                                    type="button"
                                    onClick={() => setShowPasswordSetup(false)}
                                    className="rounded-lg px-3 py-1.5 text-xs text-slate-400 hover:text-white"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="submit"
                                    disabled={isBusy}
                                    className="rounded-xl bg-blue-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                                >
                                    {isBusy ? "Saving..." : "Enable Email & Password"}
                                </button>
                            </div>
                        </form>
                    )}

                    {showChangePassword && hasPassword && (
                        <form onSubmit={handleChangePassword} className="space-y-3 border-t border-slate-800 pt-3">
                            <div className="grid gap-3 sm:grid-cols-3">
                                <div>
                                    <label className="block text-[11px] font-medium text-slate-300">
                                        Current Password
                                    </label>
                                    <input
                                        type="password"
                                        value={currentPasswordForReauth}
                                        onChange={(e) => setCurrentPasswordForReauth(e.target.value)}
                                        placeholder="Current password"
                                        className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-100"
                                    />
                                </div>
                                <div>
                                    <label className="block text-[11px] font-medium text-slate-300">New Password</label>
                                    <input
                                        type="password"
                                        required
                                        minLength={6}
                                        value={newPassword}
                                        onChange={(e) => setNewPassword(e.target.value)}
                                        placeholder="Min 6 characters"
                                        className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-100"
                                    />
                                </div>
                                <div>
                                    <label className="block text-[11px] font-medium text-slate-300">
                                        Confirm New Password
                                    </label>
                                    <input
                                        type="password"
                                        required
                                        minLength={6}
                                        value={confirmNewPassword}
                                        onChange={(e) => setConfirmNewPassword(e.target.value)}
                                        placeholder="Re-enter password"
                                        className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-100"
                                    />
                                </div>
                            </div>
                            <div className="flex justify-end gap-2">
                                <button
                                    type="button"
                                    onClick={() => setShowChangePassword(false)}
                                    className="rounded-lg px-3 py-1.5 text-xs text-slate-400 hover:text-white"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="submit"
                                    disabled={isBusy}
                                    className="rounded-xl bg-blue-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                                >
                                    {isBusy ? "Updating..." : "Update Password"}
                                </button>
                            </div>
                        </form>
                    )}

                    {showChangeEmail && hasPassword && (
                        <form onSubmit={handleChangeEmail} className="space-y-3 border-t border-slate-800 pt-3">
                            <div className="flex flex-col sm:flex-row gap-2">
                                <input
                                    type="email"
                                    required
                                    value={newEmailInput}
                                    onChange={(e) => setNewEmailInput(e.target.value)}
                                    placeholder="New email address"
                                    className="flex-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-100"
                                />
                                <button
                                    type="submit"
                                    disabled={isBusy}
                                    className="rounded-xl bg-blue-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                                >
                                    {isBusy ? "Sending..." : "Send Verification Link"}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setShowChangeEmail(false)}
                                    className="rounded-lg px-3 py-1.5 text-xs text-slate-400 hover:text-white"
                                >
                                    Cancel
                                </button>
                            </div>
                        </form>
                    )}
                </div>

                {/* 3. Phone SMS Sign-In */}
                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                        <div>
                            <div className="flex items-center gap-2">
                                <IconPhone className="h-4 w-4 text-emerald-400" />
                                <span className="text-sm font-semibold text-white">Phone Number (SMS Sign-In)</span>
                                {hasPhone ? (
                                    <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-300">
                                        <IconCheckCircle className="h-3 w-3" /> Verified
                                    </span>
                                ) : (
                                    <span className="rounded bg-amber-500/15 border border-amber-500/30 px-2 py-0.5 text-[10px] font-semibold uppercase text-amber-300">
                                        Not Linked
                                    </span>
                                )}
                            </div>
                            <p className="text-xs text-slate-400 mt-0.5">
                                {hasPhone
                                    ? `Verified for SMS sign-in: ${formatPhoneDisplay(user.phoneNumber || userProfile.phoneNumber)}`
                                    : "Verify your phone via SMS so signing in with your phone opens this same account."}
                            </p>
                        </div>

                        <div className="flex items-center gap-2">
                            <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => {
                                    setShowPhoneForm((v) => !v);
                                    setPhoneOtpStep(false);
                                }}
                                className="rounded-xl border border-slate-700 bg-slate-800 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-700 transition disabled:opacity-50"
                            >
                                {hasPhone ? "Update Verified Phone" : "Verify & Link Phone"}
                            </button>
                            {hasPhone && providerCount > 1 && (
                                <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => handleUnlinkProvider("phone", "Phone SMS")}
                                    className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-300 hover:bg-slate-800 disabled:opacity-50"
                                >
                                    Unlink
                                </button>
                            )}
                        </div>
                    </div>

                    {showPhoneForm && (
                        <div className="space-y-2.5 border-t border-slate-800 pt-3">
                            {!phoneOtpStep ? (
                                <>
                                    <div className="flex flex-col sm:flex-row gap-2">
                                        <input
                                            type="tel"
                                            value={phoneInput}
                                            onChange={(e) => setPhoneInput(e.target.value)}
                                            placeholder="(978) 555-0142 or +19785550142"
                                            className="flex-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-100"
                                        />
                                        <button
                                            type="button"
                                            disabled={isBusy}
                                            onClick={handleSendPhoneLinkCode}
                                            className="rounded-xl bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                                        >
                                            {isBusy ? "Sending..." : "Send Verification Code"}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setShowPhoneForm(false)}
                                            className="rounded-lg px-3 py-1.5 text-xs text-slate-400 hover:text-white"
                                        >
                                            Cancel
                                        </button>
                                    </div>
                                    {phoneInput.trim() && (
                                        <p className="text-[11px] text-slate-400">
                                            {previewNormalizedPhone ? (
                                                <>
                                                    Normalized to{" "}
                                                    <span className="font-mono text-slate-200">
                                                        {previewNormalizedPhone}
                                                    </span>
                                                </>
                                            ) : (
                                                <span className="text-amber-300">
                                                    Enter a 10-digit US/Canada number or include +country code.
                                                </span>
                                            )}
                                        </p>
                                    )}
                                </>
                            ) : (
                                <div className="flex flex-col sm:flex-row gap-2">
                                    <input
                                        type="text"
                                        value={phoneOtpCode}
                                        onChange={(e) => setPhoneOtpCode(e.target.value)}
                                        placeholder="6-digit SMS code"
                                        className="flex-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-mono tracking-widest text-slate-100"
                                    />
                                    <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={handleConfirmPhoneLinkCode}
                                        className="rounded-xl bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                                    >
                                        {isBusy ? "Verifying..." : "Verify & Link"}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setPhoneOtpStep(false);
                                            resetRecaptcha();
                                        }}
                                        className="rounded-lg px-3 py-1.5 text-xs text-slate-400 hover:text-white"
                                    >
                                        Back
                                    </button>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            </div>

            <div id="account-link-recaptcha" />
        </div>
    );
}
