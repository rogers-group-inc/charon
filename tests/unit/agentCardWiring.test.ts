/**
 * The Charon Agent card (Integrations → Agents) — polaris's card, ported.
 *
 * public/ has no build step and no typecheck, so this pins what a browser
 * would otherwise be the first to notice: the page loads the modules in the
 * order they need, every port-layer call the card makes exists in the bridge,
 * the card renders ONE copy of each pane in polaris's order, and each control
 * is gated by the key its route checks.
 *
 * agent-build.js is run for real in a vm against a minimal stand-in DOM (ids,
 * innerHTML, listeners) with a stubbed API — enough to render the card and
 * click its buttons.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const PUBLIC = fileURLToPath(new URL("../../public", import.meta.url));
const read = (p: string) => readFileSync(join(PUBLIC, p), "utf-8");

const BUILD_JS = read("js/agent-build.js");
const CARDS_JS = read("js/agent-cards.js");
const BRIDGE_JS = read("js/agent-tab-bridge.js");

const PIN_A = "a".repeat(64);
const PIN_B = "b".repeat(64);
const ORDER = ["none", "read", "write", "fullwrite"];

interface StubEl { id: string; tag: string; html: string; innerHTML: string; value: string; checked: boolean; disabled: boolean; listeners: Record<string, (e?: any) => any>; [k: string]: any }

/** Run agent-build.js with the given grants; returns the stand-in DOM and the API call log. */
async function mount(grants: Record<string, string>, over: Record<string, any> = {}) {
  const els = new Map<string, StubEl>();
  const calls: Array<{ name: string; args: any[] }> = [];
  const toasts: string[] = [];

  function makeEl(id: string, tag: string): StubEl {
    const el: any = {
      id, tag, html: "", value: (/\bvalue="([^"]*)"/.exec(tag)?.[1]) ?? "",
      checked: /\schecked\b/.test(tag), disabled: /\sdisabled\b/.test(tag), listeners: {},
      addEventListener(type: string, fn: any) { el.listeners[type] = fn; },
      querySelectorAll(sel: string) {
        const m = /\[(data-[a-z-]+)\]/.exec(sel);
        if (!m) return [];
        return [...el.html.matchAll(new RegExp(`<button[^<>]*\\b${m[1]}="([^"]*)"[^<>]*>`, "g"))].map((x: RegExpMatchArray) => {
          const b: any = { listeners: {}, disabled: false, getAttribute: () => x[1], addEventListener(t: string, f: any) { b.listeners[t] = f; } };
          (el.buttons ??= []).push(b);
          return b;
        });
      },
      getAttribute: () => null,
      click() { /* file picker — not exercised */ },
      classList: { add() {}, remove() {}, contains: () => false },
    };
    Object.defineProperty(el, "innerHTML", {
      get: () => el.html,
      set(v: string) {
        el.html = v;
        // Register every element the new markup gives an id to.
        for (const m of v.matchAll(/<[a-z0-9]+\b[^<>]*\bid="([^"]+)"[^<>]*>/g)) els.set(m[1], makeEl(m[1], m[0]));
      },
    });
    return el;
  }
  els.set("agent-build-body", makeEl("agent-build-body", "<div>"));

  const payloads: Record<string, any> = {
    agentBuildInventory: {
      sourcePresent: true, sourceVersion: "0.3.1", goAvailable: true, goVersion: "go version go1.26.3 linux/amd64", goTooOld: false, goMinimum: "1.26",
      canBuild: true, stale: false, manifest: { version: "0.3.1", files: [] },
      files: [
        { platform: "linux", arch: "amd64", filename: "charon-agent-linux-amd64", present: true, sizeBytes: 5 * 1024 * 1024, mtime: "2026-11-30T12:00:00.000Z" },
        { platform: "windows", arch: "amd64", filename: "charon-agent-windows-amd64.exe", present: false },
      ],
      oldVersions: [{ version: "0.3.0", bytes: 2048 }, { version: "0.2.1", bytes: 1024 }],
      signing: { enabled: false, ok: false, lastFailure: null },
    },
    agentBuildCurrent: { current: null, queue: [] },
    agentServerUrlGet: { override: "https://override.example.test", effective: "https://override.example.test", derived: "https://charon.example.test" },
    agentAutoUpgradeSettingGet: { enabled: false },
    agentAutoBuildGet: { enabled: true },
    agentInstalledSummary: { currentVersion: "0.3.1", byStatus: { active: 4 }, outdated: 2, totalActive: 5, upgrading: 0, upgradeFailed: 1, outOfDate: 2, byVersion: { "0.3.1": 3, "0.3.0": 2 } },
    agentCertPinsSummary: { totalActiveAgents: 5, pins: [{ pin: PIN_A, canonical: 5, staged: 0 }, { pin: PIN_B, canonical: 0, staged: 5 }], accepted: [] },
    agentCertPinBulkAdd: { pin: PIN_B, added: 5, alreadyPresent: 0, totalActive: 5 },
    getHttps: { fingerprint: PIN_A },
    agentSigningGet: {
      config: { enabled: false, keystorePath: "", keystorePassword: "", keystorePasswordSet: false, alias: "", tsaUrl: "http://timestamp.example.test" },
      availability: { enabled: false, configured: false, javaOk: true, jarFound: true, jarPath: "/opt/charon/tools/jsign.jar", keystoreOk: false, ok: false },
      lastFailure: null, certInfo: null, keystoreManaged: false, managedKeystorePath: "/opt/charon/data/signing/codesign.pfx",
    },
    agentUpgradeAll: { started: 2, current: 3, targetVersion: "0.3.1" },
    ...over,
  };
  const serverSettings = new Proxy({}, {
    get: (_t, name: string) => (...args: any[]) => {
      calls.push({ name, args });
      return name in payloads ? Promise.resolve(JSON.parse(JSON.stringify(payloads[name]))) : Promise.reject(new Error(`no stub for ${name}`));
    },
  });

  const ctx: any = {
    document: { getElementById: (id: string) => els.get(id) ?? null, body: { appendChild() {} } },
    api: { serverSettings, agentDeployments: {} },
    permAtLeast: (key: string, level: string) => ORDER.indexOf(grants[key] ?? "none") >= ORDER.indexOf(level),
    escapeHtml: (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    showToast: (m: string) => { toasts.push(m); },
    showConfirm: async () => true,
    formatBytes: (n: number) => `${n} B`,
    timeAgo: () => "just now",
    formatDateTime: (iso: string) => iso,
    setTimeout: () => 0, // no polling in the test
    clearTimeout: () => {},
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(BUILD_JS, ctx, { filename: "agent-build.js" });
  ctx.CharonAgentBuild.init();
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
  await flush();
  const html = (id: string) => els.get(id)?.html ?? "";
  return { els, calls, toasts, html, flush, body: html("agent-build-body"), called: (n: string) => calls.filter((c) => c.name === n) };
}

const ADMIN = { serverSettingsSystem: "fullwrite", endpoints: "fullwrite" };

describe("page wiring", () => {
  it("integrations.html loads the bridge, then the card module, then the mount", () => {
    const order = [...read("integrations.html").matchAll(/<script src="\/js\/([^"]+)"><\/script>/g)].map((m) => m[1]);
    for (const f of ["agent-tab-bridge.js", "agent-build.js", "agent-cards.js"]) expect(order, f).toContain(f);
    expect(order.indexOf("api.js")).toBeLessThan(order.indexOf("agent-tab-bridge.js"));
    expect(order.indexOf("display-time.js")).toBeLessThan(order.indexOf("agent-build.js"));
    expect(order.indexOf("agent-tab-bridge.js")).toBeLessThan(order.indexOf("agent-build.js"));
    expect(order.indexOf("agent-build.js")).toBeLessThan(order.indexOf("agent-cards.js"));
    // The two client layers never share a page.
    expect(order).not.toContain("settings-api.js");
    expect(order).not.toContain("settings-ui.js");
  });

  it("the bridge defines every port-layer call the card makes", () => {
    const used = new Set([...BUILD_JS.matchAll(/api\.serverSettings\.(\w+)\(/g)].map((m) => m[1]));
    expect(used.size).toBeGreaterThan(15);
    for (const name of used) expect(BRIDGE_JS, `api.serverSettings.${name}`).toMatch(new RegExp(`\\b${name}:\\s*function`));
    const deploy = new Set([...BUILD_JS.matchAll(/api\.agentDeployments\.(\w+)\(/g)].map((m) => m[1]));
    expect([...deploy].sort()).toEqual(["remove", "retry", "uninstall", "upgrade"]);
    for (const name of deploy) expect(BRIDGE_JS, `api.agentDeployments.${name}`).toMatch(new RegExp(`\\b${name}:\\s*function`));
    for (const g of ["formatBytes", "revealOverlay", "raiseSlideover", "buildSlideover", "showConfirm", "showToast", "permAtLeast", "escapeHtml"]) {
      expect(BRIDGE_JS, g).toContain(`window.${g} = function`);
    }
  });

  it("the bridge calls the routes the server mounts", () => {
    for (const path of [
      "/server-settings/agents/cert-pins/summary", "/server-settings/agents/cert-pins/bulk-add", "/server-settings/agents/cert-pins/bulk-remove",
      "/server-settings/https", "/server-settings/agents/auto-upgrade-setting", "/server-settings/agents/installed",
      "/server-settings/agents/signing/keystore", "/agent-deployments/",
    ]) expect(BRIDGE_JS, path).toContain(path);
    const routes = readFileSync(join(PUBLIC, "..", "src", "api", "routes", "settings", "agents.ts"), "utf-8");
    for (const r of ['"/agents/auto-upgrade-setting"', '"/agents/signing/keystore"', '"/agents/installed"']) expect(routes, r).toContain(r);
  });

  it("the mount file holds no pane of its own — one copy of each, in agent-build.js", () => {
    for (const dup of ["agent-server-url-input", "btn-agent-upgrade-all", "agent-installers-body", "agentInstalledSummary", "agentServerUrlGet"]) {
      expect(CARDS_JS, dup).not.toContain(dup);
    }
    expect(CARDS_JS).toContain("<h4>Charon Agent</h4>");
    expect(CARDS_JS).toContain('id="agent-build-body"');
    expect(CARDS_JS).toContain("window.CharonAgentBuild.init()");
  });

  it("nothing of polaris's product surface is left in the card", () => {
    const left = BUILD_JS.match(/PolarisAgentBuild|PolarisPanels|api\.assets|assetId|POLARIS_|\/opt\/polaris|showFormModal|privilegeTier/g);
    expect(left).toBeNull();
    expect(BUILD_JS).toContain('"/opt/charon/tools/codesign.pfx"');
    expect(BUILD_JS).toContain("CHARON_JSIGN_JAR");
  });

  it("no button label ends in an ellipsis, except a progress state", () => {
    const labels = [...(BUILD_JS + CARDS_JS).matchAll(/>\s*'?\s*\+?\s*'?([^<>'+]*(?:…|\.\.\.))\s*'?\s*\+?\s*'?<\/button>/g)].map((m) => m[1].trim());
    expect(labels.filter((l) => l !== "Upgrading…")).toEqual([]);
  });
});

describe("the rendered card", () => {
  it("has every pane once, in polaris's order", async () => {
    const c = await mount(ADMIN);
    const order = [
      '>Platform</th>', 'id="btn-agent-build"', "Toolchain: ", 'id="agent-installed-summary"', 'id="btn-agent-installed-list"',
      'id="btn-agent-prune"', 'id="agent-server-url-input"', 'id="agent-auto-upgrade-toggle"', 'id="agent-auto-build"',
      'id="agent-cert-pin-rotation"', 'id="agent-code-signing"',
    ];
    const at = order.map((needle) => c.body.indexOf(needle));
    expect(at.every((i) => i >= 0), JSON.stringify(order.filter((_, i) => at[i] < 0))).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    for (const needle of order) expect(c.body.split(needle).length - 1, needle).toBe(1);
  });

  it("binaries table: platform, size, built, present", async () => {
    const c = await mount(ADMIN);
    for (const th of ["Platform", "Size", "Built", "Present"]) expect(c.body).toContain(`>${th}</th>`);
    expect(c.body).toContain("<code>linux-amd64</code>");
    expect(c.body).toContain("2026-11-30T12:00:00.000Z");
    expect(c.body).toContain("Build agent binaries (v0.3.1)</button>");
    expect(c.body).toContain("Toolchain: go version go1.26.3 linux/amd64");
    expect(c.body).toContain("2 old versions on disk (up to 3072 B)");
    expect(c.body).toContain(">Clean up</button>");
  });

  it("fleet line: on-current · out-of-date · failed, with Upgrade all", async () => {
    const c = await mount(ADMIN);
    const s = c.html("agent-installed-summary");
    expect(s).toContain("<strong>3</strong> on v0.3.1");
    expect(s).toContain("<strong>2</strong> out-of-date");
    expect(s).toContain("<strong>1</strong> failed");
    expect(s).toContain('id="btn-agent-upgrade-failed-ack"');
    expect(s).toContain("Upgrade all");
    await c.els.get("btn-agent-upgrade-all")!.listeners.click();
    await c.flush();
    expect(c.called("agentUpgradeAll")).toHaveLength(1);
    expect(c.toasts.join("|")).toContain("Started 2 upgrade(s) to v0.3.1");
  });

  it("server URL: the override, its badge, and what the default would be", async () => {
    const c = await mount(ADMIN);
    expect(c.body).toContain("Server URL stamped into agent.conf");
    expect(c.body).toContain(">OVERRIDE</span>");
    expect(c.els.get("agent-server-url-input")!.value).toBe("https://override.example.test");
    expect(c.body).toContain("Cert-derived default would be: <code>https://charon.example.test</code>");
    // Saving it empty clears the override (Charon's PUT takes null).
    c.els.get("agent-server-url-input")!.value = "  ";
    c.els.get("btn-agent-server-url-save")!.listeners.click();
    expect(c.called("agentServerUrlSet")[0].args).toEqual([null]);
  });

  it("auto-upgrade: off by default, worded as polaris words it", async () => {
    const c = await mount(ADMIN);
    expect(c.body).toContain("Auto-upgrade installed agents when a new build is available");
    expect(c.body).toContain("Default off — leave disabled if you want every fleet-wide upgrade to be human-initiated.");
    const box = c.els.get("agent-auto-upgrade-toggle")!;
    expect(box.checked).toBe(false);
    expect(box.disabled).toBe(false);
    box.checked = true;
    box.listeners.change();
    expect(c.called("agentAutoUpgradeSettingSet")[0].args).toEqual([true]);
  });

  it("cert pin rotation: the pin table with Retire, and Generate / Stage", async () => {
    const c = await mount(ADMIN);
    const s = c.html("agent-cert-pin-rotation");
    expect(s).toContain("Cert pin rotation");
    expect(s).toContain("Total active agents: <strong>5</strong>");
    for (const th of ["Pin (SHA-256)", "Canonical", "Staged"]) expect(s).toContain(`>${th}</th>`);
    // Charon stores bare hex; the card shows polaris's sha256:<hex>.
    expect(s).toContain(`title="sha256:${PIN_A}"`);
    expect(s.split(">Retire</button>").length - 1).toBe(2);
    expect(s).toContain('placeholder="sha256:abc123...64hex"');
    expect(s).toContain(">Generate</button>");
    expect(s).toContain(">Stage</button>");
    expect(s).toContain("compute it from a local .pem file");
    expect(s).toContain("re-saves agent.conf + restarts");

    // Generate fills the served certificate's pin, in the card's spelling.
    await c.els.get("btn-agent-cert-pin-generate")!.listeners.click();
    await c.flush();
    expect(c.called("getHttps")).toHaveLength(1);
    expect(c.els.get("agent-cert-pin-stage-input")!.value).toBe(`sha256:${PIN_A}`);

    // Stage accepts a bare pin too, and refuses anything that is not a SHA-256.
    c.els.get("agent-cert-pin-stage-input")!.value = "not-a-pin";
    c.els.get("btn-agent-cert-pin-stage")!.listeners.click();
    expect(c.called("agentCertPinBulkAdd")).toHaveLength(0);
    c.els.get("agent-cert-pin-stage-input")!.value = PIN_B.toUpperCase();
    c.els.get("btn-agent-cert-pin-stage")!.listeners.click();
    expect(c.called("agentCertPinBulkAdd")[0].args).toEqual([`sha256:${PIN_B}`]);
  });

  it("code signing: state line, the switch, four fields, the jar line and the keystore upload", async () => {
    const c = await mount(ADMIN);
    const s = c.html("agent-code-signing");
    expect(s).toContain("Code signing (internal CA)");
    expect(s).toContain("Disabled — Windows agent binaries ship unsigned.");
    expect(s).toContain("Sign Windows agent binaries on build");
    for (const label of ["Keystore (.pfx) path", "Keystore password", "Key alias", "Timestamp URL", "Keystore file", "Password for file"]) expect(s, label).toContain(`>${label}</label>`);
    expect(s).toContain("jsign jar: <code>/opt/charon/tools/jsign.jar</code>");
    expect(s).toContain("Upload keystore");
    expect(s).toContain("<code>/opt/charon/data/signing/codesign.pfx</code> (not web-accessible)");
    expect(s).toContain('accept=".pfx,.p12,application/x-pkcs12"');
    for (const id of ["btn-agent-signing-upload", "btn-agent-signing-save", "btn-agent-signing-test"]) expect(s, id).toContain(`id="${id}"`);
    // Delete keystore only when the installed keystore is the uploaded one.
    expect(s).not.toContain("btn-agent-signing-delkeystore");

    c.els.get("agent-signing-keystore")!.value = "/opt/charon/tools/codesign.pfx";
    c.els.get("agent-signing-password")!.value = "pw";
    c.els.get("btn-agent-signing-save")!.listeners.click();
    const sent = c.called("agentSigningSet")[0].args[0];
    expect(Object.keys(sent).sort()).toEqual(["alias", "enabled", "keystorePassword", "keystorePath", "tsaUrl"]);
  });

  it("shows the installed certificate and Delete keystore for an uploaded keystore", async () => {
    const c = await mount(ADMIN, {
      agentSigningGet: {
        config: { enabled: true, keystorePath: "/opt/charon/data/signing/codesign.pfx", keystorePassword: "••••••••", keystorePasswordSet: true, alias: "", tsaUrl: "http://timestamp.example.test" },
        availability: { enabled: true, configured: true, javaOk: true, javaVersion: "openjdk 21", jarFound: true, jarPath: "/opt/charon/tools/jsign.jar", keystoreOk: true, ok: true },
        lastFailure: { at: "2026-11-29T00:00:00.000Z", version: "0.3.0", error: "TSA unreachable" },
        certInfo: { subject: "CN=Example Publisher", issuer: "CN=Example Issuing CA", validUntilRaw: "Fri Aug 26 00:00:00 UTC 2028", daysRemaining: 12, fingerprintSha256: "11:22", hasPrivateKey: true, aliases: ["codesign"] },
        keystoreManaged: true, managedKeystorePath: "/opt/charon/data/signing/codesign.pfx",
      },
    });
    const s = c.html("agent-code-signing");
    expect(s).toContain("✓ Ready — openjdk 21");
    expect(s).toContain("Installed certificate");
    expect(s).toContain("CN=Example Publisher");
    expect(s).toContain("(12 days)");
    expect(s).toContain("Last signing failure (v0.3.0");
    expect(s).toContain('id="btn-agent-signing-delkeystore"');
  });
});

describe("gates — each control follows the key its route checks", () => {
  it("read-only: everything shows, nothing can be changed", async () => {
    const c = await mount({ serverSettingsSystem: "read", endpoints: "read" });
    for (const id of ["btn-agent-build", "btn-agent-prune", "btn-agent-server-url-save", "btn-agent-upgrade-all"]) expect(c.els.has(id), id).toBe(false);
    expect(c.els.get("agent-server-url-input")!.disabled).toBe(true);
    expect(c.els.get("agent-auto-upgrade-toggle")!.disabled).toBe(true);
    expect(c.els.get("agent-auto-build")!.disabled).toBe(true);

    const pins = c.html("agent-cert-pin-rotation");
    expect(pins).toContain("Pin (SHA-256)");
    expect(pins).not.toContain("data-retire-pin");
    expect(c.els.get("btn-agent-cert-pin-stage")!.disabled).toBe(true);
    expect(c.els.get("btn-agent-cert-pin-generate")!.disabled).toBe(true);

    const sign = c.html("agent-code-signing");
    for (const id of ["btn-agent-signing-save", "btn-agent-signing-test", "btn-agent-signing-upload"]) expect(sign, id).not.toContain(id);
    expect(c.els.get("agent-signing-enabled")!.disabled).toBe(true);
    expect(c.els.get("agent-signing-password")!.disabled).toBe(true);
    expect(c.els.get("btn-agent-installed-list")).toBeDefined();
  });

  it("staging and retiring a pin need fullwrite — system write alone is not enough", async () => {
    const c = await mount({ serverSettingsSystem: "write", endpoints: "fullwrite" });
    expect(c.html("agent-cert-pin-rotation")).not.toContain("data-retire-pin");
    expect(c.els.get("btn-agent-cert-pin-stage")!.disabled).toBe(true);
    // …while the write-gated controls are live.
    expect(c.els.has("btn-agent-build")).toBe(true);
    expect(c.html("agent-code-signing")).toContain('id="btn-agent-signing-save"');
  });

  it("Upgrade all and the auto-upgrade switch need both keys", async () => {
    let c = await mount({ serverSettingsSystem: "fullwrite", endpoints: "read" });
    expect(c.els.has("btn-agent-upgrade-all")).toBe(false);
    expect(c.els.get("agent-auto-upgrade-toggle")!.disabled).toBe(true);
    c = await mount({ serverSettingsSystem: "read", endpoints: "fullwrite" });
    expect(c.els.has("btn-agent-upgrade-all")).toBe(false);
    expect(c.els.get("agent-auto-upgrade-toggle")!.disabled).toBe(true);
  });

  it("without endpoints:read the fleet panes are not fetched or shown", async () => {
    const c = await mount({ serverSettingsSystem: "fullwrite" });
    expect(c.called("agentInstalledSummary")).toHaveLength(0);
    expect(c.els.has("btn-agent-installed-list")).toBe(false);
    expect(c.html("agent-installed-summary")).toBe("");
  });

  it("with only endpoints:read the card is the fleet line and the Installed agents list", async () => {
    const c = await mount({ endpoints: "read" });
    for (const n of ["agentBuildInventory", "agentSigningGet", "agentCertPinsSummary", "agentServerUrlGet"]) expect(c.called(n), n).toHaveLength(0);
    expect(c.called("agentInstalledSummary")).toHaveLength(1);
    expect(c.els.has("btn-agent-installed-list")).toBe(true);
    expect(c.body).not.toContain("Cert pin rotation");
    expect(c.body).not.toContain("Code signing");
  });
});
