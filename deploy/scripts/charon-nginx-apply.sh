#!/usr/bin/env bash
#
# charon-nginx-apply.sh — privileged nginx config apply (business rule 18).
#
# The Charon app runs as the unprivileged `charon` user with NoNewPrivileges=true and
# CANNOT touch /etc/nginx (nor sudo). It stages the rendered config in its spool directory
# and writes a request file there; the root-owned charon-nginx-apply.path unit then starts
# charon-nginx-apply.service, which runs:
#
#   charon-nginx-apply.sh --request <spool-dir>
#
# In that mode the script trusts nothing in the spool: it reads the request id and the
# staged config AS THE APP USER (runuser), so a symlink planted there can never make root
# read a file the app could not; it never takes a path or a command from the request; and it
# writes its answer (id, exit code, output) into its own root-owned StateDirectory, never
# into the app-writable spool.
#
# The apply itself: copy the staged config into place, `nginx -t`, reload on success —
# otherwise restore the previous config and exit non-zero, so a bad render can never take
# nginx down.
#
# Manual use by root:  charon-nginx-apply.sh <staged-conf-path>
set -euo pipefail

LIVE="/etc/nginx/conf.d/charon.conf"
BACKUP="/etc/nginx/conf.d/charon.conf.bak"
APP_USER="${CHARON_USER:-charon}"
RESULT_DIR="${STATE_DIRECTORY:-/var/lib/charon-host-actions}"

# apply_file <root-owned staged copy> — prints progress, returns non-zero on failure.
apply_file() {
  local staged="$1"
  [[ -s "$staged" ]] || { echo "staged config is empty" >&2; return 2; }
  if [[ -f "$LIVE" ]]; then cp -f "$LIVE" "$BACKUP"; fi
  cp -f "$staged" "$LIVE"
  chmod 0644 "$LIVE"
  restorecon "$LIVE" >/dev/null 2>&1 || true
  if nginx -t 2>&1; then
    systemctl reload nginx
    echo "nginx config applied and reloaded."
  else
    echo "nginx -t failed — rolling back." >&2
    if [[ -f "$BACKUP" ]]; then cp -f "$BACKUP" "$LIVE"; else rm -f "$LIVE"; fi
    return 1
  fi
}

if [[ "${1:-}" == "--request" ]]; then
  SPOOL="${2:?usage: charon-nginx-apply.sh --request <spool-dir>}"
  # Everything from the spool is read with the app's privileges, never root's.
  ID="$(runuser -u "$APP_USER" -- cat "$SPOOL/nginx-apply.request" 2>/dev/null | head -c 200 | tr -cd 'A-Za-z0-9-' | head -c 64 || true)"
  [[ -n "$ID" ]] || { echo "no readable request id in $SPOOL — ignoring" >&2; exit 0; }
  WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
  rc=0
  if runuser -u "$APP_USER" -- cat "$SPOOL/nginx.conf.staged" > "$WORK/staged" 2>"$WORK/out"; then
    apply_file "$WORK/staged" >>"$WORK/out" 2>&1 || rc=$?
  else
    echo "could not read the staged config as $APP_USER" >>"$WORK/out"; rc=2
  fi
  # Answer through the root-owned result dir: write-then-rename, never into the spool.
  mkdir -p "$RESULT_DIR"
  { printf '%s\n%s\n' "$ID" "$rc"; tail -c 4000 "$WORK/out"; } > "$RESULT_DIR/.nginx-apply.result.tmp"
  chmod 0644 "$RESULT_DIR/.nginx-apply.result.tmp"
  mv -f "$RESULT_DIR/.nginx-apply.result.tmp" "$RESULT_DIR/nginx-apply.result"
  cat "$WORK/out"
  exit "$rc"
fi

# Manual mode (root at a shell): apply the given file.
STAGED="${1:?usage: charon-nginx-apply.sh <staged-conf-path> | --request <spool-dir>}"
[[ -f "$STAGED" ]] || { echo "staged config not found: $STAGED" >&2; exit 2; }
apply_file "$STAGED"
