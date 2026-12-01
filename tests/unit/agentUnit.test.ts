/**
 * tests/unit/agentUnit.test.ts — the Linux agent's systemd unit.
 *
 * The unit is the agent's privilege boundary on a Linux host, and three of its
 * lines are load-bearing for behaviour elsewhere: Restart=always (the agent
 * exits on purpose after a pin rotation), the runtime directory (the CLI
 * sockets) and the capability set (nftables needs CAP_NET_ADMIN).
 */

import { describe, it, expect } from "vitest";
import {
  linuxServiceBlock, linuxUnitFile, AGENT_CAPABILITIES, AGENT_BINARY_PATH, AGENT_CONF_PATH,
  AGENT_STATE_DIR, AGENT_RUNTIME_DIR, AGENT_UNIT_NAME,
} from "../../src/utils/agentUnit.js";

const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

describe("linuxServiceBlock", () => {
  const block = lines(linuxServiceBlock());

  it("runs the binary against the config in the state directory", () => {
    expect(block).toContain(`ExecStart=${AGENT_BINARY_PATH} -conf ${AGENT_CONF_PATH}`);
    expect(AGENT_CONF_PATH).toBe(`${AGENT_STATE_DIR}/agent.conf`);
    expect(AGENT_STATE_DIR).toBe(`/var/lib/${AGENT_UNIT_NAME}`);
    expect(AGENT_RUNTIME_DIR).toBe(`/run/${AGENT_UNIT_NAME}`);
  });

  it("is root with ONLY the bounded capabilities — never an unbounded root", () => {
    expect(block).toContain("User=root");
    expect(block).toContain("CapabilityBoundingSet=CAP_NET_ADMIN");
    expect(block).toContain("NoNewPrivileges=yes");
    expect([...AGENT_CAPABILITIES]).toEqual(["CAP_NET_ADMIN"]);
    for (const dangerous of ["CAP_SYS_ADMIN", "CAP_DAC_OVERRIDE", "CAP_SYS_PTRACE", "CAP_SYS_MODULE", "CAP_SETUID", "CAP_CHOWN", "CAP_FOWNER"]) {
      expect(linuxServiceBlock()).not.toMatch(new RegExp(`^[A-Za-z]+=.*${dangerous}`, "m"));
    }
    // polaris's DynamicUser cannot hold CAP_NET_ADMIN over the host's nftables.
    expect(block.some((l) => l.startsWith("DynamicUser"))).toBe(false);
    expect(block.some((l) => l.startsWith("AmbientCapabilities"))).toBe(false);
  });

  it("restarts ALWAYS: the agent exits 0 after saving a rotated pin set", () => {
    expect(block).toContain("Restart=always");
    expect(block).toContain("RestartSec=5");
    expect(block.some((l) => l === "Restart=on-failure")).toBe(false);
  });

  it("keeps its config private and its CLI socket directory reachable", () => {
    expect(block).toContain(`StateDirectory=${AGENT_UNIT_NAME}`);
    expect(block).toContain("StateDirectoryMode=0700");
    expect(block).toContain(`RuntimeDirectory=${AGENT_UNIT_NAME}`);
    expect(block).toContain("RuntimeDirectoryMode=0755");
  });

  it("is sandboxed, without an address-family allowlist that could drop netlink or unix sockets", () => {
    expect(block).toContain("ProtectSystem=strict");
    expect(block).toContain("ProtectHome=yes");
    expect(block).toContain("PrivateTmp=yes");
    expect(block.some((l) => l.startsWith("RestrictAddressFamilies"))).toBe(false);
    expect(block.some((l) => l.startsWith("PrivateNetwork"))).toBe(false);
  });
});

describe("linuxUnitFile", () => {
  it("is a complete unit: [Unit], [Service], [Install], newline-terminated", () => {
    const unit = linuxUnitFile();
    expect(unit.indexOf("[Unit]")).toBe(0);
    expect(unit.indexOf("[Service]")).toBeGreaterThan(unit.indexOf("[Unit]"));
    expect(unit.indexOf("[Install]")).toBeGreaterThan(unit.indexOf("[Service]"));
    expect(unit).toContain("After=network-online.target");
    expect(unit).toContain("WantedBy=multi-user.target");
    expect(unit.endsWith("\n")).toBe(true);
    // Embedded in a quoted heredoc by the installer: a line that is exactly
    // the terminator would end it early.
    expect(unit.split("\n")).not.toContain("UNIT");
  });
});
