/**
 * tests/unit/deviceApproverService.test.ts — who approves registered browsers
 * (business rule 20(c)): the list's parse, its resolution (administrators,
 * roles, named accounts, de-duplicated), and the save rule — at least one
 * approver must have an email address, or a waiting browser tells nobody.
 * Also rule 20(e): who may approve their own browser. Ported from polaris;
 * Charon accounts carry no tags, so the tag cases are dropped.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

type U = { id: string; username: string; email: string | null; roleId: string };
const h = vi.hoisted(() => ({
  setting: null as unknown,
  saved: [] as unknown[],
  roles: [] as Array<{ id: string; permissions: Record<string, string> }>,
  users: [] as U[],
  events: [] as Array<Record<string, unknown>>,
}));

type Where = { id?: { in: string[] }; OR?: Array<{ roleId?: { in: string[] }; id?: { in: string[] } }> };
function matches(u: U, where?: Where): boolean {
  if (!where) return true;
  if (where.id && !where.id.in.includes(u.id)) return false;
  if (where.OR && !where.OR.some((c) => (c.roleId ? c.roleId.in.includes(u.roleId) : false) || (c.id ? c.id.in.includes(u.id) : false))) return false;
  return true;
}

vi.mock("../../src/db.js", () => ({
  prisma: {
    setting: {
      findUnique: async () => (h.setting === null ? null : { value: h.setting }),
      upsert: async (args: { create: { value: unknown } }) => { h.setting = args.create.value; h.saved.push(args.create.value); },
    },
    role: {
      findMany: async (args: { where?: { id?: { in: string[] } } }) =>
        h.roles.filter((r) => !args?.where?.id || args.where.id.in.includes(r.id)),
    },
    user: {
      findMany: async (args: { where?: Where }) =>
        h.users.filter((u) => matches(u, args?.where)).map((u) => ({ id: u.id, username: u.username, displayName: null, email: u.email })),
      findUnique: async (args: { where: { id: string } }) => {
        const u = h.users.find((x) => x.id === args.where.id);
        const r = u && h.roles.find((x) => x.id === u.roleId);
        return u && r ? { role: { permissions: r.permissions } } : null;
      },
    },
  },
}));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: async (e: Record<string, unknown>) => void h.events.push(e) }));

import {
  parseDeviceApproverConfig,
  resolveDeviceApprovers,
  isDeviceApprover,
  summarizeDeviceApprovers,
  saveDeviceApproverConfig,
  invalidateDeviceApproverCache,
  mayApproveOwnBrowser,
} from "../../src/services/deviceApproverService.js";

const ADMIN = { users: "fullwrite", roles: "fullwrite" };

beforeEach(() => {
  h.setting = null;
  h.saved = [];
  h.events = [];
  h.roles = [
    { id: "r-admin", permissions: ADMIN },
    { id: "r-help", permissions: { users: "read" } },
    { id: "r-desk", permissions: { users: "read" } },
    { id: "r-other", permissions: { users: "read" } },
  ];
  h.users = [
    { id: "u-admin", username: "admin", email: "admin@example.com", roleId: "r-admin" },
    { id: "u-help", username: "help", email: null, roleId: "r-help" },
    { id: "u-desk", username: "desk", email: "desk@example.com", roleId: "r-desk" },
    { id: "u-named", username: "named", email: null, roleId: "r-other" },
  ];
  invalidateDeviceApproverCache();
});

describe("parseDeviceApproverConfig", () => {
  it("a missing or malformed row is administrators only", () => {
    expect(parseDeviceApproverConfig(undefined)).toEqual({ admins: true, roleIds: [], userIds: [] });
    expect(parseDeviceApproverConfig("x")).toEqual({ admins: true, roleIds: [], userIds: [] });
  });

  it("keeps admins off only when explicitly false, trims, de-duplicates case-blind and drops non-strings", () => {
    const c = parseDeviceApproverConfig({ admins: false, roleIds: [" a ", "a", "A", 3, ""], tags: ["Desk"], userIds: null });
    expect(c).toEqual({ admins: false, roleIds: ["a"], userIds: [] });
    expect(parseDeviceApproverConfig({ admins: "no" }).admins).toBe(true);
  });

  it("caps each list at 200 entries of 128 characters", () => {
    const c = parseDeviceApproverConfig({ userIds: Array.from({ length: 250 }, (_, i) => "u" + i + "x".repeat(200)) });
    expect(c.userIds).toHaveLength(200);
    expect(c.userIds[0]).toHaveLength(128);
  });
});

describe("resolution", () => {
  it("administrators come from admin-equivalent roles, and only when ticked", async () => {
    expect((await resolveDeviceApprovers({ admins: true, roleIds: [], userIds: [] })).map((u) => u.id)).toEqual(["u-admin"]);
    expect(await resolveDeviceApprovers({ admins: false, roleIds: [], userIds: [] })).toEqual([]);
  });

  it("is the union of roles and named accounts, each person once", async () => {
    const list = await resolveDeviceApprovers({ admins: true, roleIds: ["r-help", "r-admin"], userIds: ["u-named", "u-admin"] });
    expect(list.map((u) => u.id).sort()).toEqual(["u-admin", "u-help", "u-named"]);
  });

  it("isDeviceApprover reads the stored list, and an absent account is never one", async () => {
    h.setting = { admins: false, roleIds: [], userIds: ["u-named"] };
    expect(await isDeviceApprover("u-named")).toBe(true);
    expect(await isDeviceApprover("u-admin")).toBe(false);
    expect(await isDeviceApprover(null)).toBe(false);
    expect(await isDeviceApprover(undefined)).toBe(false);
  });

  it("summarizes approvers and those without an email address", async () => {
    expect(await summarizeDeviceApprovers({ admins: true, roleIds: ["r-help"], userIds: ["u-named"] }))
      .toEqual({ approvers: 3, withoutEmail: 2 });
  });
});

describe("mayApproveOwnBrowser (rule 20(e))", () => {
  beforeEach(() => {
    h.setting = { admins: true, roleIds: ["r-desk"], userIds: [] };
    h.users.push({ id: "u-other", username: "other", email: null, roleId: "r-admin-off" });
    h.roles.push({ id: "r-admin-off", permissions: ADMIN });
  });

  it("Nobody: never, not even an administrator", async () => {
    expect(await mayApproveOwnBrowser("u-admin", "off")).toBe(false);
  });

  it("Administrators: an approver whose role is admin-equivalent", async () => {
    expect(await mayApproveOwnBrowser("u-admin", "admins")).toBe(true);
    expect(await mayApproveOwnBrowser("u-desk", "admins")).toBe(false);
  });

  it("Any approver: anyone on the list, and nobody off it (an admin-equivalent role alone is not enough)", async () => {
    // u-other's role is admin-equivalent, so it IS on the list via "admins";
    // take administrators off the list to show the role alone is not enough.
    h.setting = { admins: false, roleIds: ["r-desk"], userIds: [] };
    invalidateDeviceApproverCache();
    expect(await mayApproveOwnBrowser("u-desk", "approvers")).toBe(true);
    expect(await mayApproveOwnBrowser("u-other", "approvers")).toBe(false);
    expect(await mayApproveOwnBrowser("u-other", "admins")).toBe(false);
    expect(await mayApproveOwnBrowser(undefined, "approvers")).toBe(false);
  });
});

describe("saveDeviceApproverConfig", () => {
  it("refuses a list that would email nobody — with administrators deselected", async () => {
    await expect(saveDeviceApproverConfig({ admins: false, roleIds: ["r-help"], userIds: ["u-named"] }, "alice"))
      .rejects.toMatchObject({ httpStatus: 400, message: expect.stringMatching(/Nobody would be emailed/) });
    await expect(saveDeviceApproverConfig({ admins: false, roleIds: [], userIds: [] }, "alice"))
      .rejects.toMatchObject({ httpStatus: 400 });
    expect(h.saved).toEqual([]);
  });

  it("accepts administrators deselected when someone else has an email address", async () => {
    const cfg = await saveDeviceApproverConfig({ admins: false, roleIds: ["r-desk"], userIds: [] }, "alice");
    expect(cfg).toEqual({ admins: false, roleIds: ["r-desk"], userIds: [] });
    expect(h.saved).toHaveLength(1);
  });

  it("drops role and account ids that no longer exist, and writes an Event", async () => {
    const cfg = await saveDeviceApproverConfig({ admins: true, roleIds: ["r-help", "r-gone"], userIds: ["u-named", "u-gone"] }, "alice");
    expect(cfg.roleIds).toEqual(["r-help"]);
    expect(cfg.userIds).toEqual(["u-named"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.events.at(-1)).toMatchObject({ action: "settings.device_approvers_updated", actor: "alice" });
  });
});
