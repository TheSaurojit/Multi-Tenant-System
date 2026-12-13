<#
.SYNOPSIS
  Runs the 50 VU k6 load test against the Next.js Multi-Tenant SaaS Analytics Platform.

.DESCRIPTION
  Verifies prerequisites, checks for generated multi-company session tokens in loadtest-config.json,
  and executes scripts/k6-load-test.js to measure CSV export and dashboard p(95) latency.

.PARAMETER Quick
  Runs a 15-second verification smoke test (50 VUs) instead of the full 2m30s scenario.

.PARAMETER ExportOnly
  Sets EXPORT_RATIO=1 so export-capable VUs benchmark CSV export exclusively, with almost no think time.

.PARAMETER Stress
  Mixed load with almost no think time (0.05s instead of 2-5s), to find throughput regressions.

.PARAMETER VUs
  The number of concurrent virtual users (defaults to 50).

.PARAMETER BaseUrl
  The base application URL (defaults to http://localhost:3000).

.EXAMPLE
  .\scripts\run-loadtest.ps1 -Quick -ExportOnly
  .\scripts\run-loadtest.ps1 -Stress
  .\scripts\run-loadtest.ps1
#>

param(
  [switch]$Quick,
  [switch]$ExportOnly,
  [switch]$Stress,
  [int]$VUs = 50,
  [string]$BaseUrl = "http://localhost:3000"
)

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "    🚀 Multi-Tenant SaaS Platform - 50 VU k6 Load Test     " -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Check if loadtest-config.json exists and has unexpired tokens
$configPath = Join-Path $PSScriptRoot "..\loadtest-config.json"
$needsSeed = -not (Test-Path $configPath)

if (-not $needsSeed) {
  try {
    $cfgRaw = Get-Content $configPath -Raw | ConvertFrom-Json
    if (-not $cfgRaw.vus -or $cfgRaw.vus.Count -lt $VUs) {
      $needsSeed = $true
    } else {
      $firstToken = $cfgRaw.vus[0].token
      $checkScript = "const { jwtVerify } = require('jose'); const sec = new TextEncoder().encode(process.env.JWT_SECRET || 'multi-tenant-saas-jwt-secret-key-32-chars-long'); jwtVerify('$firstToken', sec).then(() => process.exit(0)).catch(() => process.exit(1));"
      & node -e $checkScript 2>$null
      if ($LASTEXITCODE -ne 0) {
        Write-Host "⚠️  Tokens in loadtest-config.json have expired (JWT 7-day TTL elapsed)!" -ForegroundColor Yellow
        $needsSeed = $true
      }
    }
  } catch {
    $needsSeed = $true
  }
}

if ($needsSeed) {
  Write-Host "⚠️  Running load-test seed (50 users, multiple companies/roles, 1M rows/company)..." -ForegroundColor Yellow
  npm run loadtest:seed
  if ($LASTEXITCODE -ne 0) {
    Write-Host "❌ Failed to seed load-test data. Please ensure Docker/Postgres is running." -ForegroundColor Red
    exit 1
  }
}

# 2. Check if target server is running
Write-Host "🔍 Checking server connection at $BaseUrl ..." -ForegroundColor Gray
$serverActive = $false
try {
  $response = Invoke-WebRequest -Uri "$BaseUrl/login" -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
  if ($response.StatusCode -eq 200 -or $response.StatusCode -eq 307 -or $response.StatusCode -eq 308) {
    $serverActive = $true
  }
} catch {
  $serverActive = $false
}

if (-not $serverActive) {
  Write-Host ""
  Write-Host "⚠️  Server at $BaseUrl is not responding!" -ForegroundColor Yellow
  Write-Host "   Start the services and a production server with the REAL export quota (20 / 5 min):" -ForegroundColor White
  Write-Host "   docker compose up -d; npm run build; npm start" -ForegroundColor Cyan
  Write-Host "   (-Stress and -ExportOnly runs also need: `$env:EXPORT_RATE_LIMIT = '5000' on the server)" -ForegroundColor Gray
  Write-Host ""
  exit 1
}

Write-Host "✅ Server is live at $BaseUrl" -ForegroundColor Green
Write-Host "👥 Target VUs: $VUs" -ForegroundColor White

$env:BASE_URL = $BaseUrl
$env:VUS = $VUs
if ($ExportOnly) {
  $env:EXPORT_RATIO = "1"
  Write-Host "📦 Mode: CSV Export Benchmark (EXPORT_RATIO=1)" -ForegroundColor Cyan
} else {
  $env:EXPORT_RATIO = "0.1"
  Write-Host "📊 Mode: Mixed Dashboard (90%) + CSV Export (10%)" -ForegroundColor Cyan
}

if ($Stress -or $ExportOnly) {
  $env:THINK_TIME_MIN = "0.05"
  $env:THINK_TIME_MAX = "0.05"
  Write-Host "🔥 Think time: 0.05s (server needs EXPORT_RATE_LIMIT=5000)" -ForegroundColor Cyan
} else {
  $env:THINK_TIME_MIN = "2"
  $env:THINK_TIME_MAX = "5"
  Write-Host "🧍 Think time: 2-5s (realistic users)" -ForegroundColor Cyan
}

if ($Quick) {
  Write-Host "⚡ Running quick 15s verification run (3s ramp, 10s hold, 2s cooldown)..." -ForegroundColor Magenta
  $env:RAMP_DURATION = "3s"
  $env:DURATION = "10s"
  $env:COOLDOWN_DURATION = "2s"
} else {
  Write-Host "⏱️  Running full benchmark (20s ramp, 2m hold, 10s cooldown)..." -ForegroundColor White
  $env:RAMP_DURATION = "20s"
  $env:DURATION = "2m"
  $env:COOLDOWN_DURATION = "10s"
}

Write-Host ""
Write-Host "Executing: k6 run scripts/k6-load-test.js" -ForegroundColor Gray
Write-Host "------------------------------------------------------------" -ForegroundColor Gray

k6 run (Join-Path $PSScriptRoot "k6-load-test.js")
$k6ExitCode = $LASTEXITCODE

Write-Host ""
Write-Host "------------------------------------------------------------" -ForegroundColor Gray
if ($k6ExitCode -eq 0) {
  Write-Host "🎉 SUCCESS! All thresholds passed: p(95) < 2000ms and zero failed requests." -ForegroundColor Green
} else {
  Write-Host "⚠️  k6 completed with threshold warnings or crossed limits (exit code $k6ExitCode)." -ForegroundColor Yellow
  Write-Host "   Review the p(95) metrics above for export_duration and dashboard_duration." -ForegroundColor Yellow
}
Write-Host "============================================================" -ForegroundColor Cyan

exit $k6ExitCode
