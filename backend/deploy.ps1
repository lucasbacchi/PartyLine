param(
    [string]$Project = $(if ($env:GCP_PROJECT) { $env:GCP_PROJECT } else { "partyline-phone-system" }),
    [string]$Service = $(if ($env:CLOUD_RUN_SERVICE) { $env:CLOUD_RUN_SERVICE } else { "partyline-api" }),
    [string]$AllowedOrigins = $(if ($env:ALLOWED_ORIGINS) { $env:ALLOWED_ORIGINS } else { "https://partyline.lucasbacchi.com,https://api.partyline.lucasbacchi.com,http://localhost:5173,http://localhost:5174" }),
    [string]$PublicBaseUrl = $(if ($env:PROD_PUBLIC_BASE_URL) { $env:PROD_PUBLIC_BASE_URL } else { "https://api.partyline.lucasbacchi.com" })
)

$ErrorActionPreference = "Stop"
$Region = "us-east1"

if (-not (Get-Command gcloud -ErrorAction SilentlyContinue)) {
    throw "gcloud CLI was not found. Install the Google Cloud CLI and run gcloud auth login first."
}

$backendPath = (Resolve-Path $PSScriptRoot).Path

Write-Host "Deploying $Service to Cloud Run in $Region ($Project)..."
Push-Location $backendPath
try {
    $envVars = @()
    if (Test-Path ".env") {
        Get-Content ".env" | ForEach-Object {
            $line = $_.Trim()
            if ($line -and -not $line.StartsWith("#") -and $line.Contains("=")) {
                $varName = ($line.Split("=")[0]).Trim()
                if ($varName -notin @("PORT", "K_SERVICE", "K_REVISION", "K_CONFIGURATION", "PUBLIC_BASE_URL", "ALLOWED_ORIGINS")) {
                    $envVars += $line
                }
            }
        }
    }

    $envVars += "ALLOWED_ORIGINS=$AllowedOrigins"
    $envVars += "PUBLIC_BASE_URL=$PublicBaseUrl"

    $envVarArg = "^||^" + ($envVars -join "||")

    gcloud run deploy $Service `
        --source . `
        --project $Project `
        --region $Region `
        --platform managed `
        --allow-unauthenticated `
        --set-env-vars $envVarArg
} finally {
    Pop-Location
}