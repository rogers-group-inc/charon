/**
 * tests/unit/agentDeployMaintenanceHold.test.ts
 *
 * Which push-deployment operations hold the endpoint in maintenance, and which
 * deliberately do not (business rule 22(k); ported from polaris's
 * agentInstallMaintenanceHold test, polaris rule 80).
 *
 * The operations that stop a RUNNING agent — upgrade, reinstall, uninstall —
 * cause the disconnect they would otherwise page about, so they hold the
 * endpoint for the duration. A retry of a failed install takes no hold: there
 * is no agent to disconnect, and suppressing alerts there would silence a host
 * that is still telling the truth about itself.
 *
 * The hold is taken in the SYNCHRONOUS half, before the background runner is
 * scheduled: the runner stops the service within seconds, and a hold that
 * lands after it has done so has missed the event it exists to catch.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../src/db.js", () => import("./_dbStub.js"));
import { prisma } from "../../src/db.js";
import { resetDbStub, stubbed } from "./_dbStub.js";

const h = vi.hoisted(() => ({
  openMaintenanceHolds:   vi.fn(async (_hold: unknown) => 1),
  releaseMaintenanceHold: vi.fn(async () => true),
}));
vi.mock("../../src/services/maintenanceScheduleService.js", () => ({
  openMaintenanceHolds:   h.openMaintenanceHolds,
  releaseMaintenanceHold: h.releaseMaintenanceHold,
}));
vi.mock("../../src/services/eventService.js", (orig) => import("./_eventLogStub.js").then((s) => s.withEventLogStubs(orig)));
import { resetEventLogStub } from "./_eventLogStub.js";

import { retryDeployment, startUpgrade, startUninstall } from "../../src/services/agentDeployService.js";

const ROW = (status: string, endpointId: string | null = "ep-1") => ({
  id: "dep-1", host: "host-01.example.test", status, endpointId, transport: "ssh", osPlatform: "linux",
  credentialId: "cred-1", invitationCodeId: null,
});

/** The synchronous half reads the row once; the runner's own read finds none and bails. */
function row(status: string, endpointId: string | null = "ep-1") {
  stubbed(prisma.agentDeployment.findUnique).mockResolvedValueOnce(ROW(status, endpointId) as never);
}

const heldKinds = () => h.openMaintenanceHolds.mock.calls.map((c) => (c[0] as { kind: string }).kind);

beforeEach(() => {
  resetDbStub();
  resetEventLogStub();
  vi.clearAllMocks();
  h.openMaintenanceHolds.mockImplementation(async () => 1);
});

describe("push-deployment operations and the maintenance hold", () => {
  it("holds for an uninstall", async () => {
    row("active");
    await startUninstall("dep-1", "alice");
    expect(heldKinds()).toEqual(["agent-uninstall"]);
    expect(h.openMaintenanceHolds).toHaveBeenCalledWith({ assetIds: ["ep-1"], kind: "agent-uninstall", actor: "alice" });
  });

  it("holds for an upgrade", async () => {
    row("active");
    await startUpgrade("dep-1", "alice");
    expect(heldKinds()).toEqual(["agent-upgrade"]);
  });

  it("holds for a reinstall over a working agent", async () => {
    row("active");
    await retryDeployment("dep-1", "alice");
    expect(heldKinds()).toEqual(["agent-reinstall"]);
  });

  it("does NOT hold for a retry of a failed install", async () => {
    row("failed");
    await retryDeployment("dep-1", "alice");
    expect(h.openMaintenanceHolds).not.toHaveBeenCalled();
  });

  it("does NOT hold when the deployment has no endpoint yet", async () => {
    row("active", null);
    await startUninstall("dep-1", "alice");
    expect(h.openMaintenanceHolds).not.toHaveBeenCalled();
  });

  it("takes the hold before the background runner is scheduled", async () => {
    let heldBeforeReturn = false;
    h.openMaintenanceHolds.mockImplementation(async () => { heldBeforeReturn = true; return 1; });
    row("active");
    await startUninstall("dep-1", "alice");
    expect(heldBeforeReturn).toBe(true);
  });

  it("carries on when the hold cannot be taken", async () => {
    // A hold is an improvement to an operation, never a precondition for one.
    h.openMaintenanceHolds.mockRejectedValue(new Error("db down"));
    row("active");
    await expect(startUninstall("dep-1", "alice")).resolves.toBeUndefined();
    expect(prisma.agentDeployment.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "uninstalling", lastError: null } }));
  });
});
