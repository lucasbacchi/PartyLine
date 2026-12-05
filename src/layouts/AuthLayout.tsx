import { Outlet } from "react-router";
import Footer from "../components/Footer";

export default function AuthLayout() {
    return (
        <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col justify-between">
            <Outlet />
            <Footer />
        </div>
    );
}
