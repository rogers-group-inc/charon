<a id="rule-14"></a>
## Rule 14 — An endpoint's state is server-authoritative and bearer-scoped

### What happened

Until 2026-12-01 the server never told an agent anything about itself: tags existed only as
`EndpointTag` rows and Fortinet address-group members, and `Policy` was stored intent nothing
read. Micro-segmentation needs each endpoint to know its tags and the policies they pull in —
first to show an administrator (`charon-agent tags` / `policies`), later to compile host
firewall rules. `GET /agents/state` and the `refresh-state` WebSocket frame were added
(branch `worktree-go-agent-phase1`).

### Why it matters

This payload will become firewall rules on the host. Three things could go wrong with it: an
endpoint learning another endpoint's segmentation, an endpoint influencing its own, and a
policy taking effect the moment it is written.

### The decision

- **Scoped by the bearer.** Every agent route acts on `req.agent.endpointId`; no route takes
  an endpoint id from the request.
- **One direction.** The state is computed from `EndpointTag` (written only by
  `tagReconciler`) and `Policy`. Posture and the OS-session report reach it only through the
  reconciler and the binding rules (rule 15), never directly.
- **Names only.** Tag and policy names, service protocol / ports, this endpoint's role. No
  ids, no `charon-` prefix (that spelling exists only at the Fortinet boundary — rule 1), and
  no peer addresses in this phase.
- **Only a NAMED tag involves an endpoint** (`policyService → policyRole()`). A policy
  `any → db` concerns the db hosts; it does not fan out to the whole fleet as a source.
- **The revision is a content hash**, not a counter, so every process agrees on it with no
  shared state and an unchanged state costs a 304. It is served `no-store`.
- **The socket carries a nudge, never the data.** `refresh-state` has an empty payload; the
  agent fetches over the pinned HTTP client. A missed nudge is caught by the agent's periodic
  poll.
- **Delivery is not enforcement.** `Endpoint.hostEnforcementMode` defaults to `monitor`, and
  this phase ships no code path that writes a host firewall. Enforcement will need the
  `enforcement` fullwrite permission, as rule 2 requires for Fortinet.

### Tests

- `tests/unit/agentState.test.ts` — the revision is stable and changes with every visible
  field; a disabled tag neither shows nor pulls policies; the payload has no ids; the
  fan-out is one query and chunks 2000 ids under the NOTIFY limit.
- `tests/unit/agentsRoutes.test.ts` — every route demands the bearer and ignores an
  `endpointId` in the request; `/state` answers 304 for the cached revision and is `no-store`.
- `tests/unit/segmentationPolicy.test.ts` — `policyRole()`; a policy needs a tag on at least
  one side; writes notify the tags a policy left as well as the ones it joined.
