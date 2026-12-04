/**
 * tests/unit/hostActionService.test.ts — privileged host actions through root path units
 * (business rule 18), and the units / installer that make them work.
 *
 * The service runs as `charon` with NoNewPrivileges: sudo cannot work, and without polkit
 * systemd refuses it ("Access denied") — the updater hung at "Restart service" and nginx
 * apply could never have run. The app writes a request file; a root-owned .path unit does
 * one fixed job.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

import {
  parseWatchedPath, parseResult, requestFilePath, isHostActionAvailable, requestHostAction,
  awaitHostActionResult, spoolDir,
} from "../../src/services/hostActionService.js";
import { applyNginxContents, isWrapperAvailable, STAGED_NAME } from "../../src/services/nginxApplyService.js";
import { restartService } from "../../src/services/updateService.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (p: string) => readFileSync(resolve(ROOT, p), "utf8");

let tmp: string;
let units: string;
let spool: string;
let results: string;

/** Install fake .path units pointing at a temp spool, like the installer does for real. */
function installUnits(actions: Array<"restart" | "nginx-apply">) {
  for (const a of actions) {
    writeFileSync(join(units, `charon-${a}.path`), `[Path]\nPathChanged=${spool}/${a}.request\nUnit=charon-${a}.service\n`);
  }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "charon-hostaction-"));
  units = join(tmp, "units"); spool = join(tmp, "spool"); results = join(tmp, "results");
  mkdirSync(units); mkdirSync(spool); mkdirSync(results);
  process.env.CHARON_SYSTEMD_UNIT_DIR = units;
  process.env.CHARON_HOST_ACTION_RESULT_DIR = results;
});
afterEach(() => {
  delete process.env.CHARON_SYSTEMD_UNIT_DIR;
  delete process.env.CHARON_HOST_ACTION_RESULT_DIR;
  rmSync(tmp, { recursive: true, force: true });
});

describe("parseWatchedPath", () => {
  it("reads PathChanged= (and PathModified=) from a .path unit", () => {
    expect(parseWatchedPath("[Path]\nPathChanged=/opt/charon/state/host-actions/restart.request\n")).toBe("/opt/charon/state/host-actions/restart.request");
    expect(parseWatchedPath("[Path]\r\n  PathModified = /x/y.request\r\n")).toBe("/x/y.request");
  });
  it("ignores comments, relative paths and units without a watch", () => {
    expect(parseWatchedPath("# PathChanged=/nope\n[Path]\nUnit=x.service\n")).toBeNull();
    expect(parseWatchedPath("PathChanged=relative/path\n")).toBeNull();
  });
});

describe("parseResult", () => {
  it("answers only the request it was given", () => {
    expect(parseResult("abc\n0\nnginx config applied and reloaded.\n", "abc")).toEqual({ ok: true, exitCode: 0, output: "nginx config applied and reloaded." });
    expect(parseResult("abc\n1\nnginx -t failed\n", "abc")).toMatchObject({ ok: false, exitCode: 1 });
    expect(parseResult("old-id\n0\nstale\n", "abc")).toBeNull();
    expect(parseResult("abc\nnot-a-number\n", "abc")).toBeNull();
  });
});

describe("request files", () => {
  it("is unavailable without the installed unit (dev, Docker, a pre-rule-18 install)", () => {
    expect(requestFilePath("restart")).toBeNull();
    expect(isHostActionAvailable("restart")).toBe(false);
    expect(() => requestHostAction("restart")).toThrow(/not installed/);
  });

  it("writes the request where the unit watches, carrying only an id", () => {
    installUnits(["restart"]);
    expect(isHostActionAvailable("restart")).toBe(true);
    expect(spoolDir("restart")).toBe(spool);
    const id = requestHostAction("restart");
    expect(readFileSync(join(spool, "restart.request"), "utf8")).toBe(`${id}\n`);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("times out (null) when no root service answers", async () => {
    installUnits(["nginx-apply"]);
    const id = requestHostAction("nginx-apply");
    expect(await awaitHostActionResult("nginx-apply", id, 300, 50)).toBeNull();
  });
});

describe("nginx apply over the host action", () => {
  it("stages the config in the spool and returns the root side's answer", async () => {
    installUnits(["nginx-apply"]);
    expect(isWrapperAvailable()).toBe(true);
    // Simulated root service: answer the request once it lands.
    const timer = setInterval(() => {
      const req = join(spool, "nginx-apply.request");
      if (!existsSync(req)) return;
      const id = readFileSync(req, "utf8").trim();
      writeFileSync(join(results, "nginx-apply.result"), `${id}\n1\nnginx: [emerg] unknown directive\nnginx -t failed — rolling back.\n`);
      clearInterval(timer);
    }, 20);
    const r = await applyNginxContents("server { bogus; }\n");
    expect(readFileSync(join(spool, STAGED_NAME), "utf8")).toBe("server { bogus; }\n");
    expect(r.ok).toBe(false);
    expect(r.output).toMatch(/rolling back/);
  });
});

describe("restartService", () => {
  it("asks through the root unit when it is installed", async () => {
    installUnits(["restart"]);
    await expect(restartService()).resolves.toEqual({ requested: true, via: "host-action" });
    expect(existsSync(join(spool, "restart.request"))).toBe(true);
  });
});

describe("deploy artifacts (rule 18)", () => {
  const install = read("deploy/install-rhel.sh");
  const actions = ["restart", "nginx-apply"] as const;

  for (const a of actions) {
    it(`charon-${a}.path watches the spool the installer creates, and starts its own service`, () => {
      const unit = read(`deploy/systemd/charon-${a}.path`);
      expect(parseWatchedPath(unit)).toBe(`/opt/charon/state/host-actions/${a}.request`);
      expect(unit).toContain(`Unit=charon-${a}.service`);
      expect(install).toContain(`systemctl enable --now charon-restart.path charon-nginx-apply.path`);
      expect(install).toContain(`"$APP_DIR/state/host-actions"`);
    });
    it(`charon-${a}.service is not part of charon.target (it must outlive the restart it causes)`, () => {
      expect(read(`deploy/systemd/charon-${a}.service`)).not.toMatch(/^PartOf=/m);
    });
  }

  it("root runs the nginx wrapper only from its root-owned copy, never the app-owned checkout", () => {
    const svc = read("deploy/systemd/charon-nginx-apply.service");
    expect(svc).toMatch(/^ExecStart=\/usr\/local\/libexec\/charon\/charon-nginx-apply\.sh --request /m);
    expect(install).toContain("install -o root -g root -m 0755 \"$APP_DIR/deploy/scripts/charon-nginx-apply.sh\" /usr/local/libexec/charon/charon-nginx-apply.sh");
  });

  it("the wrapper reads the spool as the app user and answers outside it", () => {
    const sh = read("deploy/scripts/charon-nginx-apply.sh");
    expect(sh).toContain(`runuser -u "$APP_USER" -- cat "$SPOOL/nginx.conf.staged"`);
    expect(sh).toContain(`runuser -u "$APP_USER" -- cat "$SPOOL/nginx-apply.request"`);
    expect(sh).toMatch(/RESULT_DIR="\$\{STATE_DIRECTORY:-\/var\/lib\/charon-host-actions\}"/);
  });

  it("the installer no longer writes a sudoers rule for the app (and removes the old one)", () => {
    expect(install).not.toMatch(/>\s*\/etc\/sudoers\.d\/charon-nginx/);
    expect(install).toContain("rm -f /etc/sudoers.d/charon-nginx");
  });

  it("the app units keep NoNewPrivileges", () => {
    for (const u of ["charon-web.service", "charon-endpoint@.service", "charon-enforcer@.service", "charon-worker@.service"]) {
      expect(read(`deploy/systemd/${u}`)).toMatch(/^NoNewPrivileges=true$/m);
    }
  });
});

describe("installer: PostgreSQL max_connections", () => {
  const install = read("deploy/install-rhel.sh");
  it("defaults to 300 and is overridable", () => {
    expect(install).toMatch(/^PG_MAX_CONNECTIONS=300$/m);
    expect(install).toContain("--pg-max-connections) PG_MAX_CONNECTIONS=");
  });
  it("only raises, skips a standby, and restarts PostgreSQL to apply", () => {
    expect(install).toContain("(( PG_CUR < PG_MAX_CONNECTIONS ))");
    expect(install).toContain("SELECT pg_is_in_recovery()");
    expect(install).toContain(`ALTER SYSTEM SET max_connections = $PG_MAX_CONNECTIONS`);
    expect(install).toContain(`systemctl restart "$PG_SVC"`);
  });
});
