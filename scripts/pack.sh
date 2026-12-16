#!/usr/bin/env bash
# Builds the zip to upload to extensions.gnome.org (dist/<uuid>.shell-extension.zip).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/extension"
UUID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["uuid"])' "$SRC/metadata.json")"
OUT="$ROOT/dist/$UUID.shell-extension.zip"

python3 "$ROOT/scripts/compile-po.py" >/dev/null
glib-compile-schemas --strict --dry-run "$SRC/schemas"
mkdir -p "$ROOT/dist"
rm -f "$OUT"

# GNOME 44+ compiles schemas itself, so the compiled file is left out.
python3 - "$SRC" "$OUT" <<'PY'
import pathlib, sys, zipfile
src, out = pathlib.Path(sys.argv[1]), sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for f in sorted(src.rglob('*')):
        if f.is_file() and f.name != 'gschemas.compiled':
            z.write(f, f.relative_to(src))
PY
echo "$OUT"
unzip -l "$OUT" | tail -n +4 | head -n -2 | awk '{print "  " $4}'
