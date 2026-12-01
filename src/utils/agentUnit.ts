/**
 * src/utils/agentUnit.ts — the Linux Charon Agent systemd unit, as pure text.
 *
 * Ported from polaris's utils/agentUnit.ts and kept separate from
 * agentInstallScripts for the same reason: the unit is the security boundary
 * of the agent on a Linux host, so it is unit-tested on its own.
 *
 * THE ONE DELIBERATE DIFFERENCE FROM POLARIS: polaris runs its agent as an
 * unprivileged `DynamicUser`. Charon's agent reads the host firewall today
 * (nftables over netlink — `charon-agent firewall show`, the posture firewall
 * signal) and, when an endpoint is switched to enforce, programs its own `inet charon`
 * table. Netlink access to nftables needs CAP_NET_ADMIN in the initial user
 * namespace, so the unit runs as root — but with the capability BOUNDING set
 * cut down to what the agent uses, so "root" here cannot load modules, change
 * ownership, bypass write permissions, trace processes or mount anything.
 * Polaris's privilege tiers (ptrace) have no Charon counterpart: one unit.
 *
 * NOTE: the unit text is written only at install / reinstall time — changing
 * this file does nothing for already-installed agents until they are
 * reinstalled (an upgrade swaps the binary only).
 */

export const AGENT_UNIT_NAME = "charon-agent";
export const AGENT_BINARY_PATH = "/usr/local/bin/charon-agent";
/** systemd StateDirectory= — where agent.conf and the state cache live. */
export const AGENT_STATE_DIR = "/var/lib/charon-agent";
/** systemd RuntimeDirectory= — where the agent's CLI sockets live. */
export const AGENT_RUNTIME_DIR = "/run/charon-agent";
export const AGENT_CONF_PATH = `${AGENT_STATE_DIR}/agent.conf`;

/**
 * Capabilities left in the bounding set. Everything else is dropped for the
 * life of the process and anything it spawns (NoNewPrivileges).
 *
 *   CAP_NET_ADMIN        nftables over netlink: listing tables / chains /
 *                        rules now, writing the Charon-owned table later.
 *
 * Deliberately absent: CAP_DAC_OVERRIDE, CAP_DAC_READ_SEARCH, CAP_CHOWN,
 * CAP_FOWNER. The agent only ever WRITES files root owns in directories root
 * owns (its StateDirectory and RuntimeDirectory, both created by systemd as
 * root:root), and an owner needs no capability to create, chmod, rename or
 * unlink its own files. Everything it READS is root-owned or world-readable
 * (/sys block devices and DMI, utmp, /etc/ufw/ufw.conf). Without the DAC
 * capabilities a bug in the agent can neither read nor overwrite another
 * account's private files.
 */
export const AGENT_CAPABILITIES: readonly string[] = ["CAP_NET_ADMIN"];

/**
 * The [Service] block.
 *
 *   Restart=always         the agent exits 0 ON PURPOSE after it saves a
 *                          rotated certificate-pin set, and relies on the
 *                          service manager to start it again with the new
 *                          pins (cert rotation without re-enrollment).
 *                          Restart=on-failure would leave it stopped there.
 *   StateDirectory         /var/lib/charon-agent, 0700 root: agent.conf holds
 *                          the bearer. ProtectSystem=strict makes /etc and
 *                          /usr read-only, so the config lives here, where
 *                          the agent can rewrite it after it enrolls.
 *   RuntimeDirectory       /run/charon-agent, 0755: the directory is
 *                          world-searchable on purpose — the CLI's access
 *                          rule is each SOCKET's mode (agent.sock 0666,
 *                          admin.sock 0600), set by the agent itself.
 *   no RestrictAddressFamilies
 *                          the agent needs AF_INET / AF_INET6 (the server),
 *                          AF_UNIX (the CLI sockets) and AF_NETLINK
 *                          (nftables); an allowlist that forgot one would
 *                          fail in a way that looks like a firewall problem.
 */
export function linuxServiceBlock(): string {
  const caps = AGENT_CAPABILITIES.join(" ");
  return `[Service]
ExecStart=${AGENT_BINARY_PATH} -conf ${AGENT_CONF_PATH}
Restart=always
RestartSec=5
# Root, because reading and (later) programming nftables needs CAP_NET_ADMIN —
# but only these capabilities; everything else is dropped.
User=root
CapabilityBoundingSet=${caps}
NoNewPrivileges=yes
StateDirectory=${AGENT_UNIT_NAME}
StateDirectoryMode=0700
RuntimeDirectory=${AGENT_UNIT_NAME}
RuntimeDirectoryMode=0755
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes`;
}

/** The whole unit file. */
export function linuxUnitFile(): string {
  return `[Unit]
Description=Charon Agent
After=network-online.target
Wants=network-online.target

${linuxServiceBlock()}

[Install]
WantedBy=multi-user.target
`;
}
