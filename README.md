# Charon

**Charon** is a Zero Trust Network Access (ZTNA) platform. It brokers identity- and
posture-based network access for endpoint computers and enforces decisions through a
Fortinet estate (FortiManager + FortiGate) using dynamic, tag-driven firewall policies.

> ⚠️ **Status: early scaffolding.** This repository currently contains project automation
> (CI, CodeQL, Dependabot) and security/contribution docs. Application code is being built out.

## How it works

1. An **endpoint agent** enrolls with the server using a one-time invitation code and opens a
   persistent, mutually-authenticated telemetry connection. Agents can be installed by hand or
   push-deployed from the console over SSH / WinRM (optionally onboarding hosts through an
   Intune Remediation or Azure Arc Run Command).
2. A user is bound to the device with `charon-agent login` — a terminal prompt for local
   accounts, a browser confirmation for SAML / OIDC; the mode is dictated by the server. The
   agent has no GUI: it is a background service plus a command line (`charon-agent status`,
   `tags`, `policies`, `firewall show`).
3. The server resolves the user + device to **ZTNA tags** derived from directory group/OU
   membership (Active Directory / Entra ID / Intune), app-defined custom groups, device
   posture, and the device itself (hostname, operating system, server or workstation, which
   system manages it, its Azure Arc tags and resource group) — so servers nobody signs in to can be tagged too.
4. The server **syncs those tags to FortiManager / FortiGate** as dynamic address-group
   members and maintains dynamic firewall policies that reference them — kept continuously
   up to date as users log in and out and as posture changes.
5. The same tags drive **micro-segmentation**: policies of the form *source tag → destination
   tag over named services* are delivered to each agent. On Linux the agent can enforce them
   in its own nftables table (`inet charon`) — it never edits the host's other rules, so it
   can only restrict. Every endpoint starts in **monitor** (report what would be applied,
   write nothing); an operator turns enforcement on per endpoint. On Windows the agent reads
   the firewall but does not enforce yet.

## Architecture (high level)

- **Server:** Node.js + TypeScript, Express, Prisma, PostgreSQL. Multi-process by function
  (web UI/API, endpoint communications, Fortinet enforcement, background workers), coordinated
  through PostgreSQL + a job queue, fronted by nginx for TLS termination.
- **Operator console:** role-based access with a per-function permission matrix; operators sign
  in with local accounts (TOTP / passkeys), LDAP, SAML, OIDC or Entra App Proxy, all optional
  and configured under Users → Authentication.
- **Endpoint agent:** a single static Go binary (service + CLI) for Linux, Windows and macOS.
  The server builds it itself and installs it over SSH / WinRM.
- **High availability:** primary/standby across datacenters via PostgreSQL streaming replication
  with application leader election; designed to sit behind an external GSLB.

## Security

Security lives in the cryptography and protocol design, not in keeping the source private.
The platform targets post-quantum-hybrid transport (ML-KEM), modern signatures, and
quantum-resistant symmetric/at-rest cryptography, with certificate pinning between agents and
server. See [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

> The cryptographic and protocol design, and any enforcement against production firewalls,
> require expert human review before production use.

## License

License to be determined. Until a `LICENSE` file is added, all rights are reserved.
