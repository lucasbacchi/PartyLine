import { useState, useRef, useEffect } from "react";
import { Link, useNavigate, useSearchParams, Navigate, useLocation } from "react-router";
import {
    EmailAuthProvider,
    GoogleAuthProvider,
    RecaptchaVerifier,
    createUserWithEmailAndPassword,
    linkWithCredential,
    sendEmailVerification,
    sendPasswordResetEmail,
    signInWithEmailAndPassword,
    signInWithPhoneNumber,
    signInWithPopup,
    updateProfile,
    type ConfirmationResult,
    type User
} from "firebase/auth";
import { auth } from "../firebase";
import { useApp } from "../context/AppContext";
import { useUser } from "../context/UserContext";
import { IconBuilding, IconCheckCircle, IconShield, IconUsers } from "../components/Icons";
import AccountLinkModal from "../components/AccountLinkModal";
import { formatPhoneDisplay, normalizePhoneNumber } from "../utils/phone";
import { formatFirebaseAuthError } from "../utils/authErrors";
import {
    cancelTempAccount,
    checkAccountAvailability,
    reconcileAuthSession,
    type ConflictSummary
} from "../utils/userAuthApi";

export function meta() {
    return [
        { title: "Sign In or Sign Up | PartyLine" },
        { name: "description", content: "Access your shared phone number and organization on PartyLine." }
    ];
}

type AuthMode = "signin" | "signup";
type SignupType = "new-org" | "join-org" | "individual";

type LinkModalState = {
    title: string;
    description: string;
    conflict: ConflictSummary | null;
    currentUser: User;
    preferKeep: "current" | "other" | "auto";
    allowPhoneVerification: boolean;
};

function resolveSafeRedirect(rawRedirect: string | null): string {
    if (!rawRedirect) return "/account";
    const trimmed = rawRedirect.trim();
    if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
        return "/account";
    }
    if (trimmed.startsWith("/login") || trimmed.startsWith("/signup")) {
        return "/account";
    }
    return trimmed;
}

export default function LoginPage() {
    const { user, isAuthLoading, createOrganization, joinOrganizationByCode, refreshAuthUser, setAuthFlowActive } =
        useApp();
    const { signOut } = useUser();
    const navigate = useNavigate();
    const location = useLocation();
    const [searchParams] = useSearchParams();
    const postAuthRedirect = resolveSafeRedirect(searchParams.get("redirect"));

    const isSignupPath = location.pathname.startsWith("/signup");
    const modeParam = searchParams.get("mode");
    const authMode: AuthMode = isSignupPath || modeParam === "signup" ? "signup" : "signin";

    const [signupType, setSignupType] = useState<SignupType>(() => {
        const type = searchParams.get("type");
        if (type === "join-org" || type === "individual") return type;
        return "new-org";
    });

    // Form inputs
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    const [displayName, setDisplayName] = useState("");
    const [phoneNumber, setPhoneNumber] = useState("");
    const [orgPhoneNumber, setOrgPhoneNumber] = useState("");
    const [orgName, setOrgName] = useState("");
    const [inviteCode, setInviteCode] = useState(searchParams.get("invite") || "");

    // Unregistered phone completion inputs (when signing in with a new phone)
    const [pendingUnregisteredPhone, setPendingUnregisteredPhone] = useState<{
        user: User;
        phoneNumber: string;
    } | null>(null);
    const [setupOptionalEmail, setSetupOptionalEmail] = useState("");
    const [setupOptionalPassword, setSetupOptionalPassword] = useState("");
    const [linkModalState, setLinkModalState] = useState<LinkModalState | null>(null);

    useEffect(() => {
        const type = searchParams.get("type");
        if (type === "join-org" || type === "individual" || type === "new-org") {
            setSignupType(type);
        }
        const invite = searchParams.get("invite");
        if (invite) {
            setInviteCode(invite);
        }
    }, [searchParams]);

    // Auth status & verification
    const [isLoading, setIsLoading] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [successMessage, setSuccessMessage] = useState<string | null>(null);
    const [phoneVerificationStep, setPhoneVerificationStep] = useState(false);
    const [verificationCode, setVerificationCode] = useState("");
    const [pendingNormalizedPhone, setPendingNormalizedPhone] = useState<string | null>(null);
    const confirmationResultRef = useRef<ConfirmationResult | null>(null);
    const recaptchaVerifier = useRef<RecaptchaVerifier | null>(null);

    useEffect(() => {
        return () => {
            recaptchaVerifier.current?.clear();
            setAuthFlowActive(false);
        };
    }, [setAuthFlowActive]);

    // Redirect if already logged in and not in the middle of onboarding/linking
    useEffect(() => {
        if (
            !isAuthLoading &&
            user &&
            !phoneVerificationStep &&
            !pendingUnregisteredPhone &&
            !linkModalState &&
            !isLoading &&
            !successMessage
        ) {
            navigate(postAuthRedirect, { replace: true });
        }
    }, [
        user,
        isAuthLoading,
        phoneVerificationStep,
        pendingUnregisteredPhone,
        linkModalState,
        isLoading,
        successMessage,
        postAuthRedirect,
        navigate
    ]);

    function handleSwitchMode(targetMode: AuthMode) {
        setErrorMessage(null);
        setSuccessMessage(null);
        setPhoneVerificationStep(false);

        const nextParams = new URLSearchParams(searchParams);
        nextParams.delete("mode");
        const queryString = nextParams.toString() ? `?${nextParams.toString()}` : "";

        if (targetMode === "signup") {
            navigate(`/signup${queryString}`);
        } else {
            navigate(`/login${queryString}`);
        }
    }

    function resetRecaptcha() {
        recaptchaVerifier.current?.clear();
        recaptchaVerifier.current = null;
    }

    async function completeSignupOrgAction() {
        if (signupType === "new-org" && orgName.trim()) {
            const normalizedOrgPhone = orgPhoneNumber.trim()
                ? (normalizePhoneNumber(orgPhoneNumber) ?? orgPhoneNumber.trim())
                : undefined;
            await createOrganization(orgName.trim(), normalizedOrgPhone);
        } else if (signupType === "join-org" && inviteCode.trim()) {
            await joinOrganizationByCode(inviteCode.trim());
        }
    }

    // Google Sign-in / Sign-up
    async function handleGoogleAuth() {
        setIsLoading(true);
        setErrorMessage(null);
        setSuccessMessage(null);
        setAuthFlowActive(true);
        try {
            if (authMode === "signup") {
                if (signupType === "new-org" && !orgName.trim()) {
                    throw new Error("Please provide your organization name before continuing with Google.");
                }
                if (signupType === "join-org" && !inviteCode.trim()) {
                    throw new Error("Please enter your organization invite code before continuing with Google.");
                }
            }

            const provider = new GoogleAuthProvider();
            const result = await signInWithPopup(auth, provider);

            const rec = await reconcileAuthSession(result.user, {
                mode: authMode,
                displayName: displayName.trim() || undefined
            });

            if (rec.status === "conflict_existing_account") {
                setLinkModalState({
                    title: "Account Already Exists",
                    description:
                        "This Google account matches an existing PartyLine profile. Verify your existing sign-in method to link them into a single account.",
                    conflict: rec.conflict,
                    currentUser: result.user,
                    preferKeep: "other",
                    allowPhoneVerification: true
                });
                return;
            }

            if (authMode === "signup") {
                await completeSignupOrgAction();
            }

            setSuccessMessage("Signed in successfully! Redirecting...");
            setTimeout(() => navigate(postAuthRedirect, { replace: true }), 600);
        } catch (error) {
            setErrorMessage(formatFirebaseAuthError(error, "Unable to authenticate with Google."));
        } finally {
            setAuthFlowActive(false);
            setIsLoading(false);
        }
    }

    // Phone Sign-in / Sign-up
    async function handleSendPhoneCode() {
        const normalized = normalizePhoneNumber(phoneNumber);
        if (!normalized) {
            setErrorMessage(
                "Please enter a valid phone number (e.g. (978) 555-0142, 978-555-0142, or +1 978 555 0142)."
            );
            return;
        }

        if (authMode === "signup") {
            if (!displayName.trim()) {
                setErrorMessage("Please enter your full name above before signing up with your phone.");
                return;
            }
            if (signupType === "new-org" && !orgName.trim()) {
                setErrorMessage("Please provide your organization name above.");
                return;
            }
            if (signupType === "join-org" && !inviteCode.trim()) {
                setErrorMessage("Please enter your organization invite code above.");
                return;
            }
        }

        setIsLoading(true);
        setErrorMessage(null);
        setSuccessMessage(null);

        try {
            resetRecaptcha();
            recaptchaVerifier.current = new RecaptchaVerifier(auth, "recaptcha-container", {
                size: "invisible"
            });

            const confirmation = await signInWithPhoneNumber(auth, normalized, recaptchaVerifier.current);
            confirmationResultRef.current = confirmation;
            setPendingNormalizedPhone(normalized);
            setPhoneVerificationStep(true);
            setSuccessMessage(`Verification code sent to ${formatPhoneDisplay(normalized)}`);
        } catch (error) {
            resetRecaptcha();
            setErrorMessage(formatFirebaseAuthError(error, "Failed to send SMS code. Check your phone number."));
        } finally {
            setIsLoading(false);
        }
    }

    async function handleConfirmPhoneCode() {
        if (!verificationCode.trim()) {
            setErrorMessage("Please enter the 6-digit verification code.");
            return;
        }

        setIsLoading(true);
        setErrorMessage(null);
        setSuccessMessage(null);
        setAuthFlowActive(true);

        try {
            if (!confirmationResultRef.current) {
                throw new Error("No pending SMS verification. Please request a new code.");
            }
            const result = await confirmationResultRef.current.confirm(verificationCode.trim());
            const authedUser = result.user;

            const rec = await reconcileAuthSession(authedUser, {
                mode: authMode,
                displayName: displayName.trim() || undefined,
                phoneNumber: pendingNormalizedPhone ?? authedUser.phoneNumber ?? undefined,
                allowCreate: authMode === "signup"
            });

            if (rec.status === "conflict_existing_account") {
                setPhoneVerificationStep(false);
                setLinkModalState({
                    title: "Phone Number Linked to an Existing Account",
                    description:
                        "We found an existing PartyLine account using this phone number. Sign in with your existing method below to link your phone number for SMS sign-in.",
                    conflict: rec.conflict,
                    currentUser: authedUser,
                    preferKeep: "other",
                    allowPhoneVerification: false
                });
                return;
            }

            if (rec.status === "unregistered_phone") {
                setPhoneVerificationStep(false);
                setPendingUnregisteredPhone({
                    user: authedUser,
                    phoneNumber: rec.phoneNumber ?? pendingNormalizedPhone ?? authedUser.phoneNumber ?? ""
                });
                return;
            }

            if (authMode === "signup") {
                if (displayName.trim()) {
                    await updateProfile(authedUser, { displayName: displayName.trim() }).catch(() => {});
                }
                await completeSignupOrgAction();
            }

            setSuccessMessage("Phone verification confirmed! Redirecting...");
            setTimeout(() => navigate(postAuthRedirect, { replace: true }), 600);
        } catch (error) {
            setErrorMessage(formatFirebaseAuthError(error, "Invalid code. Please try again."));
        } finally {
            setAuthFlowActive(false);
            setIsLoading(false);
        }
    }

    async function handleCompletePhoneSignup(e: React.FormEvent) {
        e.preventDefault();
        if (!pendingUnregisteredPhone) return;
        const phoneUser = pendingUnregisteredPhone.user;

        if (!displayName.trim()) {
            setErrorMessage("Please enter your full name.");
            return;
        }
        if (signupType === "new-org" && !orgName.trim()) {
            setErrorMessage("Please provide your organization name.");
            return;
        }
        if (signupType === "join-org" && !inviteCode.trim()) {
            setErrorMessage("Please enter your organization invite code.");
            return;
        }

        setIsLoading(true);
        setErrorMessage(null);
        setAuthFlowActive(true);

        try {
            const cleanEmail = setupOptionalEmail.trim().toLowerCase();
            if (cleanEmail) {
                if (!setupOptionalPassword || setupOptionalPassword.length < 6) {
                    throw new Error("Please enter a password of at least 6 characters to link email sign-in.");
                }
                const availability = await checkAccountAvailability(phoneUser, { email: cleanEmail });
                if (!availability.emailAvailable) {
                    setLinkModalState({
                        title: "Email Address Already Registered",
                        description:
                            "An account with that email already exists. Verify that account below to link your verified phone number to it.",
                        conflict: availability.emailConflict,
                        currentUser: phoneUser,
                        preferKeep: "other",
                        allowPhoneVerification: false
                    });
                    return;
                }
                await linkWithCredential(phoneUser, EmailAuthProvider.credential(cleanEmail, setupOptionalPassword));
                await sendEmailVerification(phoneUser).catch(() => {});
            }

            await updateProfile(phoneUser, { displayName: displayName.trim() }).catch(() => {});
            await reconcileAuthSession(phoneUser, {
                mode: "signup",
                allowCreate: true,
                displayName: displayName.trim(),
                email: cleanEmail || undefined,
                phoneNumber: pendingUnregisteredPhone.phoneNumber
            });

            await completeSignupOrgAction();
            await refreshAuthUser();
            setPendingUnregisteredPhone(null);
            setSuccessMessage("Account created! Redirecting...");
            setTimeout(() => navigate(postAuthRedirect, { replace: true }), 600);
        } catch (error) {
            setErrorMessage(formatFirebaseAuthError(error, "Unable to complete registration."));
        } finally {
            setAuthFlowActive(false);
            setIsLoading(false);
        }
    }

    async function handleDiscardUnregisteredPhone() {
        if (!pendingUnregisteredPhone) return;
        setIsLoading(true);
        setErrorMessage(null);
        try {
            await cancelTempAccount(pendingUnregisteredPhone.user);
            await signOut();
            setPendingUnregisteredPhone(null);
            setVerificationCode("");
            setSuccessMessage(null);
        } finally {
            setIsLoading(false);
        }
    }

    // Email & Password Auth
    async function handleEmailAuth(e: React.FormEvent<HTMLFormElement>) {
        e.preventDefault();
        setErrorMessage(null);
        setSuccessMessage(null);

        if (!email.trim() || !password) {
            setErrorMessage("Please fill out your email and password.");
            return;
        }

        setIsLoading(true);
        setAuthFlowActive(true);

        try {
            const cleanEmail = email.trim().toLowerCase();
            if (authMode === "signup") {
                if (!displayName.trim()) {
                    throw new Error("Please enter your full name.");
                }
                if (signupType === "new-org" && !orgName.trim()) {
                    throw new Error("Please provide your organization name.");
                }
                if (signupType === "join-org" && !inviteCode.trim()) {
                    throw new Error("Please enter your organization invite code.");
                }

                const credential = await createUserWithEmailAndPassword(auth, cleanEmail, password);
                await updateProfile(credential.user, { displayName: displayName.trim() });
                await sendEmailVerification(credential.user).catch(() => {});

                await reconcileAuthSession(credential.user, {
                    mode: "signup",
                    displayName: displayName.trim(),
                    email: cleanEmail
                });

                await completeSignupOrgAction();
                setSuccessMessage("Account created! A verification email has been sent. Redirecting...");
                setTimeout(() => navigate(postAuthRedirect, { replace: true }), 800);
            } else {
                const credential = await signInWithEmailAndPassword(auth, cleanEmail, password);
                await reconcileAuthSession(credential.user, { mode: "signin" });
                setSuccessMessage("Signed in successfully! Redirecting...");
                setTimeout(() => navigate(postAuthRedirect, { replace: true }), 600);
            }
        } catch (error) {
            setErrorMessage(formatFirebaseAuthError(error, "Authentication failed."));
        } finally {
            setAuthFlowActive(false);
            setIsLoading(false);
        }
    }

    async function handlePasswordReset() {
        setErrorMessage(null);
        setSuccessMessage(null);
        if (!email.trim()) {
            setErrorMessage("Enter your email address above first to receive a password reset link.");
            return;
        }
        setIsLoading(true);
        try {
            await sendPasswordResetEmail(auth, email.trim().toLowerCase());
            setSuccessMessage(`Password reset email sent to ${email.trim().toLowerCase()}. Check your inbox.`);
        } catch (error) {
            setErrorMessage(formatFirebaseAuthError(error, "Unable to send password reset email."));
        } finally {
            setIsLoading(false);
        }
    }

    if (isAuthLoading) {
        return (
            <main className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center">
                <div className="flex flex-col items-center gap-3">
                    <div className="w-8 h-8 border-4 border-indigo-500 border-t-transparent rounded-full animate-spin" />
                    <p className="text-sm text-slate-400">Loading...</p>
                </div>
            </main>
        );
    }

    if (
        user &&
        !phoneVerificationStep &&
        !pendingUnregisteredPhone &&
        !linkModalState &&
        !isLoading &&
        !successMessage
    ) {
        return <Navigate to={postAuthRedirect} replace />;
    }

    const normalizedPreview = phoneNumber.trim() ? normalizePhoneNumber(phoneNumber) : null;

    return (
        <>
            <main className="flex-1 flex flex-col justify-center px-4 py-12 sm:px-6 lg:px-8 relative overflow-x-clip">
                <div className="absolute top-1/4 left-1/2 -translate-x-1/2 -z-10 h-96 w-96 rounded-full bg-blue-600/10 blur-[120px] pointer-events-none" />

                <div className="sm:mx-auto sm:w-full sm:max-w-md">
                    <Link to="/" className="flex items-center justify-center gap-2.5 mb-2">
                        <span className="grid h-10 w-10 place-items-center rounded-xl bg-linear-to-tr from-blue-600 to-indigo-500 text-lg font-black text-white shadow-lg shadow-blue-500/25">
                            P
                        </span>
                        <span className="text-2xl font-bold tracking-tight text-white">PartyLine</span>
                    </Link>
                    <h1 className="text-center text-xl font-semibold text-slate-200">
                        {pendingUnregisteredPhone
                            ? "Link or Finish Your Account"
                            : authMode === "signin"
                              ? "Sign in to your account"
                              : "Create your PartyLine account"}
                    </h1>
                    <p className="mt-1 text-center text-xs text-slate-400">
                        {pendingUnregisteredPhone
                            ? `Verified ${formatPhoneDisplay(pendingUnregisteredPhone.phoneNumber)}`
                            : authMode === "signin"
                              ? "Manage your shared organization numbers, duty schedules, and calls."
                              : "One unified phone line for your facilities, events, and host teams."}
                    </p>
                </div>

                <div className="mt-6 sm:mx-auto sm:w-full sm:max-w-lg">
                    <div className="rounded-2xl border border-slate-800 bg-slate-900/90 p-6 sm:p-8 shadow-2xl backdrop-blur-xl">
                        {pendingUnregisteredPhone ? (
                            <div className="space-y-5">
                                <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs text-amber-200 space-y-2">
                                    <p className="font-semibold text-amber-100">
                                        No PartyLine account is linked to{" "}
                                        {formatPhoneDisplay(pendingUnregisteredPhone.phoneNumber)} yet.
                                    </p>
                                    <p>
                                        Already have a PartyLine account with Google or Email & Password? Link this
                                        phone number to your existing account so you don't create a duplicate.
                                    </p>
                                    <button
                                        type="button"
                                        disabled={isLoading}
                                        onClick={() =>
                                            setLinkModalState({
                                                title: "Link Phone to Existing Account",
                                                description: `Verify your existing Google or Email & Password account to attach ${formatPhoneDisplay(pendingUnregisteredPhone.phoneNumber)} to it.`,
                                                conflict: null,
                                                currentUser: pendingUnregisteredPhone.user,
                                                preferKeep: "other",
                                                allowPhoneVerification: false
                                            })
                                        }
                                        className="mt-1 w-full rounded-xl bg-amber-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-amber-400 transition disabled:opacity-50"
                                    >
                                        Link to My Existing Account
                                    </button>
                                </div>

                                <form
                                    onSubmit={handleCompletePhoneSignup}
                                    className="space-y-4 border-t border-slate-800 pt-4"
                                >
                                    <p className="text-xs font-semibold text-slate-200">
                                        Or create a brand-new PartyLine account
                                    </p>

                                    <div className="grid grid-cols-3 gap-2">
                                        <button
                                            type="button"
                                            onClick={() => setSignupType("new-org")}
                                            className={`flex flex-col items-center justify-center rounded-xl p-2.5 text-center border transition ${
                                                signupType === "new-org"
                                                    ? "border-blue-500 bg-blue-500/10 text-white"
                                                    : "border-slate-800 bg-slate-950/60 text-slate-400"
                                            }`}
                                        >
                                            <IconBuilding className="h-4 w-4 mb-1 text-blue-400" />
                                            <span className="text-[11px] font-semibold">Create Org</span>
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setSignupType("join-org")}
                                            className={`flex flex-col items-center justify-center rounded-xl p-2.5 text-center border transition ${
                                                signupType === "join-org"
                                                    ? "border-blue-500 bg-blue-500/10 text-white"
                                                    : "border-slate-800 bg-slate-950/60 text-slate-400"
                                            }`}
                                        >
                                            <IconUsers className="h-4 w-4 mb-1 text-emerald-400" />
                                            <span className="text-[11px] font-semibold">Join with Code</span>
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setSignupType("individual")}
                                            className={`flex flex-col items-center justify-center rounded-xl p-2.5 text-center border transition ${
                                                signupType === "individual"
                                                    ? "border-blue-500 bg-blue-500/10 text-white"
                                                    : "border-slate-800 bg-slate-950/60 text-slate-400"
                                            }`}
                                        >
                                            <IconShield className="h-4 w-4 mb-1 text-purple-400" />
                                            <span className="text-[11px] font-semibold">Individual</span>
                                        </button>
                                    </div>

                                    <div>
                                        <label className="block text-xs font-medium text-slate-300">
                                            Your Full Name
                                        </label>
                                        <input
                                            type="text"
                                            required
                                            value={displayName}
                                            onChange={(e) => setDisplayName(e.target.value)}
                                            placeholder="Jane Doe"
                                            className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                        />
                                    </div>

                                    {signupType === "new-org" && (
                                        <div>
                                            <label className="block text-xs font-medium text-slate-300">
                                                Organization Name
                                            </label>
                                            <input
                                                type="text"
                                                required
                                                value={orgName}
                                                onChange={(e) => setOrgName(e.target.value)}
                                                placeholder="e.g. Somerville Soccer Club"
                                                className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                            />
                                        </div>
                                    )}

                                    {signupType === "join-org" && (
                                        <div>
                                            <label className="block text-xs font-medium text-slate-300">
                                                Organization Invite Code
                                            </label>
                                            <input
                                                type="text"
                                                required
                                                value={inviteCode}
                                                onChange={(e) => setInviteCode(e.target.value.toUpperCase())}
                                                placeholder="e.g. HALL-8821"
                                                className="mt-1 block w-full uppercase tracking-wider rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm font-mono text-slate-100"
                                            />
                                        </div>
                                    )}

                                    <div className="grid gap-3 sm:grid-cols-2">
                                        <div>
                                            <label className="block text-xs font-medium text-slate-300">
                                                Email (Optional)
                                            </label>
                                            <input
                                                type="email"
                                                value={setupOptionalEmail}
                                                onChange={(e) => setSetupOptionalEmail(e.target.value)}
                                                placeholder="you@example.com"
                                                className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100"
                                            />
                                        </div>
                                        <div>
                                            <label className="block text-xs font-medium text-slate-300">
                                                Password (if adding email)
                                            </label>
                                            <input
                                                type="password"
                                                minLength={6}
                                                value={setupOptionalPassword}
                                                onChange={(e) => setSetupOptionalPassword(e.target.value)}
                                                placeholder="Min 6 chars"
                                                className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100"
                                            />
                                        </div>
                                    </div>

                                    <div className="flex gap-2">
                                        <button
                                            type="submit"
                                            disabled={isLoading}
                                            className="flex-1 rounded-xl bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-blue-500 transition disabled:opacity-50"
                                        >
                                            {isLoading ? "Creating..." : "Create New Account"}
                                        </button>
                                        <button
                                            type="button"
                                            disabled={isLoading}
                                            onClick={handleDiscardUnregisteredPhone}
                                            className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-2.5 text-xs font-semibold text-slate-300 hover:bg-slate-700"
                                        >
                                            Cancel
                                        </button>
                                    </div>
                                </form>
                            </div>
                        ) : (
                            <>
                                {/* Mode Switcher Tabs */}
                                <div className="mb-6 grid grid-cols-2 rounded-xl bg-slate-950 p-1 border border-slate-800">
                                    <button
                                        type="button"
                                        onClick={() => handleSwitchMode("signin")}
                                        className={`rounded-lg py-2 text-xs font-semibold transition ${
                                            authMode === "signin"
                                                ? "bg-blue-600 text-white shadow"
                                                : "text-slate-400 hover:text-slate-200"
                                        }`}
                                    >
                                        Sign In
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => handleSwitchMode("signup")}
                                        className={`rounded-lg py-2 text-xs font-semibold transition ${
                                            authMode === "signup"
                                                ? "bg-blue-600 text-white shadow"
                                                : "text-slate-400 hover:text-slate-200"
                                        }`}
                                    >
                                        Sign Up
                                    </button>
                                </div>

                                {/* Sign Up Flow Selection */}
                                {authMode === "signup" && (
                                    <div className="mb-6 space-y-4">
                                        <div>
                                            <label className="block text-xs font-medium text-slate-400 mb-2">
                                                What would you like to do?
                                            </label>
                                            <div className="grid grid-cols-3 gap-2">
                                                <button
                                                    type="button"
                                                    onClick={() => setSignupType("new-org")}
                                                    className={`flex flex-col items-center justify-center rounded-xl p-3 text-center border transition ${
                                                        signupType === "new-org"
                                                            ? "border-blue-500 bg-blue-500/10 text-white ring-1 ring-blue-500"
                                                            : "border-slate-800 bg-slate-950/60 text-slate-400 hover:border-slate-700 hover:text-slate-200"
                                                    }`}
                                                >
                                                    <IconBuilding className="h-5 w-5 mb-1 text-blue-400" />
                                                    <span className="text-[11px] font-semibold leading-tight">
                                                        Create Org
                                                    </span>
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => setSignupType("join-org")}
                                                    className={`flex flex-col items-center justify-center rounded-xl p-3 text-center border transition ${
                                                        signupType === "join-org"
                                                            ? "border-blue-500 bg-blue-500/10 text-white ring-1 ring-blue-500"
                                                            : "border-slate-800 bg-slate-950/60 text-slate-400 hover:border-slate-700 hover:text-slate-200"
                                                    }`}
                                                >
                                                    <IconUsers className="h-5 w-5 mb-1 text-emerald-400" />
                                                    <span className="text-[11px] font-semibold leading-tight">
                                                        Join with Code
                                                    </span>
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => setSignupType("individual")}
                                                    className={`flex flex-col items-center justify-center rounded-xl p-3 text-center border transition ${
                                                        signupType === "individual"
                                                            ? "border-blue-500 bg-blue-500/10 text-white ring-1 ring-blue-500"
                                                            : "border-slate-800 bg-slate-950/60 text-slate-400 hover:border-slate-700 hover:text-slate-200"
                                                    }`}
                                                >
                                                    <IconShield className="h-5 w-5 mb-1 text-purple-400" />
                                                    <span className="text-[11px] font-semibold leading-tight">
                                                        Individual
                                                    </span>
                                                </button>
                                            </div>
                                        </div>

                                        <div>
                                            <label className="block text-xs font-medium text-slate-300">
                                                Your Full Name
                                            </label>
                                            <input
                                                type="text"
                                                value={displayName}
                                                onChange={(e) => setDisplayName(e.target.value)}
                                                placeholder="Jane Doe"
                                                className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                                            />
                                        </div>

                                        {signupType === "new-org" && (
                                            <div className="rounded-xl border border-blue-500/20 bg-blue-500/5 p-4 space-y-3">
                                                <div>
                                                    <label className="block text-xs font-semibold text-blue-300">
                                                        Organization Name
                                                    </label>
                                                    <input
                                                        type="text"
                                                        value={orgName}
                                                        onChange={(e) => setOrgName(e.target.value)}
                                                        placeholder="e.g. Somerville Soccer Club, Veterans Hall"
                                                        className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                                    />
                                                </div>
                                                <div>
                                                    <label className="block text-xs font-medium text-slate-300">
                                                        Organization / Twilio Phone Number (Optional)
                                                    </label>
                                                    <input
                                                        type="tel"
                                                        value={orgPhoneNumber}
                                                        onChange={(e) => setOrgPhoneNumber(e.target.value)}
                                                        placeholder="(978) 997-2789 or +19789972789"
                                                        className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                                    />
                                                    <p className="mt-1 text-[11px] text-slate-500">
                                                        You can also configure phone numbers anytime in Org Settings.
                                                    </p>
                                                </div>
                                            </div>
                                        )}

                                        {signupType === "join-org" && (
                                            <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-4 space-y-2">
                                                <label className="block text-xs font-semibold text-emerald-300">
                                                    Organization Invite Code
                                                </label>
                                                <input
                                                    type="text"
                                                    value={inviteCode}
                                                    onChange={(e) => setInviteCode(e.target.value.toUpperCase())}
                                                    placeholder="e.g. HALL-8821"
                                                    className="mt-1 block w-full uppercase tracking-wider rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
                                                />
                                                <p className="text-[11px] text-slate-400">
                                                    Ask your organization admin for their team invite code.
                                                </p>
                                            </div>
                                        )}
                                    </div>
                                )}

                                {/* Google Auth */}
                                <div className="space-y-3 mb-6">
                                    <button
                                        type="button"
                                        onClick={handleGoogleAuth}
                                        disabled={isLoading}
                                        className="flex w-full items-center justify-center gap-3 rounded-xl border border-slate-700 bg-slate-800/80 px-4 py-2.5 text-xs sm:text-sm font-semibold text-slate-200 hover:bg-slate-700 hover:text-white transition shadow-sm disabled:opacity-60"
                                    >
                                        <svg className="h-4 w-4" viewBox="0 0 24 24">
                                            <path
                                                fill="#4285F4"
                                                d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.8-2.4 3.65v3.05h3.9c2.28-2.1 3.64-5.2 3.64-9.14z"
                                            />
                                            <path
                                                fill="#34A853"
                                                d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.9-3.05c-1.08.72-2.45 1.16-4.03 1.16-3.1 0-5.74-2.1-6.68-4.93H1.28v3.13C3.26 21.3 7.36 24 12 24z"
                                            />
                                            <path
                                                fill="#FBBC05"
                                                d="M5.32 14.27A7.16 7.16 0 0 1 5 12c0-.79.13-1.57.32-2.27V6.6H1.28A11.967 11.967 0 0 0 0 12c0 1.92.45 3.74 1.28 5.4l4.04-3.13z"
                                            />
                                            <path
                                                fill="#EA4335"
                                                d="M12 4.77c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.36 0 3.26 2.7 1.28 6.6l4.04 3.13c.94-2.83 3.58-4.96 6.68-4.96z"
                                            />
                                        </svg>
                                        Continue with Google
                                    </button>
                                </div>

                                <div className="relative my-6">
                                    <div className="absolute inset-0 flex items-center">
                                        <div className="w-full border-t border-slate-800" />
                                    </div>
                                    <div className="relative flex justify-center text-xs uppercase">
                                        <span className="bg-slate-900 px-3 text-slate-500">
                                            Or continue with email & password
                                        </span>
                                    </div>
                                </div>

                                {/* Email & Password Form */}
                                <form onSubmit={handleEmailAuth} className="space-y-4">
                                    <div>
                                        <label className="block text-xs font-medium text-slate-300">
                                            Email Address
                                        </label>
                                        <input
                                            type="email"
                                            required
                                            value={email}
                                            onChange={(e) => setEmail(e.target.value)}
                                            placeholder="you@organization.com"
                                            className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                                        />
                                    </div>

                                    <div>
                                        <div className="flex items-center justify-between">
                                            <label className="block text-xs font-medium text-slate-300">Password</label>
                                            {authMode === "signin" && (
                                                <button
                                                    type="button"
                                                    onClick={handlePasswordReset}
                                                    className="text-[11px] font-medium text-blue-400 hover:underline"
                                                >
                                                    Forgot password?
                                                </button>
                                            )}
                                        </div>
                                        <input
                                            type="password"
                                            required
                                            minLength={6}
                                            value={password}
                                            onChange={(e) => setPassword(e.target.value)}
                                            placeholder="••••••••"
                                            className="mt-1 block w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                                        />
                                    </div>

                                    <button
                                        type="submit"
                                        disabled={isLoading}
                                        className="w-full rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white shadow-lg shadow-blue-600/25 hover:bg-blue-500 transition disabled:opacity-60"
                                    >
                                        {isLoading
                                            ? "Processing..."
                                            : authMode === "signin"
                                              ? "Sign In with Email"
                                              : signupType === "new-org"
                                                ? "Create Organization & Account"
                                                : "Complete Registration"}
                                    </button>

                                    {authMode === "signup" && (
                                        <p className="text-center text-[11px] text-slate-400">
                                            By registering, you agree to our{" "}
                                            <Link to="/terms" className="text-blue-400 underline hover:text-blue-300">
                                                Terms of Service
                                            </Link>{" "}
                                            and{" "}
                                            <Link to="/privacy" className="text-blue-400 underline hover:text-blue-300">
                                                Privacy Policy
                                            </Link>
                                            .
                                        </p>
                                    )}
                                </form>

                                {/* Phone Authentication Section */}
                                <div className="mt-6 border-t border-slate-800 pt-5">
                                    <p className="text-xs font-medium text-slate-400 mb-3 text-center">
                                        {authMode === "signin" ? "Or sign in via SMS code" : "Or sign up via SMS code"}
                                    </p>

                                    {!phoneVerificationStep ? (
                                        <div className="space-y-2">
                                            <div className="flex gap-2">
                                                <input
                                                    type="tel"
                                                    value={phoneNumber}
                                                    onChange={(e) => setPhoneNumber(e.target.value)}
                                                    placeholder="(978) 555-0142 or +19785550142"
                                                    className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs sm:text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                                />
                                                <button
                                                    type="button"
                                                    onClick={handleSendPhoneCode}
                                                    disabled={isLoading}
                                                    className="rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 hover:text-white transition disabled:opacity-50"
                                                >
                                                    Send Code
                                                </button>
                                            </div>
                                            {phoneNumber.trim() && (
                                                <p className="text-[11px] text-slate-400">
                                                    {normalizedPreview ? (
                                                        <>
                                                            Will send SMS to{" "}
                                                            <span className="font-mono text-slate-200">
                                                                {normalizedPreview}
                                                            </span>
                                                        </>
                                                    ) : (
                                                        <span className="text-amber-300">
                                                            Enter a 10-digit US/Canada number or +country code.
                                                        </span>
                                                    )}
                                                </p>
                                            )}
                                            <p className="text-[11px] text-slate-400 leading-normal">
                                                By requesting an SMS code, you consent to receive an automated
                                                verification text from PartyLine. Message frequency varies. Msg & data
                                                rates may apply. Reply STOP to cancel or HELP for help. View our{" "}
                                                <Link
                                                    to="/sms-terms"
                                                    className="text-blue-400 underline hover:text-blue-300"
                                                >
                                                    SMS Terms
                                                </Link>{" "}
                                                and{" "}
                                                <Link
                                                    to="/privacy"
                                                    className="text-blue-400 underline hover:text-blue-300"
                                                >
                                                    Privacy Policy
                                                </Link>
                                                . Mobile info is never sold or shared for marketing.
                                            </p>
                                        </div>
                                    ) : (
                                        <div className="space-y-2">
                                            <div className="flex gap-2">
                                                <input
                                                    type="text"
                                                    value={verificationCode}
                                                    onChange={(e) => setVerificationCode(e.target.value)}
                                                    placeholder="6-digit SMS code"
                                                    className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs sm:text-sm font-mono tracking-widest text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                                                />
                                                <button
                                                    type="button"
                                                    onClick={handleConfirmPhoneCode}
                                                    disabled={isLoading}
                                                    className="rounded-xl bg-green-600 px-4 py-2 text-xs font-semibold text-white hover:bg-green-500 transition disabled:opacity-50"
                                                >
                                                    Verify & Continue
                                                </button>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setPhoneVerificationStep(false);
                                                    resetRecaptcha();
                                                }}
                                                className="text-[11px] text-slate-400 hover:text-slate-200"
                                            >
                                                Change phone number
                                            </button>
                                        </div>
                                    )}
                                    <div id="recaptcha-container" />
                                </div>
                            </>
                        )}

                        {/* Feedback Messages */}
                        {errorMessage && (
                            <div className="mt-4 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
                                {errorMessage}
                            </div>
                        )}
                        {successMessage && (
                            <div className="mt-4 flex items-center gap-2 rounded-xl border border-green-500/30 bg-green-500/10 p-3 text-xs text-green-300">
                                <IconCheckCircle className="h-4 w-4 shrink-0" />
                                <span>{successMessage}</span>
                            </div>
                        )}
                    </div>

                    {/* Footer Switcher */}
                    {!pendingUnregisteredPhone && (
                        <p className="mt-6 text-center text-xs text-slate-400">
                            {authMode === "signin" ? (
                                <>
                                    Don't have an account yet?{" "}
                                    <button
                                        type="button"
                                        onClick={() => handleSwitchMode("signup")}
                                        className="font-semibold text-blue-400 hover:underline"
                                    >
                                        Sign up for PartyLine
                                    </button>
                                </>
                            ) : (
                                <>
                                    Already have an account?{" "}
                                    <button
                                        type="button"
                                        onClick={() => handleSwitchMode("signin")}
                                        className="font-semibold text-blue-400 hover:underline"
                                    >
                                        Sign in here
                                    </button>
                                </>
                            )}
                        </p>
                    )}
                </div>
            </main>

            {linkModalState && (
                <AccountLinkModal
                    isOpen={true}
                    title={linkModalState.title}
                    description={linkModalState.description}
                    conflict={linkModalState.conflict}
                    currentUser={linkModalState.currentUser}
                    preferKeep={linkModalState.preferKeep}
                    allowPhoneVerification={linkModalState.allowPhoneVerification}
                    onSuccess={async () => {
                        setLinkModalState(null);
                        setPendingUnregisteredPhone(null);
                        await refreshAuthUser();
                        setSuccessMessage("Accounts verified and linked! Redirecting...");
                        setTimeout(() => navigate(postAuthRedirect, { replace: true }), 600);
                    }}
                    onCancel={async () => {
                        const tempUser = linkModalState.currentUser;
                        if (pendingUnregisteredPhone) {
                            // Stay on the unregistered phone setup screen
                            setLinkModalState(null);
                            return;
                        }
                        setIsLoading(true);
                        try {
                            await cancelTempAccount(tempUser);
                            await signOut();
                            setErrorMessage("Sign-in cancelled. No duplicate account was created.");
                        } finally {
                            setLinkModalState(null);
                            setIsLoading(false);
                        }
                    }}
                />
            )}
        </>
    );
}
