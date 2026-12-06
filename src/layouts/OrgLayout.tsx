import { Navigate, Outlet } from "react-router";
import { useApp } from "../context/AppContext";

export default function OrgLayout() {
    const { user, isAuthLoading } = useApp();

    if (isAuthLoading) {
        return (
            <main className="flex flex-1 items-center justify-center">
                <div className="h-8 w-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin" />
            </main>
        );
    }

    if (!user) {
        return <Navigate to="/" replace />;
    }

    return <Outlet />;
}
