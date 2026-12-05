"""Package custom_components/hacls into dist/hacls.zip for a HACS zip release.

Uses forward-slash entry names (Windows PowerShell's Compress-Archive does not), and refuses to
package a build without the Designer files.
"""

from __future__ import annotations

import sys
import zipfile
from pathlib import Path

root = Path(__file__).resolve().parent.parent
src = root / "custom_components" / "hacls"
out = root / "dist" / "hacls.zip"

if not (src / "www" / "designer" / "index.html").is_file():
    sys.exit("Designer build missing: run the frontend build first (HACLS_BUILD=1 yarn build).")

if not (src / "www" / "public" / "index.html").is_file():
    sys.exit("Public SPA build missing: run yarn build:public in frontend/ after the Designer build.")

packs_dir = src / "www" / "packs"
if not packs_dir.is_dir() or not any(packs_dir.glob("*/pack.json")):
    sys.exit("House packs missing: expected custom_components/hacls/www/packs/*/pack.json")

out.parent.mkdir(exist_ok=True)
out.unlink(missing_ok=True)
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
    for path in sorted(src.rglob("*")):
        if path.is_dir() or "__pycache__" in path.parts or path.suffix == ".pyc":
            continue
        zf.write(path, path.relative_to(src).as_posix())
print(f"Built {out}")
