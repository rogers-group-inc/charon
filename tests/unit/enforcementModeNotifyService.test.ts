/**
 * tests/unit/enforcementModeNotifyService.test.ts — an enforcement-mode change
 * with its email (business rule 23): the policy is applied BEFORE the write
 * (a refusal writes nothing), a no-op writes and emails nothing, the write is
 * the existing setter's, unchanged, and a failed email is a warning Event that
 * never undoes the change. Also the mailer seam the browser-registration
 * emails go through (rule 20).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  class FakeAppError extends Error {
    httpStatus: number;
    constructor(status: number, msg: string) { super(msg); this.httpStatus = status; }
  }
  return {
    FakeAppError,
    integ: null as null | Record<string, unknown>,
    ep: null as null | Record<string, unknown>,
    calls: [] as string[],
    refuse: false,
    prepared: { notifyEmails: ["alice@example.com"], notifyRecipients: null, notifyChannelIds: [] } as Record<string, unknown>,
    deliverError: null as string | null,
    rendered: [] as Array<{ subject: string; text: string }>,
    events: [] as Array<Record<string, unknown>>,
  };
});

vi.mock("../../src/utils/errors.js", () => ({ AppError: h.FakeAppError }));
vi.mock("../../src/db.js", () => ({
  prisma: {
    integration: { findUnique: vi.fn(async () => h.integ) },
    endpoint: { findUnique: vi.fn(async () => h.ep) },
  },
}));
vi.mock("../../src/services/fortinetEnforcementService.js", () => ({
  setEnforcementMode: vi.fn(async (id: string, mode: string, actor?: string) => { h.calls.push(`write integration ${id} ${mode} ${actor}`); }),
}));
vi.mock("../../src/services/hostEnforcementService.js", () => ({
  setHostEnforcementMode: vi.fn(async (id: string, mode: string, actor?: string) => {
    h.calls.push(`write host ${id} ${mode} ${actor}`);
    return { id, hostEnforcementMode: mode, changed: true };
  }),
}));
vi.mock("../../src/services/eventService.js", () => ({ logEvent: vi.fn(async (e: Record<string, unknown>) => { h.events.push(e); }) }));
vi.mock("../../src/services/operationNotifyService.js", () => ({
  prepareModeChangeNotify: vi.fn(async (spec: unknown) => {
    h.calls.push(`prepare ${spec ? "spec" : "none"}`);
    if (h.refuse) throw new h.FakeAppError(400, "This install requires an email notification");
    return h.prepared;
  }),
  targetFor: vi.fn(async (p: any) => ({ to: p.notifyEmails, cc: [], bcc: [], channelIds: [] })),
  deliverOperationEmail: vi.fn(async (target: any, render: (z: string) => { subject: string; text: string }) => {
    h.calls.push(`send ${target.to.join(",")}`);
    h.rendered.push(render("UTC"));
    return h.deliverError;
  }),
  emailDeliveryAvailable: vi.fn(async () => true),
}));

import { changeHostEnforcementMode, changeIntegrationEnforcementMode } from "../../src/services/enforcementModeNotifyService.js";
import { deliverDeviceRegistrationEmail, deviceEmailDeliveryAvailable } from "../../src/services/deviceRegistrationMailer.js";

beforeEach(() => {
  h.integ = { id: "i1", name: "Edge FW", type: "fortigate", enforcementMode: "dry_run" };
  h.ep = { id: "e1", hostname: "web-01", osPlatform: "linux", status: "online", hostEnforcementMode: "monitor" };
  h.calls = [];
  h.refuse = false;
  h.prepared = { notifyEmails: ["alice@example.com"], notifyRecipients: null, notifyChannelIds: [] };
  h.deliverError = null;
  h.rendered = [];
  h.events = [];
  delete process.env.CHARON_PUBLIC_URL;
});

describe("integration enforcement mode", () => {
  it("prepares the notification, THEN writes, THEN emails", async () => {
    process.env.CHARON_PUBLIC_URL = "https://charon.example.com/";
    const r = await changeIntegrationEnforcementMode("i1", "enforce", { to: { recipientUserIds: ["u1"] }, channelIds: [] }, "admin");
    await r.email;
    expect(h.calls).toEqual(["prepare spec", "write integration i1 enforce admin", "send alice@example.com"]);
    expect(r).toMatchObject({ mode: "enforce", changed: true, notified: ["alice@example.com"] });
    expect(h.rendered[0].subject).toBe("Charon: enforcement for Edge FW is now LIVE");
    expect(h.rendered[0].text).toContain("Open: https://charon.example.com/integrations.html");
  });

  it("a policy refusal writes nothing", async () => {
    h.refuse = true;
    await expect(changeIntegrationEnforcementMode("i1", "enforce", null, "admin")).rejects.toMatchObject({ httpStatus: 400 });
    expect(h.calls).toEqual(["prepare none"]);
  });

  it("no change: nothing written, nobody emailed, the policy not consulted", async () => {
    const r = await changeIntegrationEnforcementMode("i1", "dry_run", null, "admin");
    expect(r).toMatchObject({ changed: false, email: null });
    expect(h.calls).toEqual([]);
  });

  it("an unknown integration is 404", async () => {
    h.integ = null;
    await expect(changeIntegrationEnforcementMode("nope", "enforce", null, "admin")).rejects.toMatchObject({ httpStatus: 404 });
  });

  it("no recipients (policy off): written, nobody emailed", async () => {
    h.prepared = { notifyEmails: [], notifyRecipients: null, notifyChannelIds: [] };
    const r = await changeIntegrationEnforcementMode("i1", "enforce", null, "admin");
    expect(r.email).toBeNull();
    expect(h.calls).toEqual(["prepare none", "write integration i1 enforce admin"]);
  });

  it("a failed send is a warning Event and leaves the change in place", async () => {
    h.deliverError = "SMTP 550";
    const r = await changeIntegrationEnforcementMode("i1", "enforce", null, "admin");
    expect(await r.email).toBe("SMTP 550");
    expect(h.calls).toContain("write integration i1 enforce admin");
    expect(h.events).toEqual([expect.objectContaining({ action: "enforcement.mode.email_failed", level: "warning", resourceId: "i1" })]);
  });
});

describe("host enforcement mode", () => {
  it("prepares, writes through the setter, emails with a deep link", async () => {
    process.env.CHARON_PUBLIC_URL = "https://charon.example.com";
    const r = await changeHostEnforcementMode("e1", "enforce", null, "admin");
    await r.email;
    expect(h.calls).toEqual(["prepare none", "write host e1 enforce admin", "send alice@example.com"]);
    expect(h.rendered[0].text).toContain("https://charon.example.com/endpoints.html?id=e1");
  });

  it("revoked is 409 and a refusal writes nothing", async () => {
    h.ep = { ...h.ep!, status: "revoked" };
    await expect(changeHostEnforcementMode("e1", "enforce", null, "admin")).rejects.toMatchObject({ httpStatus: 409 });
    h.ep = { ...h.ep!, status: "online" };
    h.refuse = true;
    await expect(changeHostEnforcementMode("e1", "enforce", null, "admin")).rejects.toMatchObject({ httpStatus: 400 });
    expect(h.calls).toEqual(["prepare none"]);
  });

  it("a failed send is a host_enforcement warning Event", async () => {
    h.deliverError = "boom";
    const r = await changeHostEnforcementMode("e1", "monitor" === h.ep!.hostEnforcementMode ? "enforce" : "monitor", null, "admin");
    await r.email;
    expect(h.events[0]).toMatchObject({ action: "host_enforcement.mode.email_failed", resourceType: "endpoint" });
  });
});

describe("the browser-registration mailer (rule 20)", () => {
  it("delivers through deliverOperationEmail on the default channel, one To list, no Cc / Bcc", async () => {
    expect(await deviceEmailDeliveryAvailable()).toBe(true);
    const err = await deliverDeviceRegistrationEmail({ to: ["a@example.com", "b@example.com"] }, () => ({ subject: "s", text: "t", html: "h" }));
    expect(err).toBeNull();
    expect(h.calls).toEqual(["send a@example.com,b@example.com"]);
  });
});
