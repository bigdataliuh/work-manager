# Build a release package from the committed HEAD.
# Output: release/work-manager-release.tgz
#
# Layout inside the package:
#   server/  package.json  package-lock.json  VERSION
#   public/  (index.html, app.js, styles.css, assets/)   <- only this is web-served
#   deploy/nginx/work-manager.conf                        <- installed by the server deploy script
[CmdletBinding()]
param(
  [switch]$AllowDirty
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

function Invoke-Checked([string]$what, [scriptblock]$block) {
  & $block
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit $LASTEXITCODE)" }
}

if (-not $AllowDirty -and (git status --porcelain)) {
  throw "Working tree is dirty. Commit your changes first (release must come from a committed version)."
}

Invoke-Checked "npm run check" { npm run check }

if (-not $AllowDirty -and (git status --porcelain)) {
  git status --short
  throw "Build output differs from the committed files. Run 'npm run build' and commit app.js/index.html."
}

$sha = (git rev-parse --short HEAD).Trim()
$work = Join-Path ([IO.Path]::GetTempPath()) ("wm-release-" + [Guid]::NewGuid().ToString("N"))
$src = Join-Path $work "src"
$stage = Join-Path $work "stage"
New-Item -ItemType Directory -Force -Path $src, $stage | Out-Null

try {
  $tarball = Join-Path $work "head.tar"
  Invoke-Checked "git archive" { git archive --format=tar -o $tarball HEAD }
  Invoke-Checked "tar extract" { tar -xf $tarball -C $src }

  Copy-Item -Recurse (Join-Path $src "server") (Join-Path $stage "server")
  Copy-Item (Join-Path $src "package.json"), (Join-Path $src "package-lock.json") $stage

  $public = Join-Path $stage "public"
  New-Item -ItemType Directory -Force -Path $public | Out-Null
  foreach ($f in "index.html", "app.js", "styles.css") { Copy-Item (Join-Path $src $f) $public }
  if (Test-Path (Join-Path $src "assets")) { Copy-Item -Recurse (Join-Path $src "assets") (Join-Path $public "assets") }

  $nginxDir = Join-Path $stage "deploy\nginx"
  New-Item -ItemType Directory -Force -Path $nginxDir | Out-Null
  Copy-Item (Join-Path $src "deploy\nginx\work-manager.conf") $nginxDir

  $pm2Dir = Join-Path $stage "deploy\pm2"
  New-Item -ItemType Directory -Force -Path $pm2Dir | Out-Null
  if (Test-Path (Join-Path $src "deploy\pm2\ecosystem.config.cjs")) {
    Copy-Item (Join-Path $src "deploy\pm2\ecosystem.config.cjs") $pm2Dir
  }

  [IO.File]::WriteAllText((Join-Path $stage "VERSION"), "$sha`n")

  $outDir = Join-Path $repo "release"
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  $out = Join-Path $outDir "work-manager-release.tgz"
  if (Test-Path $out) { Remove-Item $out }
  Invoke-Checked "tar create" { tar -czf $out -C $stage server public deploy package.json package-lock.json VERSION }

  $size = (Get-Item $out).Length
  Write-Host ("release ready: {0} ({1:N0} bytes, version {2})" -f $out, $size, $sha)
}
finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
