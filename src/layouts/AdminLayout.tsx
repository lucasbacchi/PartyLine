import { useEffect, useState } from "react";
import { Link, Outlet, useOutletContext } from "react-router";
import { onAuthStateChanged, type User } from "firebase/auth";
import { auth } from "../firebase";
import { IconShield } from "../components/Icons";

type AdminOutletContext = {
    adminUser: User;
};

export function useAdminUser(): User {
    return useOutletContext<AdminOutletContext>().adminUser;
}

export default function AdminLayout() {
    const [user, setUser] = useState<User | null>(null);
    const [isAdmin, setIsAdmin] = useState(false);
    const [isCheckingAuth, setIsCheckingAuth] = useState(true);

    useEffect(
        () =>
            onAuthStateChanged(auth, async (nextUser) => {
                setUser(nextUser);
                if (nextUser) {
                    const token = await nextUser.getIdTokenResult();
                    setIsAdmin(token.claims.admin === true);
                } else {
                    setIsAdmin(false);
                }
                setIsCheckingAuth(false);
            }),
        []
    );

    if (isCheckingAuth) {
        return (
            <main className="flex flex-1 items-center justify-center">
                <div className="h-8 w-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin" />
            </main>
        );
    }

    if (!user) {
        return (
            <main className="mx-auto max-w-3xl p-8 flex-1 flex flex-col items-center justify-center text-center">
                <h1 className="text-3xl font-bold">System Administration</h1>
                <p className="mt-2 text-slate-400">Please sign in with an administrator account to continue.</p>
                <Link
                    to="/login"
                    className="mt-4 rounded-xl bg-blue-600 px-5 py-2 text-sm font-semibold text-white hover:bg-blue-500 transition cursor-pointer"
                >
                    Sign in
                </Link>
            </main>
        );
    }

    if (!isAdmin) {
        return (
            <main className="mx-auto max-w-3xl p-8 flex-1 flex flex-col items-center justify-center text-center">
                <div className="grid h-12 w-12 place-items-center rounded-2xl bg-red-500/10 text-red-400 border border-red-500/20 mb-3">
                    <IconShield className="h-6 w-6" />
                </div>
                <h1 className="text-2xl font-bold">Access Restricted</h1>
                <p className="mt-2 text-sm text-slate-400">
                    Global administrator access is required to view system diagnostics and audit logs.
                </p>
                <Link
                    to="/events"
                    className="mt-4 rounded-xl border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 transition cursor-pointer"
                >
                    Back to Events
                </Link>
            </main>
        );
    }

    return <Outlet context={{ adminUser: user } satisfies AdminOutletContext} />;
}
