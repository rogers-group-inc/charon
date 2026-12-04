# Charon — High Availability

Two data centers, active/standby. PostgreSQL streaming replication carries
state; the app layer elects ONE leader via a Postgres **advisory lock** so only
one node runs schedulers + Fortinet enforcement scheduling (no split-brain). A
GSLB steers clients to the active DC using each node's `/health`.

## Topology

```
        GSLB (health-checks /health on both nodes)
        │
   ┌────┴─────┐                         ┌──────────┐
   │  DC-A    │   PostgreSQL streaming  │  DC-B    │
   │ primary  │ ───── replication ────▶ │ standby  │
   │ (leader) │      (TLS 1.3, 5432)    │(follower)│
   └──────────┘                         └──────────┘
```

- **Postgres replication:** TCP 5432 between DCs, `hostssl` only (TLS 1.3;
  PQC-hybrid where the OpenSSL build supports `X25519MLKEM768`). A physical
  replication slot (`charon_standby`) prevents WAL removal while the standby is
  briefly down.
- **App health / GSLB:** HTTPS to each node; `/health` returns
  `{ status, role, isLeader }`. The GSLB sends traffic to the DC whose node
  reports `isLeader: true` (or simply to DC-A while it's healthy).
- **Leader election:** every `web` process calls `pg_try_advisory_lock` on the
  shared key (`CHARON_LEADER_LOCK_KEY`). The holder runs schedulers + enqueues
  enforcement; the connection-scoped lock auto-releases if that node dies or the
  DB fails over. The standby's `web` keeps retrying and acquires the lock once
  it's free — at which point it resumes schedulers and Fortinet sync.

## Building the pair from the UI (Server Settings → High Availability)

The tab drives `setup-ha.sh` without anyone copying secrets by hand:

1. Enter both nodes (name + cluster address; the standby's must be an IP) and
   **Enable**. Charon generates the replication password and stores it
   encrypted in `ha.config` — nothing on either host changes yet.
2. **Generate** the primary script, run it as root on the primary. It pins the
   server leaf SHA-256 (the agent pin), registers with a single-use token
   (SHA-384-hashed server-side, 24 h TTL) and waits.
3. **Approve** the request in the tab after checking the source address + SSH
   host keys. The script downloads its bundle once (same source address only)
   and runs `setup-ha.sh --role primary --repl-pass-file …`.
4. Repeat for the standby. Its bundle also carries the primary's `.env`
   (same `CHARON_DATA_KEY`) and nginx leaf + key (agents pin that leaf), and its
   script runs `setup-ha.sh --role standby --repl-pass-file …`, then installs
   both and starts `charon.target` as a follower.

Every mutation needs `serverSettingsSystem` **fullwrite** and logs an Event.
The node-facing endpoints (`POST /api/v1/ha/enroll`, `GET /api/v1/ha/enroll/:req`)
are unauthenticated by design and rate limited. **Disable** only changes
configuration; the generated **teardown script** (run on the node that keeps the
database) removes the replication setup. Container installs are not covered.

## Normal operation

- DC-A Postgres is primary; DC-B streams. DC-A `web` holds the advisory lock →
  it is the leader and runs all schedulers + the enforcer's scheduling.
- DC-B `web` is up and serving read-mostly traffic but is NOT leader, so it does
  not double-run reconcilers or enforcement.
- Both nodes' Charon processes connect to the primary, so its `max_connections` must
  cover both: `install-rhel.sh` raises it to 300 (`--pg-max-connections`), enough for
  two nodes at the default pools. The standby inherits the value through
  `pg_basebackup` — a hot standby needs at least the primary's — so raise it on the
  primary, then re-seed or set the same value on the standby.

## Failover (promote DC-B)

1. **Promote Postgres in DC-B:** `pg_ctl promote -D <PGDATA>` (or let Patroni/
   repmgr do it). DC-B is now a read/write primary.
2. **Leadership transfers automatically:** when the old primary's DB connection
   drops, DC-A's advisory lock frees. DC-B's `web` wins the lock on its next
   retry (≤ `CHARON_LEADER_RETRY_MS`, default 10s), becomes leader, and resumes
   schedulers + Fortinet sync.
3. **GSLB steers to DC-B:** DC-B's `/health` now reports `isLeader: true`; the
   GSLB sends clients there.
4. Confirm: `curl -sk https://dc-b/health` → `isLeader:true`; check Events for
   "Acquired leadership"; verify tag/policy sync resumed.

## Failback / re-seed the old primary as a new standby

1. Bring the old DC-A Postgres back as a **standby** of DC-B:
   `sudo ./setup-ha.sh --role standby --primary-ip <DC-B-ip>` on DC-A.
2. Verify streaming (`pg_stat_replication` on DC-B).
3. When ready to return to DC-A as primary, schedule a maintenance window and
   repeat the promote/failover steps in the opposite direction.

## HA-aware updates (avoid split-brain during an upgrade)

The in-app updater gates "apply" behind an explicit "this node is safe to
update" confirmation. Safe order for a primary/standby pair:

1. **Update the STANDBY node first** (it's not leader). Verify it comes back
   healthy (`/health`, logs, version in the sidebar).
2. **Fail over** via GSLB so the just-updated node becomes active (promote its
   DB if you're also moving the primary).
3. **Update the now-standby (old primary).**

This guarantees the two nodes never run mismatched schema as the active leader.
The updater runs `prisma migrate deploy`; apply migrations on the node you
promote first, and keep migrations backward-compatible across one release so a
brief mixed-version window is safe.

## Automated failover (optional)

The `setup-ha.sh` script configures plain streaming replication that **Patroni**
or **repmgr** can manage for automatic promotion + fencing. Adopt one of those
for hands-off failover; Charon's app-layer leader election composes with either
(it only cares which DB is currently primary).
