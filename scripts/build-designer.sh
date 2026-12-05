#!/usr/bin/env bash
# Builds the Designer into custom_components/hacls/www/designer and packages dist/hacls.zip,
# the file HACS installs from a GitHub release (see hacs.json).
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

(cd "$root/frontend" && yarn install --immutable && HACLS_BUILD=1 yarn build && yarn build:public)

# HACS extracts the zip into custom_components/hacls, so the zip root is the integration folder's content.
python3 "$root/scripts/package_release.py"
