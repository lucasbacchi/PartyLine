import { getApps, initializeApp } from "firebase-admin/app";
import { getAppCheck } from "firebase-admin/app-check";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";

const firebaseStorageBucket = process.env.FIREBASE_STORAGE_BUCKET ?? "partyline-phone-system.firebasestorage.app";
const firebaseProjectId = process.env.FIREBASE_PROJECT_ID ?? "partyline-phone-system";
const firebaseApp =
    getApps()[0] ??
    initializeApp({
        projectId: firebaseProjectId,
        storageBucket: firebaseStorageBucket
    });

export const auth = getAuth(firebaseApp);
export const db = getFirestore(firebaseApp);
export const storage = getStorage(firebaseApp);
export const appCheck = getAppCheck(firebaseApp);

export type TenantRole = "owner" | "admin" | "member" | "viewer";

export async function checkFirebaseServices(): Promise<Record<string, "ok" | "error">> {
    const checks = await Promise.allSettled([
        auth.listUsers(1),
        db.collection("_health").limit(1).get(),
        storage.bucket(firebaseStorageBucket).getMetadata()
    ]);

    return {
        auth: checks[0].status === "fulfilled" ? "ok" : "error",
        db: checks[1].status === "fulfilled" ? "ok" : "error",
        storage: checks[2].status === "fulfilled" ? "ok" : "error"
    };
}

export interface ArchivedRecordingResult {
    url: string;
    storedInFirebase: boolean;
    storagePath?: string;
}

/**
 * Fetches a Twilio recording MP3 and archives it to Firebase Storage, returning
 * whether the file was safely persisted so Twilio's hosted copy can be deleted.
 */
export async function archiveRecordingToFirebaseStorage(
    tenantId: string,
    recordingSid: string,
    mp3Url: string,
    authHeader?: string | string[]
): Promise<ArchivedRecordingResult> {
    try {
        const authCandidates = (Array.isArray(authHeader) ? authHeader : [authHeader]).filter(
            (v): v is string => typeof v === "string" && v.length > 0
        );
        let res: globalThis.Response | null = null;
        if (authCandidates.length === 0) {
            res = await fetch(mp3Url, { signal: AbortSignal.timeout(10_000) });
        } else {
            for (const header of authCandidates) {
                const candidate = await fetch(mp3Url, {
                    signal: AbortSignal.timeout(10_000),
                    headers: { Authorization: header }
                });
                res = candidate;
                if (candidate.ok) break;
            }
        }
        if (!res || !res.ok) {
            console.warn(`Could not fetch audio from ${mp3Url}: ${res?.status} ${res?.statusText ?? "unknown"}`);
            return { url: mp3Url, storedInFirebase: false };
        }

        const contentType = res.headers.get("content-type")?.split(";")[0]?.trim() || "audio/mpeg";
        const arrayBuffer = await res.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        const bucket = storage.bucket(firebaseStorageBucket);
        const destination = `tenants/${tenantId}/recordings/${recordingSid}.mp3`;
        const file = bucket.file(destination);

        await file.save(buffer, {
            contentType,
            metadata: {
                tenantId,
                recordingSid
            }
        });

        let url = "";
        try {
            await file.makePublic();
            url = `https://storage.googleapis.com/${bucket.name}/${destination}`;
        } catch {
            try {
                const [signedUrl] = await file.getSignedUrl({
                    action: "read",
                    expires: Date.now() + 1000 * 60 * 60 * 24 * 365
                });
                url = signedUrl;
            } catch {
                // Uniform bucket-level access or missing signBlob IAM is OK; authenticated backend proxy serves storagePath
                url = "";
            }
        }

        return { url, storedInFirebase: true, storagePath: destination };
    } catch (err) {
        console.warn("Firebase Storage recording upload notice:", err);
        return { url: mp3Url, storedInFirebase: false };
    }
}

export async function uploadRecordingToFirebaseStorage(
    tenantId: string,
    recordingSid: string,
    mp3Url: string,
    authHeader?: string
): Promise<string> {
    const result = await archiveRecordingToFirebaseStorage(tenantId, recordingSid, mp3Url, authHeader);
    return result.url;
}
