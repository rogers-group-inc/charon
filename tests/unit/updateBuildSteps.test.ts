/**
 * tests/unit/updateBuildSteps.test.ts — the in-app updater's install/build steps.
 *
 * An installed host's .env sets NODE_ENV=production, which the service hands to every
 * child it spawns; npm reads that as "omit devDependencies", and the build needs
 * typescript, prisma and the @types/* packages. And tsc reports to stdout, so a step's
 * failure must carry stdout, not only stderr.
 */

import { describe, it, expect, vi } from "vitest";
import { tmpdir } from "node:os";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

import { UPDATE_BUILD_STEPS, runUpdateStep } from "../../src/services/updateService.js";

describe("UPDATE_BUILD_STEPS", () => {
  it("installs devDependencies even under NODE_ENV=production", () => {
    const install = UPDATE_BUILD_STEPS.find(([, cmd, args]) => cmd === "npm" && args[0] === "ci");
    expect(install?.[2]).toContain("--include=dev");
  });

  it("runs install → generate → build → migrate at step indexes 2..5", () => {
    expect(UPDATE_BUILD_STEPS.map(([i, cmd, args]) => `${i} ${cmd} ${args[0]} ${args[1] ?? ""}`.trim())).toEqual([
      "2 npm ci --include=dev",
      "3 npx prisma generate",
      "4 npm run build",
      "5 npx prisma migrate",
    ]);
  });
});

describe("runUpdateStep", () => {
  const node = process.execPath;

  it("resolves when the command exits 0", async () => {
    await expect(runUpdateStep(node, ["-e", "process.exit(0)"], 30_000, tmpdir())).resolves.toBeUndefined();
  });

  it("puts stdout in the error when a step fails (tsc reports there)", async () => {
    const script = "console.log('src/x.ts(1,1): error TS7016: Could not find a declaration file'); process.exit(2)";
    await expect(runUpdateStep(node, ["-e", script], 30_000, tmpdir())).rejects.toThrow(/exited 2: .*TS7016/);
  });

  it("still carries stderr", async () => {
    await expect(runUpdateStep(node, ["-e", "console.error('boom'); process.exit(1)"], 30_000, tmpdir())).rejects.toThrow(/exited 1: boom/);
  });

  it("says 'no output' when the step printed nothing", async () => {
    await expect(runUpdateStep(node, ["-e", "process.exit(3)"], 30_000, tmpdir())).rejects.toThrow(/exited 3: no output/);
  });
});
