#!/usr/bin/env bash
# Removes Quick Panel for Telegram. Your Telegram sign-in is kept unless you
# confirm deleting it.
set -euo pipefail

UUID="telegram-quick-panel@baktybekovich1.github.io"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}/telegram-quick-panel"
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/telegram-quick-panel"

gnome-extensions disable "$UUID" 2>/dev/null || true
current="$(gsettings get org.gnome.shell enabled-extensions)"
updated="$(python3 - "$current" "$UUID" <<'PY'
import ast, sys
raw, uuid = sys.argv[1], sys.argv[2]
raw = raw.replace('@as ', '')
items = ast.literal_eval(raw) if raw.strip() else []
print(repr([i for i in items if i != uuid]))
PY
)"
gsettings set org.gnome.shell enabled-extensions "$updated"

rm -rf "$DEST" "$CACHE"
dconf reset -f /org/gnome/shell/extensions/telegram-quick-panel/ 2>/dev/null || true
echo "Extension removed."

if [[ -d "$DATA" ]]; then
    read -r -p "Also delete your Telegram sign-in and local data ($DATA)? [y/N] " answer
    if [[ "$answer" =~ ^[YyДд] ]]; then
        rm -rf "$DATA"
        echo "Sign-in data deleted."
    else
        echo "Sign-in data kept."
    fi
fi
