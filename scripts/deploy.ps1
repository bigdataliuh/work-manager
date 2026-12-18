# One-command deploy to ECS:
#   1. build release package from committed HEAD (scripts/release.ps1)
#   2. upload package + server deploy script
#   3. install deploy script (sudoers allows tee/chmod on it) and run it
#   4. verify public endpoints
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts/deploy.ps1
#   powershell -ExecutionPolicy Bypass -File scripts/deploy.ps1 -Rollback
[CmdletBinding()]
param(
  [switch]$Rollback,
  [string]$Server = "deploy@47.96.74.166",
  [string]$PublicUrl = "https://jswc.ai-nanjing.cn",
  [string]$KeyFile = (Join-Path $env:USERPROFILE ".ssh\work-manager-ecs")
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

$sshOpts = @("-i", $KeyFile, "-o", "BatchMode=yes", "-o", "ConnectTimeout=15")

function Invoke-Remote([string]$command) {
  ssh @sshOpts $Server $command
  if ($LASTEXITCODE -ne 0) { throw "remote command failed (exit $LASTEXITCODE): $command" }
}

function Send-File([string]$local, [string]$remote) {
  scp @sshOpts $local "${Server}:$remote"
  if ($LASTEXITCODE -ne 0) { throw "upload failed: $local" }
}

if ($Rollback) {
  Invoke-Remote "sudo -n /usr/local/bin/deploy-work-manager rollback"
}
else {
  & (Join-Path $PSScriptRoot "release.ps1")

  Send-File (Join-Path $repo "release\work-manager-release.tgz") "/home/deploy/work-manager-release.tgz"
  Send-File (Join-Path $repo "deploy\scripts\deploy-work-manager.sh") "/home/deploy/deploy-work-manager.sh"

  Invoke-Remote ("tr -d '\r' < /home/deploy/deploy-work-manager.sh > /home/deploy/deploy-work-manager.lf " +
    "&& bash -n /home/deploy/deploy-work-manager.lf " +
    "&& sudo -n tee /usr/local/bin/deploy-work-manager < /home/deploy/deploy-work-manager.lf > /dev/null " +
    "&& sudo -n chmod 755 /usr/local/bin/deploy-work-manager " +
    "&& rm -f /home/deploy/deploy-work-manager.sh /home/deploy/deploy-work-manager.lf")

  Invoke-Remote "sudo -n /usr/local/bin/deploy-work-manager"
}

Write-Host "`n--- public verification"
$failed = $false
if ($PublicUrl -match '^https://(.+)$') {
  $httpUrl = "http://$($Matches[1])/"
  $httpCode = (curl.exe -s -o NUL -w "%{http_code}" --max-time 15 $httpUrl)
  $httpOk = @("301", "308") -contains $httpCode
  if (-not $httpOk) { $failed = $true }
  Write-Host ("{0,-16} {1}  {2}" -f "http->https", $httpCode, $(if ($httpOk) { "ok" } else { "UNEXPECTED" }))
}
$checks = [ordered]@{ "/" = @("200"); "/api/health" = @("200"); "/api/health/ready" = @("200"); "/.env" = @("403", "404"); "/.git/config" = @("403", "404"); "/server/db.js" = @("403", "404"); "/package.json" = @("403", "404") }
foreach ($path in $checks.Keys) {
  $code = (curl.exe -s -o NUL -w "%{http_code}" --max-time 15 "$PublicUrl$path")
  $ok = $checks[$path] -contains $code
  if (-not $ok) { $failed = $true }
  Write-Host ("{0,-16} {1}  {2}" -f $path, $code, $(if ($ok) { "ok" } else { "UNEXPECTED" }))
}
$version = (curl.exe -s --max-time 15 "$PublicUrl/api/health")
Write-Host "health: $version"
if ($failed) { throw "public verification failed" }
Write-Host "deploy verified"
