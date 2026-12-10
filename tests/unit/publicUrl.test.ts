/**
 * tests/unit/publicUrl.test.ts — CHARON_PUBLIC_URL as the notification link
 * base (ported from polaris; the nginx / port / API-base helpers polaris kept
 * in the same file are not part of Charon's copy).
 */

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { publicBaseUrl } from "../../src/utils/publicUrl.js";
import { ackUrlForEmail, ackUrlForPush, notificationsPageUrl, assetPageUrl, pushDeepLinkUrl } from "../../src/utils/notificationTemplate.js";

const savedPublicUrl = process.env.CHARON_PUBLIC_URL;

beforeEach(() => {
  delete process.env.CHARON_PUBLIC_URL;
});

afterAll(() => {
  if (savedPublicUrl === undefined) delete process.env.CHARON_PUBLIC_URL;
  else process.env.CHARON_PUBLIC_URL = savedPublicUrl;
});

describe("publicBaseUrl", () => {
  it("is null when unset, empty, blank or only slashes", () => {
    expect(publicBaseUrl()).toBeNull();
    process.env.CHARON_PUBLIC_URL = "";
    expect(publicBaseUrl()).toBeNull();
    process.env.CHARON_PUBLIC_URL = "   ";
    expect(publicBaseUrl()).toBeNull();
    process.env.CHARON_PUBLIC_URL = "///";
    expect(publicBaseUrl()).toBeNull();
  });

  it("trims whitespace and EVERY trailing slash, keeping a path", () => {
    process.env.CHARON_PUBLIC_URL = "https://charon.example.com";
    expect(publicBaseUrl()).toBe("https://charon.example.com");
    process.env.CHARON_PUBLIC_URL = " https://charon.example.com// \n";
    expect(publicBaseUrl()).toBe("https://charon.example.com");
    process.env.CHARON_PUBLIC_URL = "https://charon.example.com:8443/charon/";
    expect(publicBaseUrl()).toBe("https://charon.example.com:8443/charon");
  });

  it("re-reads the variable on every call", () => {
    process.env.CHARON_PUBLIC_URL = "https://a.example.com";
    expect(publicBaseUrl()).toBe("https://a.example.com");
    process.env.CHARON_PUBLIC_URL = "https://b.example.com";
    expect(publicBaseUrl()).toBe("https://b.example.com");
  });
});

// The bug the shared normaliser closed (CQ-B042, 2026-11-06): the link
// builders stripped ONE trailing slash and no whitespace while OIDC stripped
// both, so a value that signed people in fine mailed broken links.
describe("alert links use the normalised base", () => {
  it("a stray space or doubled slash no longer breaks emailed and pushed links", () => {
    process.env.CHARON_PUBLIC_URL = "https://charon.example.com// ";
    expect(ackUrlForEmail("n1")).toBe("https://charon.example.com/alert-ack.html?id=n1");
    expect(ackUrlForPush("n1")).toBe("https://charon.example.com/alert-ack.html?id=n1");
    expect(notificationsPageUrl()).toBe("https://charon.example.com/automations.html");
    expect(assetPageUrl("a1")).toBe("https://charon.example.com/endpoints.html#endpoint=a1");
    expect(pushDeepLinkUrl("mobile")).toBe("https://charon.example.com/automations.html");
  });

  it("a blank value behaves as unset: email links null, push links relative", () => {
    process.env.CHARON_PUBLIC_URL = "  ";
    expect(ackUrlForEmail("n1")).toBeNull();
    expect(notificationsPageUrl()).toBeNull();
    expect(ackUrlForPush("n1")).toBe("/alert-ack.html?id=n1");
  });
});
