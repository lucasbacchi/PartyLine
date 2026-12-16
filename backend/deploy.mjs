import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
    const parsed = {};
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (!arg.startsWith("-")) continue;
        const key = arg.replace(/^-+/, "").toLowerCase();
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
            parsed[key] = next;
            i += 1;
        }
    }
    return parsed;
}

function toYamlString(value) {
    return JSON.stringify(String(value));
}

const args = parseArgs(process.argv.slice(2));
const project = args.project || process.env.GCP_PROJECT || "partyline-phone-system";
const service = args.service || process.env.CLOUD_RUN_SERVICE || "partyline-api";
const allowedOrigins =
    args.allowedorigins ||
    args["allowed-origins"] ||
    process.env.ALLOWED_ORIGINS ||
    "https://partyline.lucasbacchi.com,https://api.partyline.lucasbacchi.com,http://localhost:5173,http://localhost:5174";
const publicBaseUrl =
    args.publicbaseurl ||
    args["public-base-url"] ||
    process.env.PROD_PUBLIC_BASE_URL ||
    "https://api.partyline.lucasbacchi.com";
const region = "us-east1";
const useShell = process.platform === "win32";

const versionCheck = spawnSync("gcloud", ["--version"], { stdio: "ignore", shell: useShell });
if (versionCheck.error || versionCheck.status !== 0) {
    console.error("gcloud CLI was not found. Install the Google Cloud CLI and run `gcloud auth login` first.");
    process.exit(1);
}

console.log(`Deploying ${service} to Cloud Run in ${region} (${project})...`);

const excludedVars = new Set([
    "PORT",
    "K_SERVICE",
    "K_REVISION",
    "K_CONFIGURATION",
    "PUBLIC_BASE_URL",
    "ALLOWED_ORIGINS"
]);

const envMap = new Map();
const envPath = path.join(__dirname, ".env");
if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#") || !line.includes("=")) continue;
        const eqIndex = line.indexOf("=");
        const varName = line.slice(0, eqIndex).trim();
        const varValue = line.slice(eqIndex + 1).trim();
        if (!excludedVars.has(varName)) {
            envMap.set(varName, varValue);
        }
    }
}

envMap.set("ALLOWED_ORIGINS", allowedOrigins);
envMap.set("PUBLIC_BASE_URL", publicBaseUrl);

const yamlLines = Array.from(envMap.entries()).map(([key, value]) => `${key}: ${toYamlString(value)}`);
const tempEnvFile = path.join(os.tmpdir(), `partyline-cloudrun-env-${process.pid}.yaml`);
fs.writeFileSync(tempEnvFile, `${yamlLines.join("\n")}\n`, "utf8");

try {
    const deployArgs = [
        "run",
        "deploy",
        service,
        "--source",
        ".",
        "--project",
        project,
        "--region",
        region,
        "--platform",
        "managed",
        "--allow-unauthenticated",
        "--env-vars-file",
        tempEnvFile
    ];

    const result = spawnSync("gcloud", deployArgs, {
        cwd: __dirname,
        stdio: "inherit",
        shell: useShell
    });

    if (result.error) {
        console.error(result.error.message);
        process.exit(1);
    }
    process.exit(result.status ?? 1);
} finally {
    fs.rmSync(tempEnvFile, { force: true });
}
