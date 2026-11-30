/**
 * Pure logic behind Server Settings → Customization
 * (brandingService, rebootSettingsService). Ported from polaris's
 * branding / reboot-settings tests where they apply.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/db.js", () => ({ prisma: {} }));

const brand = await import("../../src/services/brandingService.js");
const reboot = await import("../../src/services/rebootSettingsService.js");

describe("brandingService", () => {
  it("detects PNG/JPEG/WebP by magic bytes only — never SVG/HTML", () => {
    expect(brand.detectImageMagic(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))).toBe(".png");
    expect(brand.detectImageMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(".jpg");
    expect(brand.detectImageMagic(Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "ascii"))).toBe(".webp");
    expect(brand.detectImageMagic(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).toBeNull();
    expect(brand.detectImageMagic(Buffer.from("<html>"))).toBeNull();
    expect(brand.detectImageMagic(Buffer.alloc(0))).toBeNull();
  });

  it("only our own upload names count as a custom logo", () => {
    expect(brand.hasCustomLogo("/uploads/custom-logo.png")).toBe(true);
    expect(brand.hasCustomLogo("/uploads/custom-logo.webp")).toBe(true);
    expect(brand.hasCustomLogo("")).toBe(false);
    expect(brand.hasCustomLogo("/uploads/../../etc/passwd")).toBe(false);
    expect(brand.hasCustomLogo("https://evil.example/x.png")).toBe(false);
    expect(brand.hasCustomLogo("/uploads/custom-logo.svg")).toBe(false);
  });

  it("parses the stored row with polaris semantics (blank name survives, false flags survive)", () => {
    expect(brand.parseBranding(undefined)).toEqual(brand.BRANDING_DEFAULTS);
    const b = brand.parseBranding({ appName: "", subtitle: "Ops", logoUrl: "javascript:alert(1)", logoOnSidebar: false, logoAccent: true, temperatureUnit: "F" });
    expect(b.appName).toBe("");
    expect(b.subtitle).toBe("Ops");
    expect(b.logoUrl).toBe("");          // untrusted URL dropped
    expect(b.logoOnSidebar).toBe(false);
    expect(b.logoOnLogin).toBe(true);
    expect(b.logoAccent).toBe(false);    // not supported in Charon
    expect(b.temperatureUnit).toBe("f");
  });

  it("normalizes flags, text and display name", () => {
    expect(brand.normalizeBrandingFlag(undefined, true)).toBe(true);
    expect(brand.normalizeBrandingFlag(false, true)).toBe(false);
    expect(brand.normalizeBrandingFlag("false", true)).toBe(false);
    expect(brand.normalizeBrandingFlag("0", true)).toBe(false);
    expect(brand.normalizeBrandingFlag("yes", false)).toBe(true);
    expect(brand.cleanBrandingText(undefined, "keep")).toBe("keep");
    expect(brand.cleanBrandingText("  a\nb  ", "x")).toBe("a b");
    expect(brand.cleanBrandingText("x".repeat(500), "")).toHaveLength(brand.BRANDING_TEXT_MAX);
    expect(brand.displayAppName({ appName: "  " })).toBe("Charon");
    expect(brand.logoVersionStamp(1, 2, "1.0")).toMatch(/^[0-9a-f]{12}$/);
    expect(brand.logoVersionStamp(1, 2, "1.0")).not.toBe(brand.logoVersionStamp(1, 3, "1.0"));
  });
});

describe("rebootSettingsService", () => {
  it("anything but a literal true reads as off", () => {
    expect(reboot.parseRebootSettings(undefined)).toEqual({ requireNote: false });
    expect(reboot.parseRebootSettings({ requireNote: "true" })).toEqual({ requireNote: false });
    expect(reboot.parseRebootSettings({ requireNote: true })).toEqual({ requireNote: true });
  });
});
