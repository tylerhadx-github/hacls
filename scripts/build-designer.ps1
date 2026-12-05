# Builds the Designer into custom_components/hacls/www/designer and packages dist/hacls.zip,
# the file HACS installs from a GitHub release (see hacs.json).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

Push-Location (Join-Path $root 'frontend')
try {
    yarn install --immutable
    if ($LASTEXITCODE -ne 0) { throw 'yarn install failed' }
    $env:HACLS_BUILD = '1'
    yarn build
    if ($LASTEXITCODE -ne 0) { throw 'yarn build failed' }
    yarn build:public
    if ($LASTEXITCODE -ne 0) { throw 'public SPA build failed' }
} finally {
    Remove-Item Env:\HACLS_BUILD -ErrorAction SilentlyContinue
    Pop-Location
}

# HACS extracts the zip into custom_components/hacls, so the zip root is the integration folder's content.
python (Join-Path $PSScriptRoot 'package_release.py')
if ($LASTEXITCODE -ne 0) { throw 'packaging failed' }
