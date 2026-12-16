#!/usr/bin/env bash
# Runs a throwaway GNOME Shell in a window (GNOME 49+ "devkit"), with its own
# session bus, and enables the extension only there. Your real session is untouched.
# Needs: sudo apt install mutter-dev-bin
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UUID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["uuid"])' "$ROOT/extension/metadata.json")"

export SHELL_DEBUG=all
export MUTTER_DEBUG_DUMMY_MODE_SPECS="${MUTTER_DEBUG_DUMMY_MODE_SPECS:-1600x1000}"

# A separate settings database, so enabling the extension here does not enable
# it in your real session.
NESTED_CONFIG="$(mktemp -d -t tgqp-nested-XXXXXX)"
trap 'rm -rf "$NESTED_CONFIG"' EXIT
export XDG_CONFIG_HOME="$NESTED_CONFIG"

dbus-run-session -- bash -c "
  gnome-shell --devkit --wayland &
  shell=\$!
  for _ in \$(seq 50); do
    gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell \
      --method org.gnome.Shell.Extensions.EnableExtension '$UUID' >/dev/null 2>&1 && break
    sleep 0.3
  done
  wait \$shell
"
