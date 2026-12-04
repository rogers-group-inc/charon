#!/usr/bin/env bash
#
# install-rhel.sh — single-node Charon installer for RHEL 9.5.
#
# Idempotent and re-runnable. Installs Node 24, PostgreSQL 17, nginx, and a
# PQC-capable OpenSSL 3.5+ (required — RHEL 9.5 stock OpenSSL is too old for the
# hybrid X25519MLKEM768 KEX). Creates the charon system user + /opt/charon,
# installs deps, provisions the DB + least-privilege role, generates secrets +
# .env (incl. the AES-256-GCM data key), applies migrations + seeds, installs
# the per-role systemd units and the root host-action units (restart, nginx
# apply), raises PostgreSQL max_connections, renders nginx, and handles
# firewalld + SELinux.
#
# Usage: sudo ./install-rhel.sh [--server-name charon.example.com]
#                               [--pg-max-connections 300] [--help]
set -euo pipefail

SERVER_NAME=""
PG_MAX_CONNECTIONS=300
APP_DIR=/opt/charon
CHARON_USER=charon
DB_NAME=charon
DB_USER=charon

log()  { printf '\033[36m[charon-install]\033[0m %s\n' "$*"; }
warn() { printf '\033[33m[charon-install] WARN:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m[charon-install] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '2,15p' "$0"
  exit 0
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server-name) SERVER_NAME="$2"; shift 2 ;;
    --pg-max-connections) PG_MAX_CONNECTIONS="$2"; shift 2 ;;
    --help|-h) usage ;;
    *) die "unknown arg: $1 (try --help)" ;;
  esac
done

[[ $EUID -eq 0 ]] || die "run as root (sudo)."
[[ "$PG_MAX_CONNECTIONS" =~ ^[0-9]+$ ]] && (( PG_MAX_CONNECTIONS >= 100 )) || die "--pg-max-connections must be a whole number >= 100."
[[ -n "$SERVER_NAME" ]] || warn "no --server-name given; nginx will use _ (default server). Pass --server-name for a real SAN match."

# ── 1. Packages ────────────────────────────────────────────────────────────────
log "Installing base packages…"
dnf install -y curl git policycoreutils-python-utils firewalld >/dev/null

# Go, for the in-app agent build (Integrations → Agents → Build). The agent's
# go.mod needs Go 1.26+. How new go-toolset is depends on the host's AppStream,
# so an older (or missing) Go is reported and never fatal: nothing else in
# Charon needs Go, and the Agents card says exactly what is missing.
if command -v go >/dev/null 2>&1 && go version | grep -qE 'go1\.(2[6-9]|[3-9][0-9])'; then
  log "Go $(go version | awk '{print $3}') already installed"
else
  log "Installing Go (go-toolset)…"
  dnf install -y go-toolset >/dev/null 2>&1 || warn "Could not install go-toolset — building the agent needs Go 1.26+ (https://go.dev/dl/)"
  if command -v go >/dev/null 2>&1 && ! go version | grep -qE 'go1\.(2[6-9]|[3-9][0-9])'; then
    warn "Go $(go version | awk '{print $3}') is older than the agent's go 1.26: agent builds are refused until Go 1.26+ is installed"
    warn "  (from https://go.dev/dl/, or a newer AppStream). Everything else in Charon works without it."
  fi
fi

# Floor 22 (undici 8 needs >= 22.19, pg-boss 12 >= 22.12); provisions 24. A host
# already on 22 is left alone; one below the floor is moved to 24 in place —
# `dnf install` alone would keep the installed older nodejs, hence the upgrade.
if ! command -v node >/dev/null || [[ "$(node -v | cut -dv -f2 | cut -d. -f1)" -lt 22 ]]; then
  log "Installing Node.js 24 (NodeSource)…"
  dnf -qy module disable nodejs >/dev/null 2>&1 || true
  curl -fsSL https://rpm.nodesource.com/setup_24.x | bash - >/dev/null
  dnf install -y nodejs >/dev/null
  dnf upgrade -y nodejs >/dev/null
fi

# Only a host with no PostgreSQL gets 17. An existing install keeps its major —
# a major upgrade is a pg_dump/restore or pg_upgrade, never a side effect of
# re-running this script (charon-tech-lifecycle → upgrade-playbooks.md).
if ! command -v psql >/dev/null; then
  log "Installing PostgreSQL 17 (PGDG)…"
  dnf install -y https://download.postgresql.org/pub/repos/yum/reporpms/EL-9-x86_64/pgdg-redhat-repo-latest.noarch.rpm >/dev/null || true
  dnf -qy module disable postgresql >/dev/null 2>&1 || true
  dnf install -y postgresql17-server postgresql17 >/dev/null
  [[ -d /var/lib/pgsql/17/data/base ]] || /usr/pgsql-17/bin/postgresql-17-setup initdb
  systemctl enable --now postgresql-17
fi

# PostgreSQL's default max_connections (100) is too small for Charon's own processes: each
# of the four role units below opens a Prisma pool (DATABASE_POOL_SIZE, 25) and a pg-boss
# pool (CHARON_PGBOSS_POOL_SIZE, 10) — 4 x 35 + 20 headroom = 160 at the default pools, 260
# at the 5000-endpoint pools, 300 for an HA pair at the defaults (the Capacity Advisor's
# formula, capacityAdvisorService → computeAdvisor()). Only ever raised: a higher value an
# operator set stays. A standby is skipped — pg_basebackup copies the primary's setting,
# and a hot standby needs max_connections >= the primary's anyway.
PG_SVC="$(systemctl list-unit-files 'postgresql-*.service' --no-legend 2>/dev/null | awk '{print $1}' | sort -V | tail -1)"
PG_CUR="$(sudo -u postgres psql -tAc 'SHOW max_connections' 2>/dev/null || true)"
PG_STANDBY="$(sudo -u postgres psql -tAc 'SELECT pg_is_in_recovery()' 2>/dev/null || true)"
if [[ ! "$PG_CUR" =~ ^[0-9]+$ ]]; then
  warn "Could not read PostgreSQL max_connections — set it to at least $PG_MAX_CONNECTIONS yourself."
elif [[ "$PG_STANDBY" == t ]]; then
  log "PostgreSQL is a standby — max_connections ($PG_CUR) follows the primary."
elif (( PG_CUR < PG_MAX_CONNECTIONS )); then
  log "Raising PostgreSQL max_connections $PG_CUR → $PG_MAX_CONNECTIONS (restarts PostgreSQL)…"
  sudo -u postgres psql -qc "ALTER SYSTEM SET max_connections = $PG_MAX_CONNECTIONS"
  if [[ -n "$PG_SVC" ]]; then systemctl restart "$PG_SVC"; else warn "No postgresql-*.service found — restart PostgreSQL to apply max_connections."; fi
else
  log "PostgreSQL max_connections is $PG_CUR (>= $PG_MAX_CONNECTIONS) — leaving it."
fi

# The site template needs nginx >= 1.25.1 (`http2 on;`). EL9's default stream is
# 1.20, so a host below that moves to the newest nginx module stream AppStream
# offers (1.26 on EL 9.9). A host already on >= 1.25.1 is left as it is.
nginx_ok() { command -v nginx >/dev/null && [[ "$(printf '%s\n' "$(nginx -v 2>&1 | awk -F/ '{print $2}')" 1.25.1 | sort -V | head -1)" == 1.25.1 ]]; }
if ! nginx_ok; then
  NGINX_STREAM="$(dnf -q module list nginx 2>/dev/null | awk '$1=="nginx"{print $2}' | sort -V | tail -1)"
  if [[ -n "$NGINX_STREAM" ]]; then
    log "Selecting the nginx:$NGINX_STREAM module stream (the template needs nginx >= 1.25.1)…"
    dnf -y module switch-to "nginx:$NGINX_STREAM" >/dev/null 2>&1 || dnf -y module enable "nginx:$NGINX_STREAM" >/dev/null || true
  fi
fi
dnf install -y nginx >/dev/null || true
nginx_ok || warn "nginx $(nginx -v 2>&1 | awk -F/ '{print $2}') is older than 1.25.1 — the rendered config (http2 on;) will not load. Install nginx 1.25.1+."

# ── 2. PQC-capable OpenSSL 3.5+ (hard requirement) ──────────────────────────────
# RHEL 9.5 ships OpenSSL 3.0/3.2 (no ML-KEM). Provision 3.5+ under /opt and point
# nginx + Node at it, or fail loudly — we never silently ship classical-only TLS.
OPENSSL_BIN="$(command -v openssl || true)"
OPENSSL_VER="$("$OPENSSL_BIN" version 2>/dev/null | awk '{print $2}')"
need_pqc_openssl=1
# An /opt build older than the pinned patch is rebuilt in place: 3.5.x patch
# releases are security fixes, and the prefix (and so every link to it) is stable.
if [[ -x /opt/openssl-3.5/bin/openssl ]]; then
  opt_ver="$(/opt/openssl-3.5/bin/openssl version 2>/dev/null | awk '{print $2}')"
  if [[ "$(printf '%s\n' "$opt_ver" 3.5.9 | sort -V | head -1)" == 3.5.9 ]]; then
    need_pqc_openssl=0
  else
    log "/opt/openssl-3.5 is ${opt_ver:-unknown}, older than 3.5.9 — rebuilding."
  fi
fi
case "$OPENSSL_VER" in 3.5*|3.6*|4.*) need_pqc_openssl=0 ;; esac

if [[ $need_pqc_openssl -eq 1 ]]; then
  warn "System OpenSSL is ${OPENSSL_VER:-unknown} — too old for X25519MLKEM768."
  log "Building OpenSSL 3.5 under /opt/openssl-3.5 (one-time)…"
  dnf groupinstall -y "Development Tools" >/dev/null || dnf install -y gcc make perl >/dev/null
  tmp="$(mktemp -d)"; pushd "$tmp" >/dev/null
  # SHA-256 from the release's published .sha256; move it with the version.
  curl -fsSL https://github.com/openssl/openssl/releases/download/openssl-3.5.9/openssl-3.5.9.tar.gz -o o.tgz
  echo "603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a  o.tgz" | sha256sum -c - >/dev/null \
    || die "openssl-3.5.9.tar.gz failed its SHA-256 check"
  tar xf o.tgz && cd openssl-3.5.9
  # rpath: without it bin/openssl loads the system libcrypto.so.3 (RHEL's 3.0/3.2,
  # no ML-KEM), and the cert + X25519MLKEM768 checks below would test the wrong library.
  ./Configure --prefix=/opt/openssl-3.5 --openssldir=/opt/openssl-3.5 -Wl,-rpath,/opt/openssl-3.5/lib64 >/dev/null
  make -j"$(nproc)" >/dev/null && make install_sw install_ssldirs >/dev/null
  popd >/dev/null && rm -rf "$tmp"
fi
[[ -x /opt/openssl-3.5/bin/openssl ]] || command -v openssl | grep -q . || die "no PQC-capable OpenSSL available"

# ── 3. App user + code ──────────────────────────────────────────────────────────
id "$CHARON_USER" &>/dev/null || useradd --system --home "$APP_DIR" --shell /sbin/nologin "$CHARON_USER"
if [[ ! -d "$APP_DIR/.git" ]]; then
  log "Cloning Charon into $APP_DIR…"
  git clone https://github.com/rogers-group-inc/charon.git "$APP_DIR"
else
  log "Updating existing checkout…"; git -C "$APP_DIR" pull --ff-only || true
fi
chown -R "$CHARON_USER:$CHARON_USER" "$APP_DIR"
log "Installing npm dependencies + building…"
# npm ci's postinstall runs `prisma generate`, whose config resolves DATABASE_URL —
# but on a first install .env is only written in step 5. generate never contacts
# the database, so a placeholder is enough (the Dockerfile does the same); a re-run
# with .env present loads the real value through prisma.config.ts's dotenv import.
sudo -u "$CHARON_USER" bash -lc "cd $APP_DIR && { [[ -f .env ]] || export DATABASE_URL=postgresql://build:build@localhost:5432/build; } && npm ci && npm run build"

# ── 4. Database + least-privilege role ───────────────────────────────────────────
DB_PASS="$(openssl rand -base64 24 | tr -d '/+=' | head -c 32)"
sudo -u postgres psql -tc "SELECT 1 FROM pg_roles WHERE rolname='$DB_USER'" | grep -q 1 || \
  sudo -u postgres psql -c "CREATE ROLE $DB_USER LOGIN PASSWORD '$DB_PASS'"
sudo -u postgres psql -tc "SELECT 1 FROM pg_database WHERE datname='$DB_NAME'" | grep -q 1 || \
  sudo -u postgres psql -c "CREATE DATABASE $DB_NAME OWNER $DB_USER"

# ── 5. .env with generated secrets ───────────────────────────────────────────────
ENV_FILE="$APP_DIR/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  log "Generating $ENV_FILE…"
  cat > "$ENV_FILE" <<EOF
DATABASE_URL=postgresql://$DB_USER:$DB_PASS@localhost:5432/$DB_NAME
SESSION_SECRET=$(openssl rand -base64 48)
HEALTH_TOKEN=$(openssl rand -base64 24)
METRICS_TOKEN=$(openssl rand -base64 24)
CHARON_DATA_KEY=$(openssl rand -base64 32)
NODE_ENV=production
$( [[ -n "$SERVER_NAME" ]] && echo "CHARON_PUBLIC_URL=https://$SERVER_NAME" )
EOF
  chown "$CHARON_USER:$CHARON_USER" "$ENV_FILE"; chmod 600 "$ENV_FILE"
else
  log ".env exists — leaving it."
fi

# ── 6. Migrate + seed ────────────────────────────────────────────────────────────
log "Applying migrations…"
sudo -u "$CHARON_USER" bash -lc "cd $APP_DIR && set -a && . .env && set +a && npx prisma migrate deploy && npm run db:seed"

# ── 7. systemd units ─────────────────────────────────────────────────────────────
log "Installing systemd units…"
cp "$APP_DIR"/deploy/systemd/charon-*.service "$APP_DIR"/deploy/systemd/charon-*.path "$APP_DIR"/deploy/systemd/charon.target /etc/systemd/system/

# Privileged host actions (business rule 18). The app runs as $CHARON_USER with
# NoNewPrivileges, so it never sudoes: it writes a request file into its spool and a
# root-owned .path unit runs one fixed job. Root never executes a file the app can write —
# the nginx wrapper runs from a root-owned copy, refreshed on every run of this script —
# and reads the spool only as the app user (see the wrapper).
install -d -o root -g root -m 0755 /usr/local/libexec/charon
install -o root -g root -m 0755 "$APP_DIR/deploy/scripts/charon-nginx-apply.sh" /usr/local/libexec/charon/charon-nginx-apply.sh
restorecon -R /usr/local/libexec/charon >/dev/null 2>&1 || true
install -d -o "$CHARON_USER" -g "$CHARON_USER" -m 0700 "$APP_DIR/state" "$APP_DIR/state/host-actions"
# Superseded: a sudo rule cannot work under NoNewPrivileges, and it ran an app-writable file.
rm -f /etc/sudoers.d/charon-nginx

systemctl daemon-reload
systemctl enable charon-migrate.service charon-web.service charon-endpoint@1.service charon-enforcer@1.service charon-worker@1.service charon.target
systemctl enable --now charon-restart.path charon-nginx-apply.path
systemctl start charon.target || true

# ── 8. nginx ──────────────────────────────────────────────────────────────────────
log "Rendering nginx config…"
mkdir -p /etc/nginx/conf.d "$APP_DIR/state/certs"
# Self-signed bootstrap cert if none uploaded yet (operator rotates via the UI).
if [[ ! -f "$APP_DIR/state/certs/charon.crt" ]]; then
  /opt/openssl-3.5/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
    -subj "/CN=${SERVER_NAME:-charon.local}" \
    -keyout "$APP_DIR/state/certs/charon.key" -out "$APP_DIR/state/certs/charon.crt" 2>/dev/null || \
  openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=${SERVER_NAME:-charon.local}" \
    -keyout "$APP_DIR/state/certs/charon.key" -out "$APP_DIR/state/certs/charon.crt"
  chown -R "$CHARON_USER:$CHARON_USER" "$APP_DIR/state/certs"
fi
# HTTP/3 only when this nginx was built with it: EL9's stock nginx (1.20) has no
# QUIC, and `listen … quic` makes it refuse the whole config.
if nginx -V 2>&1 | grep -q -- '--with-http_v3_module'; then
  QUIC_LISTEN='listen 443 quic reuseport;      # HTTP/3'
  ALT_SVC_HEADER="add_header Alt-Svc 'h3=\":443\"; ma=86400' always;   # advertise HTTP/3"
else
  warn "nginx $(nginx -v 2>&1 | awk -F/ '{print $2}') has no HTTP/3 module — serving HTTP/1.1 + HTTP/2 only."
  warn "  Turn HTTP/3 off in Server Settings → Web Server → nginx Proxy before re-rendering, or install an nginx with http_v3."
  QUIC_LISTEN='# HTTP/3 (QUIC) unavailable: this nginx was built without http_v3'
  ALT_SVC_HEADER='# no Alt-Svc: HTTP/3 unavailable'
fi
sed -e "s|{{SERVER_NAME}}|${SERVER_NAME:-_}|g" \
    -e "s|{{WEB_PORT}}|3000|g" -e "s|{{ENDPOINT_PORT}}|3001|g" \
    -e "s|{{CERT_PATH}}|$APP_DIR/state/certs/charon.crt|g" \
    -e "s|{{KEY_PATH}}|$APP_DIR/state/certs/charon.key|g" \
    -e "s|{{HTTPS_PORT}}|443|g" -e "s|{{SSL_PROTOCOLS_LIST}}|TLSv1.3|g" \
    -e "s|{{QUIC_LISTEN}}|${QUIC_LISTEN}|g" \
    -e "s|{{ALT_SVC_HEADER}}|${ALT_SVC_HEADER}|g" \
    -e "s|{{HSTS_HEADER}}|add_header Strict-Transport-Security \"max-age=31536000; includeSubDomains\" always; proxy_hide_header Strict-Transport-Security;|g" \
    -e "s|{{METRICS_ALLOW}}|deny all;|g" \
    "$APP_DIR/deploy/nginx/charon.conf.template" > /etc/nginx/conf.d/charon.conf
# ^ The proxy-control defaults above match proxyConfigService.defaultProxyConfig();
#   Server Settings → Web Server → nginx Proxy re-renders them once adopted.

# ── 9. firewalld + SELinux ────────────────────────────────────────────────────────
log "Configuring firewalld + SELinux…"
systemctl enable --now firewalld >/dev/null 2>&1 || true
firewall-cmd --permanent --add-port=443/tcp >/dev/null 2>&1 || true
firewall-cmd --permanent --add-port=443/udp >/dev/null 2>&1 || true   # HTTP/3
firewall-cmd --reload >/dev/null 2>&1 || true
# Let nginx connect to the localhost app upstreams.
setsebool -P httpd_can_network_connect 1 >/dev/null 2>&1 || true
# HTTP/3 listens on UDP 443, which the targeted policy does not label http_port_t
# (TCP 443 is): without this nginx's bind() is denied and it will not start.
if [[ "$QUIC_LISTEN" == listen* ]]; then
  semanage port -a -t http_port_t -p udp 443 >/dev/null 2>&1 \
    || semanage port -m -t http_port_t -p udp 443 >/dev/null 2>&1 || true
fi

if nginx -t >/dev/null 2>&1; then systemctl enable --now nginx && systemctl reload nginx; else warn "nginx -t failed — review /etc/nginx/conf.d/charon.conf"; fi

# ── 10. Verify PQC KEX is actually negotiated (don't assume) ───────────────────────
log "Verifying hybrid KEX (X25519MLKEM768)…"
sleep 2
OSSL=/opt/openssl-3.5/bin/openssl; [[ -x "$OSSL" ]] || OSSL=openssl
if echo | "$OSSL" s_client -connect "localhost:443" -groups X25519MLKEM768 -tls1_3 2>/dev/null | grep -qi "Negotiated.*MLKEM\|X25519MLKEM768"; then
  log "✓ Hybrid PQC KEX negotiated."
else
  warn "Could not confirm X25519MLKEM768 — check the nginx OpenSSL build (ssl_ecdh_curve)."
fi

log "Done. Charon is at https://${SERVER_NAME:-<host>}/  (first-run setup if .env was absent)."
