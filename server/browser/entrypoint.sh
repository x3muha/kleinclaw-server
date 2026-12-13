#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Debian's Xvfb/x11vnc/websockify/socat provide the desktop and forwarding.
set -Eeuo pipefail
umask 077

fail() { printf '%s\n' "kleinclaw-browser: $*" >&2; exit 1; }
[[ "$(id -u)" != 0 ]] || fail 'Refusing root; run as UID 10001.'
[[ $# == 0 || ( $# == 1 && "$1" == --check-config ) ]] || fail 'No startup URLs or arbitrary Chromium arguments are accepted.'
case "${KLEINCLAW_NO_SANDBOX:-0}" in
  0) sandbox_args=() ;;
  1)
    printf '%s\n' 'WARNING: Explicit isolated-container opt-in disables the Chromium sandbox. Never use a host profile, privileged mode, or public CDP.' >&2
    sandbox_args=(--no-sandbox)
    ;;
  *) fail 'KLEINCLAW_NO_SANDBOX must be 0 (default) or deliberate 1.' ;;
esac

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
password_file="${KLEINCLAW_VNC_PASSWORD_FILE:-/run/secrets/vnc-password}"
python3 "$script_dir/browser_safety.py" check-secret "$password_file" || fail 'A private owner-only nonempty x11vnc password file is required; anonymous VNC is forbidden.'
[[ $# == 0 ]] || { printf '%s\n' 'Configuration valid; no browser launched.'; exit 0; }

export DISPLAY=:99
export XDG_RUNTIME_DIR=/tmp/kleinclaw-runtime
profile_dir=/home/browser/profile
mkdir -p -m 0700 "$XDG_RUNTIME_DIR" "$profile_dir"
chmod 0700 "$XDG_RUNTIME_DIR"
# Do not remove locks or overwrite existing preferences. Refuse incompatible
# startup settings or crash recovery before starting any desktop/browser service.
python3 "$script_dir/browser_safety.py" prepare-profile "$profile_dir" || fail 'Profile requires private operator inspection before startup.'

pids=()
cleanup() {
  trap - EXIT INT TERM
  for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || true; done
}
trap cleanup EXIT
trap 'exit 0' INT TERM

Xvfb "$DISPLAY" -screen 0 1366x900x24 -nolisten tcp &
pids+=("$!")
ready=0
for ((attempt=0; attempt<50; attempt++)); do
  if xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then ready=1; break; fi
  kill -0 "${pids[0]}" 2>/dev/null || fail 'Xvfb exited during startup.'
  sleep 0.1
done
[[ $ready == 1 ]] || fail 'Xvfb did not become ready.'
fluxbox >/dev/null 2>&1 &
pids+=("$!")
x11vnc -display "$DISPLAY" -localhost -rfbauth "$password_file" -forever -shared -quiet -rfbport 5900 &
pids+=("$!")
websockify --web /usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 &
pids+=("$!")
# Chromium CDP itself stays on loopback. Docker must publish the forwarder
# ONLY as 127.0.0.1:9222:9223; other port mappings break CDP's WebSocket URL.
socat TCP-LISTEN:9223,bind=0.0.0.0,reuseaddr,fork TCP:127.0.0.1:9222 &
pids+=("$!")
chromium \
  "${sandbox_args[@]}" \
  --disable-dev-shm-usage --no-first-run --no-default-browser-check \
  --disable-sync --disable-background-networking --disable-extensions \
  --disable-save-password-bubble --lang=de-DE --window-size=1366,900 \
  --user-data-dir="$profile_dir" \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 \
  --new-window about:blank &
pids+=("$!")
printf '%s\n' 'Isolated browser started at about:blank. Only a human should navigate and log in.' >&2
# Any failed service terminates the entire stack; never silently restart into
# a different browser/session or disable its sandbox as a recovery measure.
wait -n "${pids[@]}" || true
fail 'A browser service exited; stopping the isolated stack.'
