param(
    [string]$BackendFolder = "/var/www/ea-soft-api",
    [ValidateSet("1", "2", "3")]
    [string]$RestartMode = "2",
    [string]$ServiceName,
    [string]$Pm2Name = "ea-soft-api",
    [switch]$ConfirmDeploy
)

# EA-Soft backend update script for Windows PowerShell
# Run this script from any folder; deployment files are read from this script's folder.
# It uploads only the listed application files. It does NOT upload .env or data.
# It backs up existing target files before replacing them.

$ErrorActionPreference = "Stop"
$LocalFolder = $PSScriptRoot

$ServerIP = "104.248.239.23"
$RemoteUser = "root"
$ExpectedBackendVersion = "pppoe-households-2026-11-11"

$FilesToDeploy = @(
    "business-operations.js",
    "customer-details.js",
    "router-time.js",
    "customer.html",
    "workspace-backup.js",
    "server.js",
    "towns.js",
    "shared-vouchers.js",
    "admin-auth.js",
    "terminal.js",
    "network-monitor.js",
    "package.json",
    "package-lock.json"
)

Write-Host "`nEA-Soft backend safe update ($ExpectedBackendVersion)" -ForegroundColor Cyan
Write-Host "Local folder: $LocalFolder"
Write-Host "Remote server: $RemoteUser@$ServerIP"

# Ensure required local files exist before connecting.
$Missing = @()
foreach ($File in $FilesToDeploy) {
    if (-not (Test-Path -LiteralPath (Join-Path $LocalFolder $File) -PathType Leaf)) {
        $Missing += $File
    }
}
if ($Missing.Count -gt 0) {
    Write-Host "`nMissing deployment file(s):" -ForegroundColor Red
    $Missing | ForEach-Object { Write-Host "  - $_" }
    Write-Host "`nThe updater expects all listed files beside this script: $LocalFolder"
    exit 1
}
$ServerFile = Join-Path $LocalFolder "server.js"
if (-not (Select-String -LiteralPath $ServerFile -SimpleMatch "const BACKEND_VERSION = '$ExpectedBackendVersion';" -Quiet)) {
    throw "server.js does not contain the expected PPPoE backend version ($ExpectedBackendVersion). Use the updated backend files."
}

# Confirm SSH/SCP tools exist.
foreach ($Tool in @("ssh", "scp")) {
    if (-not (Get-Command $Tool -ErrorAction SilentlyContinue)) {
        throw "Required command '$Tool' was not found. Install/enable the Windows OpenSSH Client first."
    }
}

$RemoteBackend = if ($BackendFolder) { $BackendFolder } else { Read-Host "Enter the ABSOLUTE backend folder on Ubuntu (example: /var/www/ea-soft-api)" }
if ([string]::IsNullOrWhiteSpace($RemoteBackend) -or -not $RemoteBackend.StartsWith("/")) {
    throw "The remote backend path must be an absolute Linux path, such as /var/www/ea-soft-api."
}
$RemoteBackend = $RemoteBackend.TrimEnd("/")
if ($RemoteBackend -eq "") { throw "Invalid remote backend path." }

Write-Host "`nChoose how the backend is managed:" -ForegroundColor Yellow
Write-Host "  1 = systemd service"
Write-Host "  2 = PM2"
Write-Host "  3 = do not restart automatically (you will restart it manually)"
if (-not $RestartMode) { $RestartMode = Read-Host "Enter 1, 2, or 3" }
if ($RestartMode -notin @("1","2","3")) { throw "Choose 1, 2, or 3." }

if ($RestartMode -eq "1") {
    if (-not $ServiceName) { $ServiceName = Read-Host "Enter the exact systemd service name (example: ea-soft-backend)" }
    if ([string]::IsNullOrWhiteSpace($ServiceName)) { throw "A systemd service name is required." }
}
elseif ($RestartMode -eq "2") {
    if ([string]::IsNullOrWhiteSpace($Pm2Name) -and -not $PSBoundParameters.ContainsKey("Pm2Name")) {
        $Pm2Name = Read-Host "Enter the exact PM2 process name (leave blank to restart all PM2 processes)"
    }
}

if (-not $ConfirmDeploy) {
    $Confirm = Read-Host "`nType DEPLOY to back up and update ${RemoteUser}@${ServerIP}:$RemoteBackend"
    if ($Confirm -cne "DEPLOY") {
        Write-Host "Cancelled. No remote files were changed." -ForegroundColor Yellow
        exit 0
    }
}

$Stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$TempDir = Join-Path $env:TEMP "ea-soft-update-$Stamp"
$StageDir = Join-Path $TempDir "stage"
New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

try {
    foreach ($File in $FilesToDeploy) {
        Copy-Item -LiteralPath (Join-Path $LocalFolder $File) -Destination (Join-Path $StageDir $File)
    }

    # Remote deployment script: back up manager data and target files, install new files,
    # run production-only npm ci,
    # then restart the selected service. .env and data are never copied or deleted.
    $RemoteScriptPath = Join-Path $TempDir "deploy-remote.sh"
    $RemoteScript = @'
#!/usr/bin/env bash
set -Eeuo pipefail

BACKEND="${BACKEND:?BACKEND not set}"
STAMP="${STAMP:?STAMP not set}"
MODE="${MODE:?MODE not set}"
SERVICE="${SERVICE:-}"
PM2NAME="${PM2NAME:-}"
STAGE="/tmp/ea-soft-stage-${STAMP}"

if [[ ! -d "$BACKEND" ]]; then
  echo "ERROR: Backend directory does not exist: $BACKEND" >&2
  exit 10
fi
if [[ ! -f "$STAGE/package.json" || ! -f "$STAGE/package-lock.json" ]]; then
  echo "ERROR: Staged package.json or package-lock.json is missing." >&2
  exit 11
fi
if ! grep -Fq "const BACKEND_VERSION = 'pppoe-households-2026-11-11';" "$STAGE/server.js"; then
  echo "ERROR: Staged server.js is not the expected PPPoE backend version." >&2
  exit 13
fi

cd "$BACKEND"
if [[ ! -f "data/manager.json" ]]; then
  echo "ERROR: data/manager.json is missing; refusing to continue without a data backup." >&2
  exit 14
fi
DATA_BACKUP="data/manager.json.backup-$(date +%Y%m%d-%H%M%S)"
echo "Backing up manager data to: $DATA_BACKUP"
cp -p data/manager.json "$DATA_BACKUP"

BACKUP="$BACKEND/.update-backups/$STAMP"
mkdir -p "$BACKUP"
FILES=(
  "business-operations.js" "customer-details.js" "router-time.js"
  "customer.html" "workspace-backup.js" "server.js" "towns.js"
  "shared-vouchers.js" "admin-auth.js" "terminal.js" "network-monitor.js"
  "package.json" "package-lock.json"
)

echo "Creating backup of existing deployment files at: $BACKUP"
for f in "${FILES[@]}"; do
  if [[ -f "$BACKEND/$f" ]]; then
    cp -p -- "$BACKEND/$f" "$BACKUP/$f"
  fi
done

echo "Copying updated application files..."
for f in "${FILES[@]}"; do
  if [[ ! -f "$STAGE/$f" ]]; then
    echo "ERROR: Staged file missing: $f" >&2
    exit 12
  fi
  install -m 0644 -- "$STAGE/$f" "$BACKEND/$f"
done

echo "Running npm ci --omit=dev..."
if ! npm ci --omit=dev; then
  echo "ERROR: npm ci failed. Restoring backed-up application files..." >&2
  for f in "${FILES[@]}"; do
    if [[ -f "$BACKUP/$f" ]]; then
      cp -p -- "$BACKUP/$f" "$BACKEND/$f"
    fi
  done
  echo "The application files/package manifests were restored. Check npm output and node_modules before restarting." >&2
  exit 20
fi

case "$MODE" in
  systemd)
    echo "Restarting systemd service: $SERVICE"
    systemctl restart "$SERVICE"
    systemctl --no-pager --full status "$SERVICE" || true
    ;;
  pm2)
    if [[ -n "$PM2NAME" ]]; then
      echo "Restarting PM2 process: $PM2NAME"
      pm2 restart "$PM2NAME" --update-env
    else
      echo "Restarting all PM2 processes"
      pm2 restart all --update-env
    fi
    pm2 save
    pm2 status
    ;;
  manual)
    echo "Automatic restart skipped as requested."
    ;;
  *)
    echo "ERROR: Invalid restart mode." >&2
    exit 30
    ;;
esac

rm -rf -- "$STAGE"
echo "Deployment script completed. Backup retained at: $BACKUP"
'@

    # Write UTF-8 without a BOM so Linux bash reads the shebang correctly.
    [System.IO.File]::WriteAllText(
        $RemoteScriptPath,
        $RemoteScript,
        [System.Text.UTF8Encoding]::new($false)
    )

    foreach ($Value in @($RemoteBackend, $ServiceName, $Pm2Name)) {
        if ($Value -match "['`r`n]") {
            throw "The backend path or service name contains a single quote or newline. Use a simple path/name."
        }
    }

    $RemoteStage = "/tmp/ea-soft-stage-$Stamp"
    Write-Host "`nUploading update files to temporary staging folder..." -ForegroundColor Cyan
    & ssh -o BatchMode=yes -o ConnectTimeout=15 "$RemoteUser@$ServerIP" "mkdir -p '$RemoteStage'"
    if ($LASTEXITCODE -ne 0) { throw "Could not create remote staging folder. Configure SSH key authentication for $RemoteUser@$ServerIP and retry." }

    foreach ($File in $FilesToDeploy) {
        & scp -o BatchMode=yes -o ConnectTimeout=15 (Join-Path $StageDir $File) "${RemoteUser}@${ServerIP}:$RemoteStage/$File"
        if ($LASTEXITCODE -ne 0) { throw "Upload failed for $File. Configure SSH key authentication. The backend application files have not been deployed yet." }
    }

    # Pass the remote script and execute it with bash.
    & scp -o BatchMode=yes -o ConnectTimeout=15 $RemoteScriptPath "${RemoteUser}@${ServerIP}:/tmp/ea-soft-deploy-$Stamp.sh"
    if ($LASTEXITCODE -ne 0) { throw "Could not upload the remote deployment script." }

    Write-Host "`nRunning remote manager-data backup, deployment, npm ci --omit=dev, and restart..." -ForegroundColor Cyan
    & ssh -o BatchMode=yes -o ConnectTimeout=15 "$RemoteUser@$ServerIP" "chmod 700 '/tmp/ea-soft-deploy-$Stamp.sh' && BACKEND='$RemoteBackend' STAMP='$Stamp' MODE='$(@{"1"="systemd";"2"="pm2";"3"="manual"}[$RestartMode])' SERVICE='$ServiceName' PM2NAME='$Pm2Name' bash '/tmp/ea-soft-deploy-$Stamp.sh'"
    if ($LASTEXITCODE -ne 0) {
        Write-Host "`nDeployment did not finish successfully. Check the remote error above. Your .env and data were not uploaded or deleted." -ForegroundColor Red
        exit $LASTEXITCODE
    }

    Write-Host "`nBackend update completed. Check that /api/health reports $ExpectedBackendVersion and test the admin login." -ForegroundColor Green
}
finally {
    Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
