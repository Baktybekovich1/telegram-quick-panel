#!/usr/bin/env bash
# Installs Quick Panel for Telegram for the current user and enables it.
# Telegram then starts in the background at every login.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/extension"
UUID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["uuid"])' "$SRC/metadata.json")"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

if [[ $EUID -eq 0 ]]; then
    echo "Run this as your normal user, not as root." >&2
    exit 1
fi

# 1. Dependencies -----------------------------------------------------------
required=(gjs gir1.2-gtk-4.0 gir1.2-adw-1 gir1.2-webkit-6.0)
recommended=(gstreamer1.0-plugins-good gstreamer1.0-libav) # video and voice messages
missing=()
for pkg in "${required[@]}" "${recommended[@]}"; do
    dpkg -s "$pkg" >/dev/null 2>&1 || missing+=("$pkg")
done
if ((${#missing[@]})); then
    echo "Missing packages: ${missing[*]}"
    read -r -p "Install them now with sudo apt? [Y/n] " answer
    if [[ -z "$answer" || "$answer" =~ ^[YyДд] ]]; then
        sudo apt-get install -y "${missing[@]}"
    else
        for pkg in "${required[@]}"; do
            if [[ " ${missing[*]} " == *" $pkg "* ]]; then
                echo "$pkg is required. Aborting." >&2
                exit 1
            fi
        done
    fi
fi

# 2. Build: settings schema and translations --------------------------------
glib-compile-schemas "$SRC/schemas"
python3 "$ROOT/scripts/compile-po.py" >/dev/null

# 3. Copy (replacing a previous install or a development symlink) -----------
mkdir -p "$(dirname "$DEST")"
rm -rf "$DEST"
cp -r "$SRC" "$DEST"
echo "Installed to $DEST"

# 4. Enable -----------------------------------------------------------------
# The running Shell may not know the new extension yet (on Wayland it scans
# extensions only at login), so add it to the enabled list directly.
current="$(gsettings get org.gnome.shell enabled-extensions)"
updated="$(python3 - "$current" "$UUID" <<'PY'
import ast, sys
raw, uuid = sys.argv[1], sys.argv[2]
raw = raw.replace('@as ', '')
items = ast.literal_eval(raw) if raw.strip() else []
if uuid not in items:
    items.append(uuid)
print(repr(items))
PY
)"
gsettings set org.gnome.shell enabled-extensions "$updated"
gnome-extensions enable "$UUID" 2>/dev/null || true

if gnome-extensions info "$UUID" 2>/dev/null | grep -qiE 'state: (active|enabled)'; then
    echo "Enabled. Telegram is starting in the background."
else
    echo
    echo "Enabled. Log out and back in once to start it (GNOME on Wayland"
    echo "loads newly installed extensions only at login)."
fi
