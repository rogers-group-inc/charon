# Touches — leader election, nginx, backup, updater, capacity

Per-service touches. leaderElection's and certInfo/nginx's and the Maintenance-tab block's
Owns / Reads / Used by / Invariants moved verbatim from TOUCHES.md. Code references are
`path/file.ts → symbolName()` — grep the symbol.

## services/leaderElection.ts

**What it owns:** advisory-lock leadership + `charon_is_leader` metric.
**Public API:** `isLeader`, `startLeaderElection`, `stopLeaderElection`.
**Cross-service deps:** a dedicated long-lived `pg` client (NOT the Prisma pool); env
`CHARON_LEADER_LOCK_KEY`, `CHARON_LEADER_RETRY_MS`.
**Used by:** app.ts schedulers (`src/app.ts`), serverSettings `/ha`
(`src/api/routes/serverSettings.ts`), `src/services/haService.ts` (HA tab status), `/health`.
**Invariants:** only the leader runs schedulers/enforcement scheduling. A scheduler started
outside the `onAcquire` path is a split-brain bug (rule 5).
**When changing this:** see `cross-cutting/leader-and-roles.md`.

---

## services/nginxRenderer.ts

**What it owns:** rendering `deploy/nginx/charon.conf.template` (`{{TOKENS}}`) from settings.
**Public API:** `renderNginxConfig`, `sha256Hex`; per-token renderers `renderSslProtocols`,
`renderQuicListen`, `renderAltSvcHeader`, `renderHstsHeader`, `renderMetricsAllow`; type
`NginxSettings`.
**Cross-service deps:** the template; an `NginxSettings` object from the caller (server name,
web / endpoint upstream ports, cert / key paths); the proxy-control tokens come from a
`ProxyConfig` (`src/services/proxyConfigService.ts`).
**Used by:** `src/services/nginxApplyService.ts`, `src/services/webServerService.ts` (render,
drift hash).
**Invariants:** rendering is separate from applying so the UI can preview before touching the
live config. `{{SSL_PROTOCOLS_LIST}}` only ever renders TLSv1.3 (validation refuses 1.2); a
disabled control renders as a comment line.
**When changing this:** a new token → the template, the renderer, `proxyConfigService` and the
`sed` defaults in `deploy/install-rhel.sh` (`deploy` skill → cross-cutting-deployment.md).

---

## services/nginxApplyService.ts

**What it owns:** stage → validate → apply of the rendered nginx config, through root (rule 18).
**Public API:** `renderAndApply`, `applyNginxContents`, `isWrapperAvailable`,
`readLiveNginxConfig`, `LIVE_NGINX_CONF`, `STAGED_NAME`; type `ApplyResult`.
**Cross-service deps:** `nginxRenderer`; `hostActionService` (the `nginx-apply` action: stages
`nginx.conf.staged` in the spool, writes the request, waits up to 45 s for the answer);
root side `deploy/systemd/charon-nginx-apply.{path,service}` → the root-owned copy of
`deploy/scripts/charon-nginx-apply.sh` in `/usr/local/libexec/charon/`.
**Used by:** `src/services/webServerService.ts` (Save & Apply, cert rotation).
**Invariants:** apply validates with `nginx -t` and rolls back on failure. Best-effort in
dev/Docker (no root unit): returns "skipped" instead of throwing. No sudo — the units run with
NoNewPrivileges, under which sudo refuses.
**When changing this:** the staged file name (`STAGED_NAME`) and the wrapper's
`$SPOOL/nginx.conf.staged` must agree; a change to the wrapper reaches hosts only when the
installer re-runs (it copies it root-owned) — the in-app updater cannot change root's copy.

---

## services/hostActionService.ts

**What it owns:** privileged host actions as request files (rule 18): `restart`
(charon.target) and `nginx-apply`. Reads the spool path from the installed
`/etc/systemd/system/charon-<action>.path` (its `PathChanged=`), writes `<action>.request`
(write-then-rename, content = a request id only), polls `/var/lib/charon-host-actions/<action>.result`.
**Public API:** `isHostActionAvailable`, `requestHostAction`, `awaitHostActionResult`,
`requestFilePath`, `spoolDir`, `parseWatchedPath`, `parseResult`, `unitDir`, `resultDir`,
`pathUnitName`; types `HostAction`, `HostActionResult`.
**Cross-service deps:** none (filesystem only); env `CHARON_SYSTEMD_UNIT_DIR`,
`CHARON_HOST_ACTION_RESULT_DIR` (test overrides).
**Used by:** `src/services/nginxApplyService.ts`, `src/services/updateService.ts →
restartService()`, `src/api/routes/settings/maintenance.ts` (`/restart`).
**Invariants:** a request carries no command, path or argument; root reads the spool only as
the app user and answers outside it; root never executes an app-writable file. No unit =
unavailable (Docker, dev, a pre-rule-18 install) — callers say so, never hang.
**When changing this:** a new action = a `.path` + one-shot `.service` pair in
`deploy/systemd/`, the installer's copy/enable lines, and a deploy-artifact test
(`tests/unit/hostActionService.test.ts`); keep its job fixed and its input read as `charon`.

---

## services/backupService.ts

**What it owns:** database backup / restore (streamed pg_dump → gzip → optional AES-256-GCM
with a scrypt key, `BACKUP_MAGIC` header; reverse for restore), version-stamped filenames, the
`backup_history` Setting (newest last, capped at 50).
**Public API:** `listBackups`, `getBackupRecord`, `deleteBackup`, `backupFilePath`,
`createBackup`, `restoreBackup`, `resolvePgTool`, `getBackupToolingStatus`, `backupFilename`,
`encryptedBackupFormat`, `BACKUP_MAGIC`, `ENCRYPTED_HEADER_LEN`; types `BackupKind`,
`BackupRecord`, `CreateBackupInput`, `RestoreBackupInput`.
**Cross-service deps:** `src/utils/pgClientTools.ts` (client binary by server MAJOR),
`src/utils/pgEnv.ts` (credentials as PG* env, never argv), `src/utils/privateFiles.ts`
(owner-only modes), `src/utils/deploymentContext.ts`; `src/utils/paths.ts → BACKUP_DIR`;
`src/utils/version.ts`; `eventService`.
**Used by:** `src/api/routes/settings/maintenance.ts` (`/database/*`),
`src/jobs/scheduledBackup.ts`, `src/services/updateService.ts` (pre-update backup).
**Invariants:** Maintenance-tab backend (see shared note below). The connection password never
reaches a command line; backup files are readable by the Charon account only. A backup covers
the database only — agent installers, the logo, TLS key and `.env` are not in it.
**When changing this:** the encrypted-backup header format is read by restore — change both;
`tests/unit/maint_pgClientTools.test.ts`, `maint_pgEnv.test.ts`, `maintenanceSettings.test.ts`.

---

## services/updateService.ts

**What it owns:** the in-app updater (Application Updates card, polaris state machine): git
installs pull + `npm ci` + build + migrate + restart; Docker installs are "image mode" (check
only — compares this image's `CHARON_BUILD_COMMIT_COUNT` with the published image's); progress
in `.update-status.json`; Settings `update.train` / `update.skip_backup`.
**Public API:** `getUpdateStatus`, `getUpdateActivity`, `initUpdateStatus`,
`clearUpdateStatus`, `checkForUpdates`, `checkImageForUpdates`, `applyUpdate`,
`restartService`, `getRecentCommits`, `getUpdateRepoInfo`, `get/setUpdateTrain`,
`get/setSkipBackup`, `isUpdateMechanismAvailable`, `isImageUpdateMode`, `detectHaPair`,
`isSafeGitRef`, `isSafeRepoUrl`, `DEFAULT_UPDATE_IMAGE`, `UPDATE_BUILD_STEPS`, `runUpdateStep`,
`RESTART_HINT`, `RESTART_WATCHDOG_MS`; types `UpdateStatus`, `UpdateTrain`, `RestartRequest`.
**Cross-service deps:** `backupService`; `src/utils/imageRegistry.ts`,
`src/utils/deploymentContext.ts`; `eventService`; env `CHARON_UPDATE_REPO`,
`CHARON_UPDATE_IMAGE`.
**Used by:** `src/api/routes/settings/maintenance.ts` (`/updates/*`, `/restart`).
**Invariants:** updater self-updates ONLY from a git checkout outside Docker; restart targets the
whole `charon.target`. Every git/npm call is `execFile` with an argv array; a dirty checkout is
refused, never reset; a failed pre-update backup is fatal unless the operator opted out.
The install step is `npm ci --include=dev`: the service inherits `NODE_ENV=production` from
`.env`, which makes a plain `npm ci` drop typescript / prisma / `@types/*` and the build can
never pass. A failing step reports the tail of stdout + stderr (tsc reports on stdout). There
is no rollback: a failed step stops before the restart, and a failed `tsc` may already have
emitted into `dist/` (no `noEmitOnError`), which the next restart would run.
`restartService()` asks through the `restart` host action (rule 18), falling back to
`systemd-run` only where no root unit is installed, and returns `{ requested, via, error }`; the
updater fails step 7 on a refusal, and after `RESTART_WATCHDOG_MS` (45 s, inside the UI's 60 s
restart poll) if the process is still alive — never an endless "Waiting for server to restart".
Known gap: the nightly check compares HEAD with `origin/main` (`resolveNightlyRef()`), but the
apply runs `git pull --ff-only` on whatever branch is checked out — a host on another branch,
or holding a commit not on `origin`, is shown "N behind" and then fails at the pull.
**When changing this:** HA note: the updater requires a "this node is safe" confirm — follow
the standby-first order in `deploy/HA.md`.

---

## services/capacityService.ts

**What it owns:** the Database card's capacity snapshot — host stats, every distinct volume
Charon (and a co-located Postgres) writes to, database size + connection pool, Charon's
workload (endpoints, tags, policies, directory mirror, audit log), and graded `reasons`
(disk_*, pg_tuning_needed, max_connections_undersized, metrics/health_token_unset,
data_key_unset) with a worst-of severity.
**Public API:** `getCapacitySnapshot`, `computeReasons`, `worstSeverity`,
`projectSteadyStateBytes`, `prismaPoolSize`, `pgbossPoolSize`, `volumeLabel`; types `Severity`,
`CapacityReason`, `VolumeStat`, `CapacitySnapshot`, `SnapshotOptions`.
**Cross-service deps:** `dbSizeService`, `sampleRetentionService` (audit-log window for the
projection), `src/utils/deploymentContext.ts`, `src/utils/paths.ts`. The tuning check moved to
`pgTuningService` (its flag is passed in).
**Used by:** `src/api/routes/settings/maintenance.ts` (`/database`, `/capacity-advisor`).
**Invariants:** Maintenance-tab backend (see shared note below).
**When changing this:** a new reason → `computeReasons()` + the Maintenance tab's reason
renderer (`public/js/server-settings-maintenance.js`). TODO: populate when the sidebar critical
alert consumes it.

---

**Shared Maintenance-tab note (verbatim, "backupService / updateService / capacityService /
agentDistService"):** Owns: Maintenance-tab backend. Invariants: updater self-updates ONLY from a
git checkout outside Docker; agent installers are served strictly from the manifest allowlist
(no path traversal); restart targets the whole `charon.target`. HA note: the updater requires a
"this node is safe" confirm — follow the standby-first order in `deploy/HA.md`.
