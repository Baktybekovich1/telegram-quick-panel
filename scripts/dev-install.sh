#!/usr/bin/env bash
# Development install: links the extension folder into the user's extensions
# directory so edits take effect on the next Shell start (or nested Shell).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/extension"
UUID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["uuid"])' "$SRC/metadata.json")"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

missing=()
for pkg in gir1.2-webkit-6.0 gir1.2-gtk-4.0 gjs; do
    dpkg -s "$pkg" >/dev/null 2>&1 || missing+=("$pkg")
done
if ((${#missing[@]})); then
    echo "Missing packages: ${missing[*]}"
    echo "Install them with:  sudo apt install ${missing[*]}"
    exit 1
fi

glib-compile-schemas "$SRC/schemas"
python3 "$ROOT/scripts/compile-po.py"

mkdir -p "$(dirname "$DEST")"
if [[ -e "$DEST" && ! -L "$DEST" ]]; then
    echo "$DEST exists and is not a symlink; remove it first." >&2
    exit 1
fi
ln -sfn "$SRC" "$DEST"
echo "Linked $DEST -> $SRC"
echo "Test it in a nested Shell:  $ROOT/scripts/run-nested.sh"
