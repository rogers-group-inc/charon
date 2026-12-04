## cross-cutting/deployment

**What it is:** the deployment artifacts and what must move together when one changes. A process
role is declared in four places; a runtime pin in more (`charon-tech-lifecycle`).

### Roles → units → compose services

| Role | `roleConfig()` flags (`src/utils/role.ts`) | systemd unit | compose service |
|---|---|---|---|
| `migrate` | one-shot `prisma migrate deploy` | `deploy/systemd/charon-migrate.service` | `migrate` |
| `web` | HTTP UI/API + leader-elected schedulers | `deploy/systemd/charon-web.service` (ExecStartPre re-renders + applies nginx) | `web` |
| `endpoint` | agent comms (HTTP + WS), nginx upstream | `deploy/systemd/charon-endpoint@.service` | `endpoint` |
| `enforcer` | enforcement-sync consumer | `deploy/systemd/charon-enforcer@.service` | `enforcer` |
| `worker` | health check, tag reconcile consumers | `deploy/systemd/charon-worker@.service` | `worker` |
| — | all of the above grouped | `deploy/systemd/charon.target` | — |

Every unit runs `node dist/index.js` with `Environment=CHARON_ROLE=<role>`. A new role or flag →
`role.ts` + its test, `src/app.ts`, a unit, a compose service, the installer's unit list, and
`charon-enforcement` → jobs-roles-ha.md.

### The container image

`Dockerfile` (multi-stage, `node:24-trixie` builder → `node:24-trixie-slim` runtime, with
`postgresql-client-17` named by major for backups) + `docker-entrypoint.sh` (loads `/app/state/.env` written by the
wizard). `.github/workflows/docker.yml` computes the commit count, bakes it as
`CHARON_BUILD_COMMIT_COUNT`, and pushes to GHCR (`ghcr.io/<org>/charon`).
`docker-compose.yml` runs the roles as services behind an `nginx` service
(`deploy/nginx/Dockerfile.pqc` builds the PQC-capable nginx).

**The image builds the endpoint agent itself.** A `golang:1.26-trixie` stage supplies the Go
toolchain and pre-downloads the agent's modules; the runtime image carries `/usr/local/go`, the
`agent/` source and the module cache (`GOMODCACHE`), so Integrations → Agents → Build needs no
network. The Go pin moves with `agent/go.mod` (`check:versions` family `go`). On RHEL,
`deploy/install-rhel.sh` installs `go-toolset` and warns when it is older than the agent needs;
a host with no usable Go still runs — the Build card says why it cannot build. Built binaries
land under `data/agents/` in the state dir. `compose.dev.yml` bind-mounts `./agent` read-only
for the same purpose.

**Agents must reach the server over HTTPS.** The agent refuses a plain-http `server_url` (no
TLS means no certificate pin), so `compose.podman.yml` and `compose.dev.yml` — plain HTTP —
cannot take a real agent without a TLS front. `charon-agent login` in SAML / OIDC mode prints
a link built from `CHARON_PUBLIC_URL`, else from the origin the agent reached; set
`CHARON_PUBLIC_URL` when agents and browsers reach the server by different names.

### nginx

`deploy/nginx/charon.conf.template` (`{{TOKENS}}`) → `src/services/nginxRenderer.ts` →
`src/services/nginxApplyService.ts` stages it and writes a request file → the root
`charon-nginx-apply.path` / `.service` pair runs the root-owned copy of
`deploy/scripts/charon-nginx-apply.sh` (`/usr/local/libexec/charon/`), which runs `nginx -t`,
reloads, or rolls back (business rule 18). TLS 1.3 with hybrid `X25519MLKEM768`;
HTTP/2 + HTTP/3. A new location or upstream → template + renderer tokens + the settings feeding
them.

Tokens: `{{SERVER_NAME}}`, `{{WEB_PORT}}`, `{{ENDPOINT_PORT}}`, `{{CERT_PATH}}`, `{{KEY_PATH}}`,
plus the proxy controls rendered from the `proxyConfig` Setting (Server Settings → Web Server →
nginx Proxy, `src/services/proxyConfigService.ts`): `{{HTTPS_PORT}}`, `{{SSL_PROTOCOLS_LIST}}`
(TLSv1.3 only — TLSv1.2 is refused, it cannot negotiate the hybrid group), `{{QUIC_LISTEN}}`,
`{{ALT_SVC_HEADER}}`, `{{HSTS_HEADER}}`, `{{METRICS_ALLOW}}`. A disabled control renders as a
comment line. `deploy/install-rhel.sh` substitutes the same tokens with defaults that match
`proxyConfigService.ts → defaultProxyConfig()` — change both together.

Locations beyond `/` and the endpoint upstream: `location = /metrics` (source-IP allow-list from
`{{METRICS_ALLOW}}`, empty = `deny all`; `METRICS_TOKEN` still gates the app). The server-wide
body limit is 12m.

The leaf certificate is rotated from Server Settings → Web Server
(`src/services/webServerService.ts → rotateCertAndKey()`): the new pair is written in place, the
live config re-staged through the same wrapper (`nginx -t` + reload, old pair restored on
failure). In Docker/dev (no wrapper) the pair is written and nginx must be reloaded by hand.

### RHEL 9.5

`deploy/install-rhel.sh` — idempotent single-node installer: Node 24, PostgreSQL 17 (PGDG; an
existing install keeps its major), nginx, a SHA-256-verified PQC OpenSSL 3.5 build under
`/opt/openssl-3.5` (hard requirement; rebuilt when older than the pinned patch), the `charon` system user +
`/opt/charon`, DB + least-privilege role, generated secrets + `.env` (including
`CHARON_DATA_KEY`), migrations + seed, the per-role units, nginx render, firewalld + SELinux.
Also runs unchanged on Rocky / Alma 9 (no OS check; the lab dev server is Rocky 9.9, whose stock
OpenSSL is already 3.5, so the `/opt` build is skipped).

Three EL9 facts the installer handles (all found by the first real install, 2026-12-04):
- **`npm ci` runs `prisma generate` before `.env` exists**, and the Prisma config needs
  `DATABASE_URL` → a placeholder is exported when `.env` is absent (generate never connects;
  the Dockerfile does the same).
- **The template needs nginx ≥ 1.25.1** (`http2 on;`); EL9's default stream is 1.20 → a host
  below that is switched to the newest `nginx` module stream (1.26 on EL 9.9). A host already on
  ≥ 1.25.1 is left alone.
- **HTTP/3 is rendered only when `nginx -V` shows `--with-http_v3_module`** (otherwise
  `{{QUIC_LISTEN}}` / `{{ALT_SVC_HEADER}}` become comments and the installer warns), and then UDP
  443 is labelled `http_port_t` — the targeted policy labels only TCP 443, and nginx's bind fails.
  The UI's `http3Enabled` default stays `true`; on an nginx without http_v3 a re-render is caught
  by the apply wrapper's `nginx -t` rollback.

It writes NO sudoers file (and removes the old `/etc/sudoers.d/charon-nginx`): the app units
run with `NoNewPrivileges=true`, under which sudo refuses, and without polkit systemd refuses a
non-root restart. Privileged host actions are root `.path` units instead (business rule 18):
`charon-restart.path` → `charon-restart.service` (`systemctl restart --no-block charon.target`)
and `charon-nginx-apply.path` → `charon-nginx-apply.service`, both watching
`/opt/charon/state/host-actions/` (created `charon`-owned, 0700). The installer copies the nginx
wrapper root-owned to `/usr/local/libexec/charon/` on every run — so a wrapper change reaches a
host only when the installer re-runs; the in-app updater cannot touch root's copy (by design).
These four units are not `PartOf=charon.target`. Charon does not manage the host clock (the
Time & NTP tab and its chrony wrapper were removed) — configure chrony with the host.

PostgreSQL `max_connections` is raised to `--pg-max-connections` (default 300) right after the
PostgreSQL step: the four role processes need 4 × (Prisma 25 + pg-boss 10) + 20 = 160 at the
default pools, 260 at the 5000-endpoint pools, 300 for an HA pair (the Capacity Advisor's
formula). Only raised, never lowered; skipped on a standby (pg_basebackup copies the primary's
value, and a hot standby needs at least the primary's); applying it restarts PostgreSQL.

### Backups

`src/services/backupService.ts` streams `pg_dump` (client picked by server MAJOR,
`src/utils/pgClientTools.ts`; credentials via PG* env, never argv, `src/utils/pgEnv.ts`) to
`data/backups/` with owner-only modes (`src/utils/privateFiles.ts`), optionally AES-256-GCM
under a passphrase. A database backup covers the **database only**: the built agent binaries
(`data/agents/`, rebuildable), an uploaded code-signing keystore (`data/signing/`, a private
key — back it up like the TLS key), the uploaded logo (`public/uploads/`), the TLS key and `.env`
(`CHARON_DATA_KEY`) are files under the state dir and need a file-level backup. Device icons are
in the DB and are covered. Scheduled backups (`src/jobs/scheduledBackup.ts`,
leader-only, default off) can copy each finished backup to an off-host directory.

### High availability

`deploy/setup-ha.sh` + `deploy/HA.md`: Postgres streaming replication across two sites, app
leader election via advisory lock, an external GSLB reading `/health`. Updates go standby first,
fail over, then update the new standby — the in-app updater requires a "this node is safe"
confirm.

`setup-ha.sh` flags: `--role primary|standby`, `--standby-ip` (primary), `--primary-ip`
(standby), `--repl-pass-file <file>` (non-interactive replication password, 16–128 alphanumeric —
it is interpolated into SQL; on the primary it is authoritative and ALTERs an existing role).
Addresses are validated (`[A-Za-z0-9._:-]`), the pg_hba mask is /128 for IPv6, and the standby
passes `PGPASSWORD` through `sudo --preserve-env` with `sslmode=require` in the conninfo.
Server Settings → High Availability drives it without hand-copied secrets: per-node bootstrap
scripts (`src/services/haEnrollmentService.ts → renderNodeScript()`) pin the server leaf
SHA-256, register at the public `POST /api/v1/ha/enroll` with a single-use token, wait for
operator approval, download their bundle once and run `setup-ha.sh --repl-pass-file …`
(business rule 9; `deploy/HA.md` → "Building the pair from the UI"). Container installs are not
covered.

### First-run wizard

`src/setup/` + `public/setup.html`: when `web`/`all` starts with no `DATABASE_URL`, the wizard
collects the DB connection as fields (host / port / user / password / database — inside a
compose network the host is the service name, not localhost) and the first admin, generates
`SESSION_SECRET` + `CHARON_DATA_KEY`, creates the target database if missing, writes `.env`
under the state dir, migrates and seeds — then **exits the process**. Something must restart
it (`restart: unless-stopped` in `compose.setup.yml`); a container with no restart policy just
stays down. The RHEL installer writes `.env` itself and never reaches the wizard. On restart the entrypoint
loads `/app/state/.env` and boots the full app; the wizard page polls `/health` and redirects
to login. It never overwrites a working config.

API (`src/setup/setupRoutes.ts`, unauthenticated, first-run only behind the `.setup-complete`
lock): `GET /status`, `POST /preflight` (disk-free advisories for the app, state and local
Postgres volumes), `POST /generate-secret`, `POST /test-connection` and `POST /finalize` — the
last two DB-touching routes are rate-limited by `setupActionLimiter` (15 min / 30) so a network
neighbour can't use them as a connect proxy or brute-force surface. `compose.setup.yml`
exercises the flow.

**When changing this:** run the deploy-surface audit in `SKILL.md`; a container-only change is
also checked against the RHEL path and vice versa — both are supported install shapes.
