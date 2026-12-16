# PartyLine

This application is being developed as part of a Wentworth Institute of Technology Senior Project.

## Project Overview

Churches, community centers, and non-profit venues frequently rent their facilities to external groups to generate revenue and serve their communities. To ensure the security of the building and to manage post-event turnover, organizations often require an on-duty employee to be available during each rental window, which poses a significant challenge as staffing shifts across rotating employee rosters. Currently, organizations must either provide employees’ personal cell numbers or use costly commercial VoIP systems (e.g., OpenPhone, Dialpad, RingCentral). We aim to address this through an implementation of a cloud communication platform with dynamic calendar scheduling and an API billed by actual usage rather than a per-user basis. Through this implementation, we can route calls and two-way SMS messages to the correct employee without revealing their personal phone number, reducing company expenses and maintaining employee privacy.

---

## Tech Stack

- **Frontend:** React 19, React Router 8 (SPA mode), TypeScript, Tailwind CSS v4, Vite 8
- **Client Communications & Auth:** Firebase Web SDK (Authentication, Firestore, Storage, App Check with reCAPTCHA Enterprise), Twilio Voice SDK (`@twilio/voice-sdk`) for browser WebRTC calling
- **Backend API:** Node.js, Express 5, TypeScript, Firebase Admin SDK, Twilio Node.js SDK
- **Hosting & Infrastructure:** Firebase Hosting (frontend), Google Cloud Run via Docker (backend), Cloud Firestore, Firebase Storage, GitHub Actions CI/CD

---

## File Hierarchy

```text
PartyLine/
├── .env.example                        # Frontend environment variable template (App Check site key)
├── .firebaserc                         # Default Firebase project alias (partyline-phone-system)
├── .gitattributes                      # Enforces LF line endings across macOS and Windows
├── .gitignore                          # Root Git ignore rules (.env, build/, node_modules/, etc.)
├── .prettierignore                     # Files/directories excluded from Prettier formatting checks
├── .prettierrc                         # Prettier formatting configuration (4-space indent, LF)
├── eslint.config.js                    # Shared ESLint configuration for frontend and backend
├── firebase.json                       # Firebase Hosting rewrites (/api/**, /twilio/**), Firestore, Storage, and Emulator config
├── firestore.indexes.json              # Composite Firestore indexes (e.g., twilio_events)
├── firestore.rules                     # Cloud Firestore security rules
├── storage.rules                       # Firebase Storage security rules
├── package.json                        # Frontend dependencies and cross-platform npm scripts
├── package-lock.json                   # Locked frontend dependency tree
├── react-router.config.ts              # React Router v8 config (appDirectory: "src", ssr: false)
├── tsconfig.json                       # Frontend TypeScript compiler configuration
├── vite.config.ts                      # Vite + Tailwind CSS + React Router plugin configuration
├── README.md                           # Project documentation, file hierarchy, and run instructions
│
├── .github/
│   └── workflows/
│       └── firebase-hosting-merge.yml  # GitHub Actions workflow to build and deploy Hosting on push to main
│
├── public/                             # Static web assets served at "/"
│   ├── apple-touch-icon.png            # Apple touch icon & notification icon
│   ├── favicon-16x16.png               # 16x16 favicon
│   ├── favicon-32x32.png               # 32x32 favicon & notification badge
│   ├── favicon.ico                     # Standard browser favicon
│   ├── favicon.svg                     # Vector favicon
│   └── sw.js                           # Service Worker for handling incoming WebRTC call notifications
│
├── src/                                # Frontend React + TypeScript application
│   ├── app.css                         # Global Tailwind CSS styles, dark theme tokens, scrollbar & cursor rules
│   ├── firebase.ts                     # Firebase Web SDK init (Auth, Firestore, Storage, App Check, secondary auth)
│   ├── root.tsx                        # Root HTML shell, providers, error boundary, and hydration fallback
│   ├── routes.ts                       # React Router route table (public, auth, org-scoped, and admin routes)
│   ├── twilioHistory.ts                # Frontend API client for call/SMS history, outbound calls/SMS, and WebRTC tokens
│   │
│   ├── components/                     # Reusable UI components
│   │   ├── AccountLinkModal.tsx        # Modal for resolving/linking conflicting email or phone auth accounts
│   │   ├── ContactModals.tsx           # Modals for creating/editing contacts and contact actions
│   │   ├── Footer.tsx                  # Site footer with legal, SMS terms, opt-out, and contact links
│   │   ├── Icons.tsx                   # Inline SVG icon components
│   │   ├── LinkedAuthMethodsCard.tsx   # Account settings card for managing linked sign-in providers
│   │   └── Navbar.tsx                  # Top navigation bar, org switcher, and active call banner/controls
│   │
│   ├── context/                        # React Context providers
│   │   ├── AppContext.tsx              # Active organization (tenant), members, events, contacts, phone numbers, and invites state
│   │   ├── UserContext.tsx             # Authenticated Firebase user state and profile synchronization
│   │   └── WebRTCCallContext.tsx       # Twilio Voice SDK Device lifecycle, incoming/outgoing browser calls, and ringtone audio
│   │
│   ├── layouts/                        # Route layout wrappers and access guards
│   │   ├── AdminLayout.tsx             # Guard requiring `admin: true` custom claim
│   │   ├── AuthLayout.tsx              # Layout for login and signup pages
│   │   ├── MainLayout.tsx              # Standard page chrome (Navbar + Outlet + Footer)
│   │   └── OrgLayout.tsx               # Guard requiring an active signed-in organization membership
│   │
│   ├── pages/                          # Route page views
│   │   ├── 404Page.tsx                 # Fallback 404 page
│   │   ├── AccountPage.tsx             # User profile, phone verification, and linked auth methods
│   │   ├── AdminAuditPage.tsx          # System-wide audit log viewer (admin only)
│   │   ├── AdminDebugPage.tsx          # System diagnostics, Twilio tests, and dev webhook routing controls (admin only)
│   │   ├── CallHistoryPage.tsx         # Call logs, recordings playback, outbound dialer, and browser call controls
│   │   ├── ContactPage.tsx             # Public contact/support information page
│   │   ├── ContactsPage.tsx            # Organization shared address book / contacts manager
│   │   ├── EventsPage.tsx              # Dynamic rental/event schedule and on-duty host assignment calendar
│   │   ├── HomePage.tsx                # Landing page and organization overview
│   │   ├── LoginPage.tsx               # Email/password, Google, and phone sign-in
│   │   ├── OptOutPage.tsx              # SMS opt-out instructions and compliance details
│   │   ├── OrgOnboardingPage.tsx       # Create a new organization or join via invite code
│   │   ├── OrgSettingsPage.tsx         # Organization phone numbers, voice/SMS routing settings, and fallback config
│   │   ├── OrgUsersPage.tsx            # Organization member roster, roles, and invite management
│   │   ├── PrivacyPolicyPage.tsx       # Privacy policy page
│   │   ├── SMSInboxPage.tsx            # Two-way SMS conversation inbox and outbound messaging
│   │   ├── SignupPage.tsx              # Account registration and invite-based onboarding flow
│   │   ├── SmsTermsPage.tsx            # SMS program terms & conditions
│   │   └── TermsOfServicePage.tsx      # Terms of service page
│   │
│   └── utils/                          # Frontend utility modules
│       ├── apiUrl.ts                   # Resolves backend URL (localhost:8080 locally, api.partyline.lucasbacchi.com live)
│       ├── auditClient.ts              # Sends client-side audit events to the backend
│       ├── authErrors.ts               # Maps Firebase Auth error codes to user-friendly messages
│       ├── contacts.ts                 # Contact lookup, matching, and formatting helpers
│       ├── memberStatus.ts             # Member active/pending status helpers
│       ├── phone.ts                    # E.164 phone normalization and display formatting
│       ├── userAuthApi.ts              # Calls backend auth reconciliation, availability checks, and account merge routes
│       └── webCallPermissions.ts       # Browser microphone, notification permission, and Service Worker registration helpers
│
└── backend/                            # Express + TypeScript backend API (deployed to Cloud Run)
    ├── .dockerignore                   # Docker build exclusions for backend container
    ├── .env.example                    # Backend environment variable template
    ├── .gitignore                      # Backend Git ignore rules (dist/, node_modules/, .env)
    ├── Dockerfile                      # Multi-stage Node 26 Alpine container image for Cloud Run
    ├── README.md                       # Backend-specific setup, Twilio webhook, and Cloud Run documentation
    ├── deploy.mjs                      # Cross-platform (macOS/Linux/Windows) Cloud Run deployment script
    ├── deploy.ps1                      # Legacy Windows PowerShell Cloud Run deployment script
    ├── package.json                    # Backend dependencies and scripts
    ├── package-lock.json               # Locked backend dependency tree
    ├── tsconfig.json                   # Backend TypeScript compiler configuration (NodeNext -> dist/)
    │
    └── src/                            # Backend TypeScript source
        ├── auditLog.ts                 # Firestore audit log writer and query helpers
        ├── devRouting.ts               # Dynamic webhook forwarding/proxying to a dev environment with HMAC signing
        ├── firebase.ts                 # Firebase Admin SDK init (Auth, Firestore, Storage, App Check) & recording archival
        ├── index.ts                    # Express server entrypoint, CORS, Twilio voice/SMS webhooks, and router mounting
        ├── smsProxy.ts                 # On-duty host resolution, SMS proxy forwarding, opt-out handling, and GSM-7 normalization
        ├── twilio.ts                   # Lazy Twilio client factory, config validation, and speech/phone helpers
        │
        ├── middleware/                 # Express request middleware
        │   ├── firebase.ts             # Firebase App Check, ID token, and `admin: true` claim verification
        │   ├── rateLimit.ts            # Per-user / per-IP rate limiting middleware
        │   └── tenantAuth.ts           # Organization membership and role-based authorization middleware
        │
        ├── routes/                     # Express API route modules (mounted under /api and /admin)
        │   ├── auditLogs.ts            # Client and admin audit log endpoints
        │   ├── communicationHistory.ts # Call/SMS logs, recordings proxy, outbound calls/SMS, and WebRTC access tokens
        │   ├── events.ts               # Scheduled rental events CRUD and active event selection
        │   ├── invites.ts              # Organization invite creation, listing, and revocation
        │   ├── join.ts                 # Public/authenticated invite validation and tenant joining
        │   ├── members.ts              # Organization member roster, roles, and removal endpoints
        │   ├── phoneNumbers.ts         # Organization assigned phone number management
        │   ├── tenants.ts              # Organization creation, settings, and deletion
        │   ├── twilioNumbers.ts        # Twilio number search, provisioning, and webhook configuration
        │   └── users.ts                # User profile management, auth reconciliation, and account merging
        │
        └── utils/
            └── phone.ts                # Server-side phone number normalization and validation helpers
```

---

## Prerequisites (macOS & Windows)

1. **Node.js >= 22** (recommended: Node.js 22 LTS or newer; includes `npm`):
    - **macOS:** Install via [nodejs.org](https://nodejs.org/) or Homebrew (`brew install node@22`)
    - **Windows:** Install via [nodejs.org](https://nodejs.org/) or `winget install OpenJS.NodeJS.LTS`
2. **Firebase Credentials (for running the backend locally):**
    - **Option A — Live Firebase Project (Recommended):** Install the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) and run:
        ```bash
        gcloud auth application-default login
        ```
        _(Alternatively, set `GOOGLE_APPLICATION_CREDENTIALS` in your shell to the path of a local Firebase Admin service-account JSON file stored outside the repository. Never commit service-account keys to Git.)_
    - **Option B — Firebase Emulators:** Install `firebase-tools` globally (`npm install -g firebase-tools`) or use the local dev dependency (`npx firebase emulators:start`), and uncomment `FIRESTORE_EMULATOR_HOST` and `FIREBASE_AUTH_EMULATOR_HOST` in `backend/.env`.
3. **Twilio Account & Credentials (required for voice/SMS features):**
    - Twilio Account SID, Standard API Key SID & Secret, Auth Token, and TwiML App SID (configured in `backend/.env`).
    - Note: Basic server startup and `/health` / `/firebase/health` endpoints still run before Twilio credentials are configured.

---

## Steps to Run the Program Locally (macOS & Windows)

All commands below work identically in **Terminal (macOS/Linux)** and **PowerShell / Command Prompt (Windows)** unless noted otherwise.

### 1. Clone the Repository & Install Dependencies

Install dependencies for **both** the root frontend and the `backend/` API:

```bash
git clone https://github.com/lucasbacchi/PartyLine.git
cd PartyLine
npm run install:all
```

_(Equivalent manual steps: run `npm install` in the repository root, then `cd backend && npm install && cd ..`.)_

### 2. Configure Environment Variables

Create the local `.env` files from the provided templates:

**macOS / Linux:**

```bash
cp .env.example .env
cp backend/.env.example backend/.env
```

**Windows (PowerShell):**

```powershell
Copy-Item .env.example .env
Copy-Item backend/.env.example backend/.env
```

Then edit the two `.env` files:

1. **Root `.env`** (Frontend):
    - Set `VITE_FIREBASE_APPCHECK_SITE_KEY` to the project’s reCAPTCHA Enterprise site key.
    - Note: During local `npm run dev`, the frontend automatically enables Firebase App Check debug-token mode and prints a debug token to the browser developer console on first load. Register that debug token in Firebase Console under **App Check > Apps > Manage debug tokens** (or set `SKIP_APP_CHECK=true` in `backend/.env` when testing locally against the backend if an App Check key is not configured, noting that frontend API callers still expect `VITE_FIREBASE_APPCHECK_SITE_KEY` to be populated).
2. **`backend/.env`** (Backend API):
    - Keep `PORT=8080`, `FIREBASE_PROJECT_ID=partyline-phone-system`, and `FIREBASE_STORAGE_BUCKET=partyline-phone-system.firebasestorage.app`.
    - Set `ALLOWED_ORIGINS=http://localhost:5173,http://localhost:5174,https://partyline.lucasbacchi.com,https://api.partyline.lucasbacchi.com`.
    - Fill in `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_AUTH_TOKEN`, and `TWILIO_TWIML_APP_SID` for full Twilio functionality.
    - Set `PUBLIC_BASE_URL=http://localhost:8080` (or your public tunnel URL such as ngrok/Cloudflare Tunnel when testing live Twilio webhooks locally).
    - If using Firebase Emulators instead of live Firebase, uncomment `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080` and `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099` (adjusting `PORT` if Firestore emulator also uses `8080`).

### 3. Start the Backend and Frontend Servers

Open **two terminals** in the repository root:

- **Terminal 1 — Start the Backend API (`http://localhost:8080`):**

    ```bash
    npm run dev:backend
    ```

    _(Or `cd backend && npm run dev`.)_

- **Terminal 2 — Start the Frontend Web App (`http://localhost:5173`):**

    ```bash
    npm run dev
    ```

Open **`http://localhost:5173`** in your browser. When running on `localhost` or `127.0.0.1`, `src/utils/apiUrl.ts` automatically routes API requests to `http://localhost:8080`.

> **Windows PowerShell Note:** If Windows blocks `npm` with `running scripts is disabled on this system` (`npm.ps1`), either run the commands using `npm.cmd` (or Command Prompt) or allow local scripts once in PowerShell with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

---

## Verification, Build & Cross-Platform Checks

Run these commands from the repository root to verify TypeScript compilation, linting, formatting, and production builds on macOS or Windows:

```bash
# Frontend TypeScript check & production build
npm run typecheck
npm run build

# Backend TypeScript build (outputs to backend/dist/)
npm --prefix backend run build

# Build both frontend and backend
npm run build:all

# ESLint & Prettier checks across both frontend and backend
npm run check:all
```

To run the compiled production builds locally:

```bash
# Terminal 1: Production backend
cd backend
npm run build
npm start

# Terminal 2: Preview built frontend via Firebase Hosting emulator
npm run build
npm run serve
```

---

## Deployment

- **Frontend (Firebase Hosting):**
    ```bash
    npm run deploy-hosting
    ```
    Merges to `main` also deploy automatically via `.github/workflows/firebase-hosting-merge.yml`.
- **Backend (Google Cloud Run):**
  From `backend/` (works on both macOS and Windows via `backend/deploy.mjs`):
    ```bash
    cd backend
    npm run deploy
    ```
    See [backend/README.md](backend/README.md) for detailed Twilio webhook, App Check, and Cloud Run configuration notes.
