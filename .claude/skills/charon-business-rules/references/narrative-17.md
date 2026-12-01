<a id="rule-17"></a>
## Rule 17 — Host enforcement only restricts, in its own table, and watches by default

### What happened

Host firewall enforcement was built (2026-12-01, branch `worktree-dev`): the agent turns the
segmentation policies that target its host into firewall rules. Until then policies were
delivered and shown but nothing was written (rule 14). Linux / nftables is implemented;
Windows and macOS report `unsupported` and write nothing — Windows needs a Charon-owned
Windows Filtering Platform layer that could not be tested here.

### Why it matters

This is the first Charon code that changes what a host will and will not answer. A wrong
rule cuts a server off from its users, or from the administrator who would fix it; a rule
written into somebody else's firewall configuration breaks tooling Charon knows nothing about
(firewalld, Group Policy, Intune). It is the host-side twin of rules 1 and 2, with a harder
failure mode: a FortiGate mistake is fixed from the console, a host that drops SSH may need a
person at the machine.

### The decision

- **Monitor by default; enforce is an explicit act.** One endpoint at a time, behind
  `enforcement` fullwrite — the bar rule 2 sets for a Fortinet integration — and audited as a
  warning. Nothing else can turn it on. Going back to `monitor` removes the agent's table.
- **Own namespace only.** One table, `inet charon`. The agent reads everything else for the
  inventory and never writes it. This is why it coexists with firewalld, ufw and hand-written
  nftables on every distribution family.
- **Restrict, never open.** The chain hooks input at priority -10 with policy accept. An
  accept verdict there only hands the packet to the host's other chains, so the worst a wrong
  ALLOW can do is nothing. Rejected: managing the host's native frontend (per-distribution
  code, and Charon's rules mixed with the administrator's) and taking the firewall over
  (strongest segmentation, highest lockout risk).
- **Governed services are allow-listed; everything else is left alone.** A tcp/udp port (or
  ICMP) named by at least one ALLOW policy gets a final drop after the policy rules: that
  service is reachable only by what the policies allow. A port no allow policy names is not
  touched. An allow with no services does not create a default-drop — it would default-deny
  the whole host. Inbound only: rules are enforced at the destination; nothing is filtered
  outbound in this phase.
- **Lockout guards, in the order they act:** loopback, established traffic and the
  always-allow networks are accepted before any policy; the apply is one atomic netlink batch,
  so the host is never half-configured; the agent must reach the server within 30 s of an
  apply or it rolls back and does not retry that revision; and `charon-agent firewall disable`
  on the host removes the table and holds enforcement off across restarts, with the server
  unreachable. The always-allow list refuses a network that covers every address — that
  would switch enforcement off fleet-wide while every endpoint still said "enforce".
- **A stopped agent leaves its table in place** — a restart must not open the host — so the
  uninstall script removes it (`charon-agent firewall clear`).
- **Peer sets are as trustworthy as the tags they come from.** A source tag becomes a set of
  its members' reported addresses (rule 16). Only literal addresses leave the server
  (`resolvePeerAddresses()`), and the agent validates each again before it reaches the kernel.
- **Bursts fan out once.** A fleet-wide reconcile changes thousands of memberships; the
  changed tags are collected and the dependent destination hosts are nudged once
  (`schedulePeerRefresh()`, 2 s debounce).
- **A report is the agent's word.** Stored, audited on a status change (rolled back, error,
  held, applied per revision), never fed back into policy or mode.

### Tests

- `tests/unit/hostEnforcement.test.ts` — the switch and its gate, always-allow validation,
  peer sets, the debounced fan-out, reports.
- `tests/unit/agentState.test.ts` — a host that enforces nothing learns no address; a peer
  change moves the revision.
- `agent/internal/firewall` — the planner's semantics, and the applier against a real kernel
  in a container, including a packet-level test (allowed peer connects, another host does
  not, an ungoverned port is untouched, removal restores the host).
