/**
 * tests/unit/alertBrandService.test.ts — own suite for
 * src/services/alertBrandService.ts.
 *
 * The pure layout half (renderBrandBlock / fitLogo / the token in the default
 * bodies) is pinned by alertBrandLetterhead.test.ts. This file drives the
 * delivery-time step, `buildAlertBrandBlock`, against stubbed branding and a
 * stubbed filesystem:
 *
 *  - Charon ships no logo art: with no upload the letterhead is the name and
 *    subtitle as text;
 *  - an operator's PNG/JPEG upload is the image, captioned with the name
 *    unless the name was blanked;
 *  - WebP, unreadable or dimensionless uploads drop the image, never the block;
 *  - the 60 s memo;
 *  - the token helpers, including `$` patterns in operator text.
 *
 * The module memoizes for 60 s with Date.now(), so every test moves a faked
 * clock ten minutes on before it runs.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const m = vi.hoisted(() => ({
  getBranding: vi.fn(),
  readFile: vi.fn(),
}));

vi.mock("node:fs/promises", () => ({ readFile: m.readFile }));
vi.mock("../../src/services/brandingService.js", async () => {
  const real = await vi.importActual<typeof import("../../src/services/brandingService.js")>("../../src/services/brandingService.js");
  return {
    getBranding: m.getBranding,
    displayAppName: (b: { appName?: string | null }) => (b.appName || "").trim() || "Charon",
    detectImageMagic: real.detectImageMagic,
    hasCustomLogo: real.hasCustomLogo,
  };
});

import {
  BRAND_LOGO_CID,
  brandTokensIn,
  buildAlertBrandBlock,
  substituteBrandTokens,
} from "../../src/services/alertBrandService.js";

/** A buffer imageSize can read: PNG signature + an IHDR chunk header. */
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

/** A buffer jpegSize can read: SOI + an SOF0 segment. */
function jpeg(width: number, height: number): Buffer {
  const b = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0, 0, 0, 0, 0x03, 0, 0, 0, 0, 0, 0, 0, 0]);
  b.writeUInt16BE(height, 7);
  b.writeUInt16BE(width, 9);
  return b;
}

const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(8)]);
const UPLOAD = "/uploads/custom-logo.png";

function branding(over: Record<string, unknown> = {}) {
  return { appName: "Charon", subtitle: "Zero Trust Network Access", customLogo: false, logoUrl: "", ...over };
}

let clock = Date.UTC(2026, 10, 14, 12, 0, 0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // Ten minutes on: past the 60 s memo whatever a test before it moved the clock to.
  clock += 600_000;
  vi.setSystemTime(clock);
  m.getBranding.mockReset();
  m.readFile.mockReset();
  m.readFile.mockRejectedValue(new Error("ENOENT"));
});

afterEach(() => vi.useRealTimers());

describe("buildAlertBrandBlock — default branding (no upload)", () => {
  it("prints the name and subtitle as text letterhead, with no image", async () => {
    m.getBranding.mockResolvedValue(branding());
    const b = await buildAlertBrandBlock();
    expect(b.attachment).toBeNull();
    expect(b.html).not.toContain("<img");
    expect(b.html).toContain(">Charon</div>");
    expect(b.html).toContain(">Zero Trust Network Access</div>");
    expect(b.text).toBe("Charon — Zero Trust Network Access");
    // No upload, so nothing is read from disk.
    expect(m.readFile).not.toHaveBeenCalled();
  });

  it("never reads a file for a logoUrl that is not the upload path", async () => {
    m.getBranding.mockResolvedValue(branding({ customLogo: true, logoUrl: "/uploads/../../etc/passwd" }));
    const b = await buildAlertBrandBlock();
    expect(m.readFile).not.toHaveBeenCalled();
    expect(b.attachment).toBeNull();
  });
});

describe("buildAlertBrandBlock — an operator's own logo", () => {
  it("captions the upload with the app name and the subtitle", async () => {
    m.readFile.mockResolvedValue(png(300, 60));
    m.getBranding.mockResolvedValue(branding({ customLogo: true, appName: " Acme <NOC> ", subtitle: "Plant ops", logoUrl: UPLOAD }));
    const b = await buildAlertBrandBlock();
    expect(b.html).toContain(`src="cid:${BRAND_LOGO_CID}"`);
    expect(b.html).toContain('width="150" height="30"');
    expect(b.html).toContain('alt="Acme &lt;NOC&gt;"');
    expect(b.html).toContain(">Acme &lt;NOC&gt;</div>");
    expect(b.html).toContain(">Plant ops</div>");
    expect(b.text).toBe("Acme <NOC> — Plant ops");
    expect(b.attachment).toMatchObject({ cid: BRAND_LOGO_CID, filename: "logo.png", contentType: "image/png" });
  });

  it("prints no caption when the operator blanked the name, but alt still names the sender", async () => {
    m.readFile.mockResolvedValue(jpeg(100, 20));
    m.getBranding.mockResolvedValue(branding({ customLogo: true, appName: "", subtitle: "", logoUrl: "/uploads/custom-logo.jpg" }));
    const b = await buildAlertBrandBlock();
    expect(b.html).toContain("<img");
    expect(b.html).toContain('alt="Charon"');
    expect(b.html).not.toContain("<div");
    expect(b.text).toBe("Charon");
    expect(b.attachment).toMatchObject({ filename: "logo.jpg", contentType: "image/jpeg" });
  });

  it("drops the image (keeping the text) when the upload is WebP, unreadable, or has no dimensions", async () => {
    m.getBranding.mockResolvedValue(branding({ customLogo: true, appName: "Acme", logoUrl: UPLOAD }));
    for (const read of [
      async () => WEBP,
      async () => { throw new Error("EACCES"); },
      async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ]) {
      clock += 600_000;
      vi.setSystemTime(clock);
      m.readFile.mockImplementation(read);
      const b = await buildAlertBrandBlock();
      expect(b.attachment).toBeNull();
      expect(b.html).not.toContain("<img");
      expect(b.html).toContain(">Acme</div>");
    }
  });
});

describe("buildAlertBrandBlock — every failure degrades, nothing throws", () => {
  it("sends without letterhead when branding cannot be read", async () => {
    m.getBranding.mockRejectedValue(new Error("db down"));
    await expect(buildAlertBrandBlock()).resolves.toEqual({ html: "", text: "", attachment: null });
  });

  it("is the empty block when there is no image, no name and no subtitle", async () => {
    m.getBranding.mockResolvedValue(branding({ appName: "", subtitle: "" }));
    expect(await buildAlertBrandBlock()).toEqual({ html: "", text: "", attachment: null });
  });
});

describe("buildAlertBrandBlock — the 60 s memo", () => {
  it("reads branding once inside the window and again after it", async () => {
    m.getBranding.mockResolvedValue(branding({ subtitle: "one" }));
    const a = await buildAlertBrandBlock();
    vi.setSystemTime(clock + 59_000);
    m.getBranding.mockResolvedValue(branding({ subtitle: "two" }));
    const b = await buildAlertBrandBlock();
    expect(b).toBe(a);
    expect(m.getBranding).toHaveBeenCalledTimes(1);
    vi.setSystemTime(clock + 61_000);
    const c = await buildAlertBrandBlock();
    expect(m.getBranding).toHaveBeenCalledTimes(2);
    expect(c.text).toContain("two");
  });
});

describe("brandTokensIn / substituteBrandTokens", () => {
  it("finds {brand.header} in any of the templates and skips empties", () => {
    expect([...brandTokensIn(null, undefined, "", "x {brand.header} y")]).toEqual(["brand.header"]);
    expect(brandTokensIn("{brand.footer} {brand}").size).toBe(0);
  });

  it("fills every occurrence, and an empty block removes the token", () => {
    expect(substituteBrandTokens("a{brand.header}b{brand.header}", "X")).toBe("aXbX");
    expect(substituteBrandTokens("a{brand.header}b", "")).toBe("ab");
    expect(substituteBrandTokens("", "X")).toBe("");
  });

  // Was a bug until 2026-11-14: substituteBrandTokens passes the block to String.replace as a
  // replacement STRING, so `$&` / `$'` / `` $` `` in the operator's own
  // subtitle or app name (escapeHtml leaves `$` alone) are expanded. Input:
  // body "<td>{brand.header}</td>", block "Cash $& Carry" → wrong output
  // "<td>Cash {brand.header} Carry</td>"; right output "<td>Cash $& Carry</td>".
  // The same bug was fixed in substitutePushRecipientTokens /
  // substituteEmailRecipientTokens.
  it("inserts the block literally, even when it contains $ replacement patterns", () => {
    expect(substituteBrandTokens("<td>{brand.header}</td>", "Cash $& Carry")).toBe("<td>Cash $& Carry</td>");
  });
});
