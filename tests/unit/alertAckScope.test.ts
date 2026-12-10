/**
 * tests/unit/alertAckScope.test.ts — rule 22(m) (polaris rule 141(e), owner
 * half): who may acknowledge or clear which alert.
 *
 *   Full Read-Write on `alerts`  → every alert, nothing looked up.
 *   Read-Write                   → an alert whose endpoint — the lead, or any
 *                                  member of a grouped alert — the caller
 *                                  enrolled (invitation code / deployment).
 *   An alert naming no endpoint  → Full Read-Write only.
 *   An API token (no username)   → owns nothing.
 *
 * Every id is judged before any write, so one out-of-scope alert in a bulk
 * selection refuses the whole request.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { vi } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

import { alertScopeFlags, assertAlertsInScope } from "../../src/services/notificationService.js";

const ALERTS = [
  { id: "a-mine", assetId: "ep-mine", members: null },
  { id: "a-theirs", assetId: "ep-theirs", members: null },
  { id: "a-group", assetId: "ep-theirs", members: [{ assetId: "ep-theirs" }, { assetId: "ep-mine" }] },
  { id: "a-none", assetId: null, members: null },
];

beforeEach(() => {
  resetDbStub();
  stubbed(prisma.notification.findMany).mockImplementation(async (args: { where: { id: { in: string[] } } }) =>
    ALERTS.filter((a) => args.where.id.in.includes(a.id)));
  // Only "alice" owns anything, and only ep-mine.
  stubbed(prisma.endpoint.findMany).mockImplementation(async (args: { where: { id: { in: string[] }; OR?: unknown[] } }) => {
    const owner = JSON.stringify(args.where.OR ?? []);
    return owner.includes("\"alice\"") ? args.where.id.in.filter((id) => id === "ep-mine").map((id) => ({ id })) : [];
  });
});

describe("alertScopeFlags (rule 22(m))", () => {
  it("Full Read-Write reaches every alert without reading anything", async () => {
    const f = await alertScopeFlags({ username: "bob", fullwrite: true }, ["a-theirs", "a-none"]);
    expect(f.all).toBe(true);
    expect(stubbed(prisma.notification.findMany)).not.toHaveBeenCalled();
  });

  it("Read-Write reaches an alert on an endpoint the caller enrolled, and a group with one such member", async () => {
    const f = await alertScopeFlags({ username: "alice", fullwrite: false }, ["a-mine", "a-theirs", "a-group", "a-none"]);
    expect(f.all).toBe(false);
    expect(f.inScope.get("a-mine")).toBe(true);
    expect(f.inScope.get("a-theirs")).toBe(false);
    expect(f.inScope.get("a-group")).toBe(true);
    expect(f.inScope.get("a-none")).toBe(false);
    expect([...f.noDevice]).toEqual(["a-none"]);
  });

  it("filters the endpoint read by the conflicts ownership (invitation code or deployment)", async () => {
    await alertScopeFlags({ username: "alice", fullwrite: false }, ["a-mine"]);
    const where = stubbed(prisma.endpoint.findMany).mock.calls[0][0].where;
    expect(where.OR).toEqual([
      { invitationCode: { is: { createdBy: "alice" } } },
      { deployment: { is: { createdBy: "alice" } } },
    ]);
  });

  it("an API token (no username) owns nothing", async () => {
    const f = await alertScopeFlags({ username: null, fullwrite: false }, ["a-mine"]);
    expect(f.inScope.get("a-mine")).toBe(false);
    expect(stubbed(prisma.endpoint.findMany)).not.toHaveBeenCalled();
  });
});

describe("assertAlertsInScope (rule 22(m))", () => {
  it("passes when every alert is in scope", async () => {
    await expect(assertAlertsInScope({ username: "alice", fullwrite: false }, ["a-mine", "a-group"], "acknowledge")).resolves.toBeUndefined();
  });

  it("refuses the whole selection when one alert is out of scope", async () => {
    await expect(assertAlertsInScope({ username: "alice", fullwrite: false }, ["a-mine", "a-theirs"], "acknowledge"))
      .rejects.toMatchObject({ httpStatus: 403 });
  });

  it("an alert naming no endpoint needs Full Read-Write", async () => {
    await expect(assertAlertsInScope({ username: "alice", fullwrite: false }, ["a-none"], "clear"))
      .rejects.toThrow(/Full Read-Write/);
    await expect(assertAlertsInScope({ username: "alice", fullwrite: true }, ["a-none"], "clear")).resolves.toBeUndefined();
  });

  it("an unknown id is left to the verb, which skips it", async () => {
    await expect(assertAlertsInScope({ username: "alice", fullwrite: false }, ["a-mine", "gone"], "acknowledge")).resolves.toBeUndefined();
  });
});
