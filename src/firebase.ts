import { getApps, initializeApp } from "firebase/app";
import {
    CustomProvider,
    getToken,
    initializeAppCheck,
    ReCaptchaEnterpriseProvider,
    type AppCheck
} from "firebase/app-check";
import { browserPopupRedirectResolver, getAuth, inMemoryPersistence, initializeAuth, type Auth } from "firebase/auth";
import { getFirestore } from "firebase/firestore";
import { getStorage } from "firebase/storage";

const firebaseConfig = {
    apiKey: "AIzaSyDumaA28ACpB3cb9l7fRxGcTzU3eoZHVrM",
    authDomain: "partyline-phone-system.firebaseapp.com",
    projectId: "partyline-phone-system",
    storageBucket: "partyline-phone-system.firebasestorage.app",
    messagingSenderId: "488790666782",
    appId: "1:488790666782:web:12d5abad9b408dd33e480f",
    measurementId: "G-TQ922JM0P4"
};

// Initialize Firebase
const app = getApps().find((a) => a.name === "[DEFAULT]") ?? initializeApp(firebaseConfig);
const appCheckSiteKey = import.meta.env.VITE_FIREBASE_APPCHECK_SITE_KEY;
const isDevelopment = import.meta.env.DEV;

if (typeof window !== "undefined" && isDevelopment) {
    (globalThis as typeof globalThis & { FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean }).FIREBASE_APPCHECK_DEBUG_TOKEN =
        true;
}

const appCheck =
    typeof window !== "undefined" && appCheckSiteKey
        ? initializeAppCheck(app, {
              provider: new ReCaptchaEnterpriseProvider(appCheckSiteKey),
              isTokenAutoRefreshEnabled: true
          })
        : undefined;
const auth = getAuth(app);
const db = getFirestore(app);
const storage = getStorage(app);

function getFirebaseAppCheck(): AppCheck {
    if (typeof window === "undefined") {
        throw new Error("Firebase App Check is only available in a browser.");
    }

    if (!appCheck) {
        throw new Error("VITE_FIREBASE_APPCHECK_SITE_KEY is required to initialize Firebase App Check.");
    }

    return appCheck;
}

export async function getFirebaseAppCheckToken(): Promise<string> {
    const { token } = await getToken(getFirebaseAppCheck());
    return token;
}

function getAppCheckExpireTimeMillis(token: string): number {
    try {
        const parts = token.split(".");
        if (parts.length === 3) {
            const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
            if (typeof payload.exp === "number") {
                return payload.exp * 1000;
            }
        }
    } catch {
        // Fallback TTL if token payload cannot be decoded
    }
    return Date.now() + 30 * 60 * 1000;
}

export function getSecondaryAuth(): Auth {
    if (typeof window === "undefined") {
        throw new Error("Secondary auth is only available in a browser.");
    }
    const existing = getApps().find((a) => a.name === "partyline-link-verifier");
    const secondaryApp = existing ?? initializeApp(firebaseConfig, "partyline-link-verifier");

    if (!existing && appCheck) {
        const primaryAppCheck = appCheck;
        initializeAppCheck(secondaryApp, {
            provider: new CustomProvider({
                getToken: async () => {
                    const { token } = await getToken(primaryAppCheck);
                    return {
                        token,
                        expireTimeMillis: getAppCheckExpireTimeMillis(token)
                    };
                }
            }),
            isTokenAutoRefreshEnabled: true
        });
    }

    return existing
        ? getAuth(secondaryApp)
        : initializeAuth(secondaryApp, {
              persistence: inMemoryPersistence,
              popupRedirectResolver: browserPopupRedirectResolver
          });
}

export { auth, db, storage };
export default app;
