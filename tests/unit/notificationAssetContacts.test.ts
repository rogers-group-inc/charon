/**
 * tests/unit/notificationAssetContacts.test.ts — recipientAssetContacts
 * routing (rule 22(l)): a notify action flagged with it also emails the
 * address-book contacts RESPONSIBLE for the triggering endpoint.
 *
 * Ported from polaris. The addresses are resolved by the CALLER
 * (automationActionService, from contactService) and handed to
 * expandDeliveries as assetContactEmails — contactService imports
 * notificationRecipientService for listRecipientUsers, so the expander
 * fetching contacts itself would close an import cycle. These tests pin the
 * expander's half of that contract.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
import { expandDeliveries, bumpRecipientIndex } from "../../src/services/notificationRecipientService.js";
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

const channels = [
  { id: "c-mail", type: "smtp", enabled: true },
  { id: "c-push", type: "web_push", enabled: true },
];
const written = (): Array<Record<string, any>> =>
  stubbed(prisma.notificationDelivery.createMany).mock.calls.flatMap((c) => c[0].data);

const targets = (t: Record<string, unknown>) => [{ channelId: "c-mail", ...t }] as never;

beforeEach(() => {
  resetDbStub();
  bumpRecipientIndex();
  stubbed(prisma.user.findMany).mockImplementation(async () => [
    {
      id: "u1", email: "user@example.test", displayName: "U", roleId: "r-noc", notificationPreference: null,
      role: { permissions: { alerts: "write" } },
    },
  ]);
  stubbed(prisma.notificationChannel.findMany).mockImplementation(async ({ where }: any) =>
    channels.filter((c) => where.id.in.includes(c.id)));
  stubbed(prisma.pushSubscription.findMany).mockResolvedValue([]);
  stubbed(prisma.notificationDelivery.createMany).mockImplementation(async ({ data }: any) => ({ count: data.length }));
});

describe("recipientAssetContacts routing", () => {
  it("emails the contacts responsible for the triggering endpoint", async () => {
    const n = await expandDeliveries("n1", targets({ recipientAssetContacts: true }), {
      assetContactEmails: ["owner@example.test"],
    });
    expect(n).toBe(1);
    expect(written()[0]).toMatchObject({ transport: "email", target: "owner@example.test" });
  });

  it("does nothing when the action did not opt in", async () => {
    // The addresses being available must not be enough — the flag is the opt-in.
    const n = await expandDeliveries("n1", targets({ recipientUserIds: ["u1"] }), {
      assetContactEmails: ["owner@example.test"],
    });
    expect(n).toBe(1);
    expect(written().map((r) => r.target)).toEqual(["user@example.test"]);
  });

  it("is a no-op when the endpoint has no contacts", async () => {
    const n = await expandDeliveries("n1", targets({ recipientAssetContacts: true }), {
      assetContactEmails: [],
    });
    expect(n).toBe(0);
    expect(written()).toHaveLength(0);
  });

  it("unions with the other recipient sources rather than replacing them", async () => {
    await expandDeliveries("n1", targets({ recipientUserIds: ["u1"], recipientAssetContacts: true }), {
      assetContactEmails: ["owner@example.test"],
    });
    expect(written().map((r) => r.target).sort()).toEqual(["owner@example.test", "user@example.test"]);
  });

  it("dedupes a contact address that is also a user's address", async () => {
    await expandDeliveries("n1", targets({ recipientUserIds: ["u1"], recipientAssetContacts: true }), {
      assetContactEmails: ["USER@example.test"],
    });
    expect(written()).toHaveLength(1);
    expect(written()[0]).toMatchObject({ target: "user@example.test" });
  });

  it("normalizes case so the address matches what the server stored", async () => {
    await expandDeliveries("n1", targets({ recipientAssetContacts: true }), {
      assetContactEmails: ["  Owner@Example.TEST "],
    });
    expect(written()[0]).toMatchObject({ target: "owner@example.test" });
  });

  it("folds contacts into the To list of a COMPOSED email", async () => {
    await expandDeliveries("n1", targets({ recipientUserIds: ["u1"], recipientAssetContacts: true }), {
      assetContactEmails: ["owner@example.test"],
      composedEmail: { subject: "S", text: "T" },
    });
    expect(written()).toHaveLength(1);
    const meta = written()[0].meta as { composed: boolean; to: string[] };
    expect(meta.composed).toBe(true);
    expect(meta.to.sort()).toEqual(["owner@example.test", "user@example.test"]);
  });

  it("is ignored on a push channel — a contact is an address, not an account", async () => {
    const n = await expandDeliveries(
      "n1",
      [{ channelId: "c-push", recipientAssetContacts: true }] as never,
      { assetContactEmails: ["owner@example.test"] },
    );
    expect(n).toBe(0);
    expect(written()).toHaveLength(0);
  });
});
