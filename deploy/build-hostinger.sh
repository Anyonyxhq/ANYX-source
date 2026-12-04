#!/usr/bin/env bash
# Builds the web app for Elysium mainnet and packs it for Hostinger (public_html).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/web"
npm run build
cp "$ROOT/deploy/hostinger/.htaccess" dist/.htaccess
rm -f "$ROOT/hostinger-upload.zip"
python - "$ROOT/web/dist" "$ROOT/hostinger-upload.zip" <<'PY'
import os, sys, zipfile
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for d, _, fs in os.walk(src):
        for f in fs:
            p = os.path.join(d, f)
            z.write(p, os.path.relpath(p, src).replace(os.sep, "/"))
print("wrote", out, os.path.getsize(out) // 1024, "KiB")
PY
