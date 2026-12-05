import { useEffect, useRef, useState } from "react";
import {
    GoogleAuthProvider,
    RecaptchaVerifier,
    signInWithCredential,
    signInWithEmailAndPassword,
    signInWithPhoneNumber,
    signInWithPopup,
    signOut,
    type ConfirmationResult,
    type User
} from "firebase/auth";
import { auth, getSecondaryAuth } from "../firebase";
import { mergeVerifiedAccounts, type ConflictSummary } from "../utils/userAuthApi";
import { formatFirebaseAuthError, formatProviderList } from "../utils/authErrors";
import { formatPhoneDisplay, normalizePhoneNumber } from "../utils/phone";

type AccountLinkModalProps = {
    isOpen: boolean;
    title: string;
    description: string;
    conflict?: ConflictSummary | null;
    currentUser: User;
    preferKeep?: "current" | "other" | "auto";
    allowPhoneVerification?: boolean;
    onSuccess: (result: { switchedAccount: boolean; survivingUid: string }) => Promise<void> | void;
    onCancel: () => Promise<void> | void;
};

export default function AccountLinkModal({
    isOpen,
    title,
    description,
    conflict,
    currentUser,
    preferKeep = "auto",
    allowPhoneVerification = true,
    onSuccess,
    onCancel
}: AccountLinkModalProps) {
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    const [phone, setPhone] = useState("");
    const [smsCode, setSmsCode] = useState("");
    const [smsStep, setSmsStep] = useState(false);
    const [isWorking, setIsWorking] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const confirmationRef = useRef<ConfirmationResult | null>(null);
    const recaptchaRef = useRef<RecaptchaVerifier | null>(null);

    useEffect(() => {
        if (!isOpen) {
            setEmail("");
            setPassword("");
            setPhone("");
            setSmsCode("");
            setSmsStep(false);
            setError(null);
            confirmationRef.current = null;
            recaptchaRef.current?.clear();
            recaptchaRef.current = null;
        }
    }, [isOpen]);

    if (!isOpen) return null;

    const providers = conflict?.providers ?? [];
    const showGoogle = providers.length === 0 || providers.includes("google.com");
    const showPassword = providers.length === 0 || providers.includes("password");
    const showPhone =
        allowPhoneVerification && (providers.length === 0 || providers.includes("phone")) && !currentUser.phoneNumber;

    async function handleVerifyGoogle() {
        setIsWorking(true);
        setError(null);
        const secondaryAuth = getSecondaryAuth();
        try {
            const result = await signInWithPopup(secondaryAuth, new GoogleAuthProvider());
            const otherIdToken = await result.user.getIdToken();
            const googleCred = GoogleAuthProvider.credentialFromResult(result);

            const mergeRes = await mergeVerifiedAccounts(currentUser, otherIdToken, preferKeep);

            if (mergeRes.switchedAccount) {
                if (googleCred) {
                    await signInWithCredential(auth, googleCred);
                } else {
                    await signInWithPopup(auth, new GoogleAuthProvider());
                }
            }

            await onSuccess({ switchedAccount: mergeRes.switchedAccount, survivingUid: mergeRes.survivingUid });
        } catch (err) {
            setError(formatFirebaseAuthError(err, "Unable to verify Google account."));
        } finally {
            await signOut(secondaryAuth).catch(() => {});
            setIsWorking(false);
        }
    }

    async function handleVerifyPassword(e: React.FormEvent) {
        e.preventDefault();
        if (!email.trim() || !password) {
            setError("Please enter the email and password for your existing account.");
            return;
        }
        setIsWorking(true);
        setError(null);
        const secondaryAuth = getSecondaryAuth();
        try {
            const cleanEmail = email.trim();
            const result = await signInWithEmailAndPassword(secondaryAuth, cleanEmail, password);
            const otherIdToken = await result.user.getIdToken();

            const mergeRes = await mergeVerifiedAccounts(currentUser, otherIdToken, preferKeep);

            if (mergeRes.switchedAccount) {
                await signInWithEmailAndPassword(auth, cleanEmail, password);
            }

            await onSuccess({ switchedAccount: mergeRes.switchedAccount, survivingUid: mergeRes.survivingUid });
        } catch (err) {
            setError(formatFirebaseAuthError(err, "Unable to verify email and password."));
        } finally {
            await signOut(secondaryAuth).catch(() => {});
            setIsWorking(false);
        }
    }

    async function handleSendPhoneCode() {
        const normalized = normalizePhoneNumber(phone);
        if (!normalized) {
            setError("Please enter a valid phone number (e.g. (978) 555-0142 or +19785550142).");
            return;
        }
        setIsWorking(true);
        setError(null);
        const secondaryAuth = getSecondaryAuth();
        try {
            recaptchaRef.current?.clear();
            recaptchaRef.current = new RecaptchaVerifier(secondaryAuth, "link-modal-recaptcha", {
                size: "invisible"
            });
            const confirmation = await signInWithPhoneNumber(secondaryAuth, normalized, recaptchaRef.current);
            confirmationRef.current = confirmation;
            setSmsStep(true);
        } catch (err) {
            recaptchaRef.current?.clear();
            recaptchaRef.current = null;
            setError(formatFirebaseAuthError(err, "Failed to send SMS verification code."));
        } finally {
            setIsWorking(false);
        }
    }

    async function handleVerifyPhoneCode() {
        if (!smsCode.trim()) {
            setError("Please enter the 6-digit verification code.");
            return;
        }
        if (!confirmationRef.current) {
            setError("Please request a new SMS code.");
            return;
        }
        setIsWorking(true);
        setError(null);
        const secondaryAuth = getSecondaryAuth();
        try {
            const result = await confirmationRef.current.confirm(smsCode.trim());
            const otherIdToken = await result.user.getIdToken();
            // Keep current signed-in account when verifying a secondary phone-only account so session & password remain intact
            const mergeRes = await mergeVerifiedAccounts(currentUser, otherIdToken, "current");
            await onSuccess({ switchedAccount: mergeRes.switchedAccount, survivingUid: mergeRes.survivingUid });
        } catch (err) {
            setError(formatFirebaseAuthError(err, "Invalid SMS verification code."));
        } finally {
            await signOut(secondaryAuth).catch(() => {});
            setIsWorking(false);
        }
    }

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
            <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-6 shadow-2xl space-y-4">
                <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-3">
                    <div>
                        <h3 className="text-base font-bold text-white">{title}</h3>
                        <p className="mt-1 text-xs text-slate-400">{description}</p>
                    </div>
                    <button
                        type="button"
                        disabled={isWorking}
                        onClick={onCancel}
                        className="text-slate-400 hover:text-white disabled:opacity-50"
                    >
                        ✕
                    </button>
                </div>

                {conflict && (conflict.maskedEmail || conflict.maskedPhone || conflict.providers.length > 0) && (
                    <div className="rounded-xl border border-blue-500/20 bg-blue-500/10 p-3 text-xs text-blue-200 space-y-1">
                        {conflict.maskedEmail && (
                            <p>
                                Account email: <span className="font-mono font-semibold">{conflict.maskedEmail}</span>
                            </p>
                        )}
                        {conflict.maskedPhone && (
                            <p>
                                Account phone: <span className="font-mono font-semibold">{conflict.maskedPhone}</span>
                            </p>
                        )}
                        {conflict.providers.length > 0 && (
                            <p>
                                Available sign-in methods:{" "}
                                <span className="font-semibold">{formatProviderList(conflict.providers)}</span>
                            </p>
                        )}
                    </div>
                )}

                {showGoogle && (
                    <button
                        type="button"
                        disabled={isWorking}
                        onClick={handleVerifyGoogle}
                        className="flex w-full items-center justify-center gap-2.5 rounded-xl border border-slate-700 bg-slate-800 px-4 py-2.5 text-xs font-semibold text-white hover:bg-slate-700 transition disabled:opacity-50"
                    >
                        Verify & Link with Google
                    </button>
                )}

                {showPassword && (
                    <form onSubmit={handleVerifyPassword} className="space-y-3 border-t border-slate-800 pt-3">
                        <p className="text-xs font-medium text-slate-300">Or verify with Email & Password</p>
                        <input
                            type="email"
                            required
                            value={email}
                            onChange={(e) => setEmail(e.target.value)}
                            placeholder="Existing account email"
                            className="block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                        />
                        <input
                            type="password"
                            required
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            placeholder="Password"
                            className="block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                        />
                        <button
                            type="submit"
                            disabled={isWorking}
                            className="w-full rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition disabled:opacity-50"
                        >
                            {isWorking ? "Verifying & Linking..." : "Verify Password & Link Accounts"}
                        </button>
                    </form>
                )}

                {showPhone && (
                    <div className="space-y-2 border-t border-slate-800 pt-3">
                        <p className="text-xs font-medium text-slate-300">Or verify with Phone SMS</p>
                        {!smsStep ? (
                            <div className="flex gap-2">
                                <input
                                    type="tel"
                                    value={phone}
                                    onChange={(e) => setPhone(e.target.value)}
                                    placeholder="(978) 555-0142"
                                    className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                />
                                <button
                                    type="button"
                                    disabled={isWorking}
                                    onClick={handleSendPhoneCode}
                                    className="rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                                >
                                    Send Code
                                </button>
                            </div>
                        ) : (
                            <div className="space-y-2">
                                <p className="text-[11px] text-slate-400">Code sent to {formatPhoneDisplay(phone)}</p>
                                <div className="flex gap-2">
                                    <input
                                        type="text"
                                        value={smsCode}
                                        onChange={(e) => setSmsCode(e.target.value)}
                                        placeholder="6-digit code"
                                        className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-mono tracking-widest text-slate-100"
                                    />
                                    <button
                                        type="button"
                                        disabled={isWorking}
                                        onClick={handleVerifyPhoneCode}
                                        className="rounded-xl bg-green-600 px-3 py-2 text-xs font-semibold text-white hover:bg-green-500 disabled:opacity-50"
                                    >
                                        Verify & Link
                                    </button>
                                </div>
                            </div>
                        )}
                    </div>
                )}

                <div id="link-modal-recaptcha" />

                {error && (
                    <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-2.5 text-xs text-red-300">
                        {error}
                    </div>
                )}

                <div className="flex justify-end pt-1">
                    <button
                        type="button"
                        disabled={isWorking}
                        onClick={onCancel}
                        className="rounded-xl px-3 py-1.5 text-xs font-semibold text-slate-400 hover:text-white disabled:opacity-50"
                    >
                        Cancel
                    </button>
                </div>
            </div>
        </div>
    );
}
