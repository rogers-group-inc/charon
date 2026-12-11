/**
 * Every page in public/ is either behind the server's protected-page gate
 * (src/app.ts `protectedPages`: a signed-out visit bounces through sign-in and
 * back, and the registered-browser gate of rule 20(b) applies) or named here
 * as public on purpose. A new page fails this test until someone decides which.
 *
 * Found missing after the notification port: /automations.html and
 * /alert-ack.html served their shell signed out and skipped the browser gate.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const appSrc = readFileSync(join(root, "src/app.ts"), "utf8");

/** Pages a signed-out browser must reach. */
const PUBLIC_PAGES = new Set([
  "/login.html",      // the sign-in itself
  "/signed-out.html", // after sign-out / idle timeout
  "/setup.html",      // first-run wizard, before any account exists
  "/device.html",     // the registration screen the browser gate sends to (rule 20(b))
]);

function protectedPages(): string[] {
  const start = appSrc.indexOf("const protectedPages = [");
  expect(start, "protectedPages list in src/app.ts").toBeGreaterThan(-1);
  const body = appSrc.slice(start, appSrc.indexOf("];", start));
  return [...body.matchAll(/"(\/[^"]*)"/g)].map((m) => m[1]);
}

describe("server-side protected pages", () => {
  const listed = new Set(protectedPages());
  const pages = readdirSync(join(root, "public")).filter((f) => f.endsWith(".html")).map((f) => "/" + f);

  it.each(pages)("%s is protected or deliberately public", (page) => {
    const isProtected = listed.has(page);
    const isPublic = PUBLIC_PAGES.has(page);
    expect(isProtected || isPublic, `${page}: add it to protectedPages in src/app.ts, or to PUBLIC_PAGES here with a reason`).toBe(true);
    expect(isProtected && isPublic, `${page} is both protected and listed public`).toBe(false);
  });

  it("protects the automations page and the alert acknowledge page (rule 22)", () => {
    expect(listed.has("/automations.html")).toBe(true);
    expect(listed.has("/alert-ack.html")).toBe(true);
  });

  it("names no page that does not exist", () => {
    for (const p of listed) {
      if (p === "/") continue;
      expect(pages, `${p} is in protectedPages but not in public/`).toContain(p);
    }
  });
});
