/**
 * tests/unit/postureChangeEvent.test.ts — ingestPosture writes
 * `endpoint.posture.changed` when (and only when) an endpoint's PostureState
 * changes: the Event the `endpoint_posture_changed` change trigger subscribes
 * to (notificationTypes CHANGE_TYPE_ACTIONS). resourceType "endpoint",
 * resourceId the endpoint, resourceName its hostname, details {from, to} —
 * the shape the notification event tail keys an alert's subject on.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

vi.mock("../../src/services/eventService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
import { eventLog, resetEventLogStub } from "./_eventLogStub.js";

import { ingestPosture } from "../../src/services/postureService.js";

const OK = { diskEncryption: true, firewall: true, antivirus: true };
const BAD = { diskEncryption: false, firewall: true, antivirus: true };

beforeEach(() => {
  resetDbStub();
  resetEventLogStub();
  stubbed(prisma.setting.findUnique).mockResolvedValue(null); // default policy
  stubbed(prisma.endpoint.update).mockResolvedValue({});
});

describe("ingestPosture — endpoint.posture.changed", () => {
  it("a change writes one Event with the endpoint as its resource and {from, to}", async () => {
    stubbed(prisma.endpoint.findUnique).mockResolvedValue({ postureState: "compliant", hostname: "laptop-7.example.com" });
    expect(await ingestPosture("e1", BAD)).toEqual({ state: "noncompliant", changed: true });
    expect(eventLog.logEvent).toHaveBeenCalledTimes(1);
    expect(eventLog.logEvent.mock.calls[0][0]).toMatchObject({
      action: "endpoint.posture.changed",
      level: "warning",
      resourceType: "endpoint",
      resourceId: "e1",
      resourceName: "laptop-7.example.com",
      details: { from: "compliant", to: "noncompliant" },
    });
  });

  it("a recovery is logged at info", async () => {
    stubbed(prisma.endpoint.findUnique).mockResolvedValue({ postureState: "noncompliant", hostname: "laptop-7.example.com" });
    await ingestPosture("e1", OK);
    expect(eventLog.logEvent.mock.calls[0][0]).toMatchObject({ level: "info", details: { from: "noncompliant", to: "compliant" } });
  });

  it("an unchanged state writes nothing — a report arrives with every heartbeat", async () => {
    stubbed(prisma.endpoint.findUnique).mockResolvedValue({ postureState: "compliant", hostname: "laptop-7.example.com" });
    expect(await ingestPosture("e1", OK)).toEqual({ state: "compliant", changed: false });
    expect(eventLog.logEvent).not.toHaveBeenCalled();
  });

  it("an unknown endpoint writes no Event", async () => {
    stubbed(prisma.endpoint.findUnique).mockResolvedValue(null);
    await ingestPosture("gone", OK);
    expect(eventLog.logEvent).not.toHaveBeenCalled();
  });
});
