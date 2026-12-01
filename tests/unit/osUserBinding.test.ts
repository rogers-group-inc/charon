/**
 * tests/unit/osUserBinding.test.ts — binding a user from the agent's report
 * of who is signed in to the OS (osUserBindingService + verificationService).
 *
 * It is a device assertion, weaker than a login, so the tests pin its limits:
 *   - off unless the operator opted in — and an outage reading the setting
 *     answers "off";
 *   - it only resolves to an account the directory already mirrors;
 *   - ambiguity binds nobody;
 *   - it never displaces or clears a LOGIN binding (conditional writes);
 *   - a steady fleet costs no directory lookups (the lookup runs only when
 *     the reported set changed).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const state = { endpoint: null as any, setting: undefined as any, directory: [] as any[], settingFails: false };
  return {
    state,
    events: vi.fn(async (_e: any) => {}),
    prisma: {
      setting: {
        findUnique: vi.fn(async () => {
          if (state.settingFails) throw new Error("db down");
          return state.setting === undefined ? null : { key: "agent.userBinding", value: state.setting };
        }),
        upsert: vi.fn(async ({ create }: any) => { state.setting = create.value; return { value: create.value }; }),
      },
      endpoint: {
        findUnique: vi.fn(async () => state.endpoint),
        update: vi.fn(async ({ data }: any) => { Object.assign(state.endpoint, data); return state.endpoint; }),
        // The conditional write IS the guarantee — honour its where clause.
        updateMany: vi.fn(async ({ where, data }: any) => {
          const ep = state.endpoint;
          const via = ep.boundVia ?? null;
          const allowed = where.OR ? where.OR.some((c: any) => c.boundVia === via) : where.boundVia === undefined || where.boundVia === via;
          if (!ep || ep.id !== where.id || !allowed) return { count: 0 };
          Object.assign(ep, data);
          return { count: 1 };
        }),
      },
      verificationSession: { updateMany: vi.fn(async () => ({ count: 0 })), create: vi.fn(async () => ({})) },
      directoryObject: {
        findMany: vi.fn(async ({ where }: any) => {
          const wanted = where.OR.map((c: any) => String(c.identifier.equals).toLowerCase());
          return state.directory.filter((d) => d.kind === "user" && wanted.includes(String(d.identifier).toLowerCase()));
        }),
      },
      $transaction: vi.fn(async (ops: any[]) => Promise.all(ops)),
    },
  };
});

vi.mock("../../src/db.js", () => ({ prisma: h.prisma }));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: h.events }));

import {
  applyOsUsers, identifierCandidates, normalizeOsUsers, parseUserBindingSettings, getUserBindingSettings,
  updateUserBindingSettings, invalidateUserBindingSettings, MAX_OS_USERS,
} from "../../src/services/osUserBindingService.js";
import { bindVerification, bindOsUser, clearBinding } from "../../src/services/verificationService.js";
import { recordHeartbeat } from "../../src/services/agentHeartbeatService.js";

const ALICE = { kind: "user", identifier: "alice@corp.example.test", name: "Alice A" };
const BOB = { kind: "user", identifier: "bob", name: "Bob B" };

function endpoint(over: Record<string, unknown> = {}) {
  return { id: "ep-1", osUsers: [], boundVia: null, boundUserKey: null, boundUserName: null, ...over };
}

beforeEach(() => {
  vi.clearAllMocks();
  invalidateUserBindingSettings();
  h.state.endpoint = endpoint();
  h.state.setting = { mode: "os-user" };
  h.state.directory = [ALICE, BOB];
  h.state.settingFails = false;
});

describe("settings", () => {
  it("defaults to login and accepts only the two modes", () => {
    expect(parseUserBindingSettings(undefined)).toEqual({ mode: "login" });
    expect(parseUserBindingSettings({ mode: "os-user" })).toEqual({ mode: "os-user" });
    expect(parseUserBindingSettings({ mode: "anything" })).toEqual({ mode: "login" });
    expect(parseUserBindingSettings("os-user")).toEqual({ mode: "login" });
  });

  it("an outage reading the setting answers the strict default", async () => {
    h.state.settingFails = true;
    expect(await getUserBindingSettings()).toEqual({ mode: "login" });
  });

  it("turning os-user on is audited as a warning", async () => {
    h.state.setting = undefined;
    await updateUserBindingSettings({ mode: "os-user" }, "admin");
    expect(h.events.mock.calls[0][0]).toMatchObject({ action: "agent.user_binding.mode_changed", level: "warning", actor: "admin" });
    h.events.mockClear();
    await updateUserBindingSettings({ mode: "os-user" }, "admin");
    expect(h.events).not.toHaveBeenCalled(); // no change, no event
  });
});

describe("normalizeOsUsers / identifierCandidates", () => {
  it("drops empties and duplicates, sorts and caps", () => {
    expect(normalizeOsUsers([{ name: " alice ", domain: "CORP" }, { name: "ALICE", domain: "corp" }, { name: "" }, { name: "bob" }]))
      .toEqual([{ name: "bob" }, { name: "alice", domain: "CORP" }]);
    const many = Array.from({ length: 100 }, (_, i) => ({ name: `u${i}` }));
    expect(normalizeOsUsers(many)).toHaveLength(MAX_OS_USERS);
    expect(normalizeOsUsers([{ name: 5 } as any, null as any])).toEqual([]);
  });

  it("only tries spellings the session actually supports", () => {
    expect(identifierCandidates({ name: "Alice", domain: "corp.example.test" })).toEqual(["alice@corp.example.test", "alice"]);
    // A NetBIOS domain is not a UPN suffix.
    expect(identifierCandidates({ name: "alice", domain: "CORP" })).toEqual(["alice"]);
    expect(identifierCandidates({ name: "alice@corp.example.test" })).toEqual(["alice@corp.example.test"]);
    // A LOCAL account named like a directory user must not match it.
    expect(identifierCandidates({ name: "alice" })).toEqual([]);
  });
});

describe("applyOsUsers", () => {
  it("does nothing but record the report when the mode is login", async () => {
    h.state.setting = { mode: "login" };
    expect(await applyOsUsers("ep-1", [{ name: "alice", domain: "corp.example.test" }])).toBe(false);
    expect(h.state.endpoint.boundUserKey).toBeNull();
    expect(h.state.endpoint.osUsers).toEqual([{ name: "alice", domain: "corp.example.test" }]);
    expect(h.prisma.directoryObject.findMany).not.toHaveBeenCalled();
  });

  it("binds the single directory user who is signed in", async () => {
    expect(await applyOsUsers("ep-1", [{ name: "alice", domain: "corp.example.test" }])).toBe(true);
    expect(h.state.endpoint).toMatchObject({ boundUserKey: "alice@corp.example.test", boundUserName: "Alice A", boundVia: "os-user" });
    expect(h.events.mock.calls.at(-1)![0].action).toBe("agent.os_user_bound");
  });

  it("an account the directory does not know binds nobody", async () => {
    expect(await applyOsUsers("ep-1", [{ name: "mallory", domain: "corp.example.test" }])).toBe(false);
    expect(await applyOsUsers("ep-1", [{ name: "alice" }])).toBe(false); // local account
    expect(h.state.endpoint.boundUserKey).toBeNull();
  });

  it("two directory users signed in at once is ambiguous — nobody is bound", async () => {
    expect(await applyOsUsers("ep-1", [{ name: "alice", domain: "corp.example.test" }, { name: "bob", domain: "CORP" }])).toBe(false);
    expect(h.state.endpoint.boundUserKey).toBeNull();
  });

  it("never displaces a login binding", async () => {
    h.state.endpoint = endpoint({ boundVia: "login", boundUserKey: "carol", boundUserName: "Carol" });
    expect(await applyOsUsers("ep-1", [{ name: "alice", domain: "corp.example.test" }])).toBe(false);
    expect(h.state.endpoint).toMatchObject({ boundUserKey: "carol", boundVia: "login" });
    expect(h.prisma.directoryObject.findMany).not.toHaveBeenCalled();
  });

  it("unbinds when the bound person signs out of the OS, and rebinds a different one", async () => {
    await applyOsUsers("ep-1", [{ name: "alice", domain: "corp.example.test" }]);
    expect(await applyOsUsers("ep-1", [])).toBe(true);
    expect(h.state.endpoint).toMatchObject({ boundUserKey: null, boundVia: null });
    await applyOsUsers("ep-1", [{ name: "alice", domain: "corp.example.test" }]);
    expect(await applyOsUsers("ep-1", [{ name: "bob", domain: "CORP" }])).toBe(true);
    expect(h.state.endpoint.boundUserKey).toBe("bob");
  });

  it("clears an os-user binding when the operator turns the mode off — but not a login", async () => {
    await applyOsUsers("ep-1", [{ name: "alice", domain: "corp.example.test" }]);
    h.state.setting = { mode: "login" };
    invalidateUserBindingSettings();
    expect(await applyOsUsers("ep-1", [{ name: "alice", domain: "corp.example.test" }])).toBe(true);
    expect(h.state.endpoint.boundUserKey).toBeNull();

    h.state.endpoint = endpoint({ boundVia: "login", boundUserKey: "carol" });
    expect(await applyOsUsers("ep-1", [])).toBe(false);
    expect(h.state.endpoint.boundUserKey).toBe("carol");
  });

  it("a steady fleet costs no directory lookups and no writes", async () => {
    await applyOsUsers("ep-1", [{ name: "alice", domain: "corp.example.test" }]);
    h.prisma.directoryObject.findMany.mockClear();
    h.prisma.endpoint.update.mockClear();
    h.prisma.endpoint.updateMany.mockClear();
    for (let i = 0; i < 5; i++) expect(await applyOsUsers("ep-1", [{ name: "alice", domain: "corp.example.test" }])).toBe(false);
    expect(h.prisma.directoryObject.findMany).not.toHaveBeenCalled();
    expect(h.prisma.endpoint.update).not.toHaveBeenCalled();
    expect(h.prisma.endpoint.updateMany).not.toHaveBeenCalled();

    // Same for an idle server nobody is signed in to.
    h.state.endpoint = endpoint();
    for (let i = 0; i < 5; i++) await applyOsUsers("ep-1", []);
    expect(h.prisma.directoryObject.findMany).not.toHaveBeenCalled();
  });

  it("an unknown endpoint is a no-op", async () => {
    h.state.endpoint = null;
    expect(await applyOsUsers("gone", [{ name: "alice" }])).toBe(false);
  });
});

describe("verificationService binding provenance", () => {
  it("a login marks the binding as a login", async () => {
    await bindVerification("ep-1", { userKey: "carol", ip: "10.0.0.5", mode: "local" });
    expect(h.prisma.endpoint.update.mock.calls[0][0].data).toMatchObject({ boundUserKey: "carol", boundVia: "login" });
  });

  it("bindOsUser is conditional on there being no login binding", async () => {
    h.state.endpoint = endpoint({ boundVia: "login", boundUserKey: "carol" });
    expect(await bindOsUser("ep-1", { userKey: "alice" })).toBe(false);
    expect(h.state.endpoint.boundUserKey).toBe("carol");
    expect(h.prisma.verificationSession.create).not.toHaveBeenCalled(); // an assertion opens no session
  });

  it("clearBinding(only: os-user) cannot log a person out; an unconditional clear can", async () => {
    h.state.endpoint = endpoint({ boundVia: "login", boundUserKey: "carol" });
    expect(await clearBinding("ep-1", "os-user")).toBe(false);
    expect(h.state.endpoint.boundUserKey).toBe("carol");
    expect(await clearBinding("ep-1")).toBe(true);
    expect(h.state.endpoint).toMatchObject({ boundUserKey: null, boundVia: null });
  });
});

describe("recordHeartbeat", () => {
  it("marks the endpoint online without blanking fields the agent omitted", async () => {
    const res = await recordHeartbeat("ep-1", { hostname: "web01", agentVersion: "0.2.0" }, "198.51.100.7");
    expect(res).toEqual({ ok: true, bindingChanged: false, factsChanged: true, ipChanged: true });
    const data = h.prisma.endpoint.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: "online", hostname: "web01", agentVersion: "0.2.0", currentIp: "198.51.100.7", lastSeenIp: "198.51.100.7" });
    expect(data.currentMac).toBeUndefined();
    expect(data.osVersion).toBeUndefined();
  });

  it("keeps the address the request came from as last-seen even when the agent reports its own", async () => {
    await recordHeartbeat("ep-1", { ip: "10.1.2.3" }, "198.51.100.7");
    expect(h.prisma.endpoint.update.mock.calls[0][0].data).toMatchObject({ currentIp: "10.1.2.3", lastSeenIp: "198.51.100.7" });
  });

  it("leaves the binding alone for an agent that sends no OS-session report", async () => {
    h.state.endpoint = endpoint({ boundVia: "os-user", boundUserKey: "alice@corp.example.test", osUsers: [{ name: "alice", domain: "corp.example.test" }] });
    const res = await recordHeartbeat("ep-1", {}, null);
    expect(res.bindingChanged).toBe(false);
    expect(h.state.endpoint.boundUserKey).toBe("alice@corp.example.test");
  });

  it("reports a binding change so the route can reconcile", async () => {
    const res = await recordHeartbeat("ep-1", { osUsers: [{ name: "alice", domain: "corp.example.test" }] }, null);
    expect(res.bindingChanged).toBe(true);
  });
});
