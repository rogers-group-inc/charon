/**
 * tests/unit/notificationBroadcast.test.ts — the Web Push broadcast recipient
 * modes: recipientAllUsers, picked users and roles.
 *
 * Polaris also routed by map region; Charon has no regions, so the
 * region-only matching this suite used to pin is not carried.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

const userRows = [
  { id: "u-noc1", email: "noc1@example.com", displayName: "NOC One", roleId: "r-noc", role: null, notificationPreference: null },
  { id: "u-noc2", email: "noc2@example.com", displayName: "NOC Two", roleId: "r-noc", role: null, notificationPreference: null },
  { id: "u-ro", email: "ro@example.com", displayName: "Read Only", roleId: "r-ro", role: null, notificationPreference: null },
  { id: "u-admin", email: "admin@example.com", displayName: "Admin", roleId: "r-admin", role: null, notificationPreference: null },
];

const createdRows: Record<string, unknown>[] = [];

vi.mock("../../src/db.js", () => ({
  prisma: {
    user: { findMany: vi.fn(async () => userRows) },
    notificationChannel: {
      findMany: vi.fn(async () => [{ id: "c-push", type: "web_push", enabled: true }]),
    },
    notificationDelivery: {
      createMany: vi.fn(async ({ data }: { data: Record<string, unknown>[] }) => {
        createdRows.push(...data);
        return { count: data.length };
      }),
    },
    // Every user has exactly one subscription, so a delivery row per recipient.
    pushSubscription: {
      findMany: vi.fn(async ({ where }: { where: { userId: { in: string[] } } }) =>
        where.userId.in.map((uid) => ({
          id: "s-" + uid, userId: uid, endpoint: "https://push/" + uid,
          p256dh: "k", auth: "a", surface: "desktop",
        }))),
    },
  },
}));

import {
  expandDeliveries,
  bumpRecipientIndex,
  resolveAllUsers,
  resolveUsersByRoles,
} from "../../src/services/notificationRecipientService.js";

beforeEach(() => {
  createdRows.length = 0;
  bumpRecipientIndex();
});

const emails = (us: Array<{ email: string | null }>) => us.map((u) => u.email).sort();

describe("resolveAllUsers", () => {
  it("returns every account", async () => {
    expect(await resolveAllUsers()).toHaveLength(4);
  });
});

describe("expandDeliveries broadcast modes", () => {
  it("recipientAllUsers reaches everyone", async () => {
    const n = await expandDeliveries("n1", [{ channelId: "c-push", recipientAllUsers: true }] as never, {});
    expect(n).toBe(4);
  });

  it("recipientAllUsers short-circuits the narrower sources rather than unioning", async () => {
    // Belt and braces: whatever else is set, the result is still everyone —
    // and specifically not a double-counted set.
    const n = await expandDeliveries(
      "n1",
      [{ channelId: "c-push", recipientAllUsers: true, recipientUserIds: ["u-noc1"], recipientRoles: ["r-ro"] }] as never,
      {},
    );
    expect(n).toBe(4);
  });
});

// ─── Role recipients ────────────────────────────────────────────────────────
// "Notify the NOC role" routes to whoever holds that role right now, so a
// staffing change needs no automation edit. Matched by role ID, never name — a
// rename must not silently reroute an alert.
describe("resolveUsersByRoles", () => {
  it("returns every user holding the role", async () => {
    expect(emails(await resolveUsersByRoles(["r-noc"]))).toEqual(["noc1@example.com", "noc2@example.com"]);
  });

  it("unions across several roles, deduped by user", async () => {
    expect(emails(await resolveUsersByRoles(["r-noc", "r-admin"])))
      .toEqual(["admin@example.com", "noc1@example.com", "noc2@example.com"]);
  });

  it("routes to nobody for an empty or unknown role list", async () => {
    expect(await resolveUsersByRoles([])).toEqual([]);
    expect(await resolveUsersByRoles(undefined)).toEqual([]);
    expect(await resolveUsersByRoles(["r-deleted"])).toEqual([]);
  });

  it("reaches them through expandDeliveries, unioned with picked users", async () => {
    await expandDeliveries(
      "n1",
      [{ channelId: "c-push", recipientRoles: ["r-admin"], recipientUserIds: ["u-noc1"] }] as never,
      {},
    );
    expect(createdRows.map((r) => r.target).sort()).toEqual(["https://push/u-admin", "https://push/u-noc1"]);
  });

  it("does not double-count a user picked both individually and by role", async () => {
    await expandDeliveries(
      "n1",
      [{ channelId: "c-push", recipientRoles: ["r-admin"], recipientUserIds: ["u-admin"] }] as never,
      {},
    );
    expect(createdRows).toHaveLength(1);
  });
});
