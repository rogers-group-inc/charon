import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";
import {
  agentLoginLimiter,
  adminActionLimiter,
  loginLimiter,
  passwordChangeLimiter,
  totpCodeLimiter,
  passkeyCeremonyLimiter,
  ssoEntryLimiter,
  ssoCallbackLimiter,
  entraProxyLoginLimiter,
} from "../../src/api/middleware/rateLimits.js";
import maintenanceRouter, { installerLimiter } from "../../src/api/routes/maintenance.js";
import webServerRouter from "../../src/api/routes/settings/webServer.js";
import authRouter from "../../src/api/routes/auth.js";
import authSsoRouter from "../../src/api/routes/authSso.js";
import authPasskeysRouter from "../../src/api/routes/authPasskeys.js";

/** The handler chain Express registered for METHOD PATH on a router. */
function handlersOf(router: express.Router, method: string, path: string): unknown[] {
  const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method]);
  if (!layer) throw new Error(`no ${method.toUpperCase()} ${path} on the router`);
  return layer.route.stack.map((l: any) => l.handle);
}

// Every request arrives from the same IP (supertest → loopback), so these prove
// the buckets are keyed by endpoint / operator rather than by address.
function appWith(limiter: express.RequestHandler, attach: (req: express.Request) => void) {
  const app = express();
  app.use((req, _res, next) => { attach(req); next(); });
  app.post("/", limiter, (_req, res) => { res.json({ ok: true }); });
  return app;
}

async function hit(app: express.Express, header: string, n: number) {
  const codes: number[] = [];
  for (let i = 0; i < n; i++) codes.push((await request(app).post("/").set("x-who", header)).status);
  return codes;
}

describe("agentLoginLimiter", () => {
  it("throttles one endpoint without locking out another behind the same IP", async () => {
    const app = appWith(agentLoginLimiter, (req) => { req.agent = { endpointId: String(req.headers["x-who"]) }; });
    const a = await hit(app, "ep-a", 11);
    expect(a.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(a[10]).toBe(429);
    expect((await hit(app, "ep-b", 1))[0]).toBe(200);
  });
});

describe("loginLimiter", () => {
  it("limits the login prefix but skips the forced password-change step", async () => {
    // Mounted exactly as src/app.ts mounts it: on the prefix, with no wrapper.
    const app = express();
    app.use("/api/v1/auth/login", loginLimiter);
    app.post("/api/v1/auth/login", (_req, res) => { res.json({ ok: true }); });
    app.post("/api/v1/auth/login/totp", (_req, res) => { res.json({ ok: true }); });
    app.post("/api/v1/auth/login/password-change", (_req, res) => { res.json({ ok: true }); });

    // password-change has its own limiter, so it never spends a login slot.
    for (let i = 0; i < 12; i++) {
      expect((await request(app).post("/api/v1/auth/login/password-change")).status).toBe(200);
    }
    // The other steps share one bucket: 10 allowed, the 11th is refused.
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      codes.push((await request(app).post(i % 2 ? "/api/v1/auth/login/totp" : "/api/v1/auth/login")).status);
    }
    expect(codes.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(codes[10]).toBe(429);
    expect((await request(app).post("/api/v1/auth/login/password-change")).status).toBe(200);
  });
});

describe("adminActionLimiter", () => {
  it("throttles per operator, not per shared address", async () => {
    const app = appWith(adminActionLimiter, (req) => { (req as any).session = { username: String(req.headers["x-who"]) }; });
    const alice = await hit(app, "alice", 21);
    expect(alice.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(alice[20]).toBe(429);
    expect((await hit(app, "bob", 1))[0]).toBe(200);
  });
});

// CodeQL js/missing-rate-limiting: a route move or port must not drop these.
describe("limiter attachment", () => {
  it("rate-limits the installer listing and download", () => {
    expect(handlersOf(maintenanceRouter, "get", "/agents")).toContain(installerLimiter);
    expect(handlersOf(maintenanceRouter, "get", "/agents/download/:file")).toContain(installerLimiter);
  });

  it("rate-limits the local-login source scope ahead of its permission check", () => {
    const chain = handlersOf(authRouter, "put", "/login-access");
    expect(chain[0]).toBe(adminActionLimiter);
    // The Web Server tab keeps only the read-only GET.
    expect(() => handlersOf(webServerRouter, "put", "/login-access")).toThrow();
  });

  it("rate-limits the credential-checking auth routes", () => {
    expect(handlersOf(authRouter, "put", "/password")).toContain(passwordChangeLimiter);
    expect(handlersOf(authRouter, "post", "/login/password-change")).toContain(passwordChangeLimiter);
    expect(handlersOf(authRouter, "post", "/totp/confirm")).toContain(totpCodeLimiter);
    expect(handlersOf(authRouter, "delete", "/totp")).toContain(totpCodeLimiter);
    for (const [m, p] of [["post", "/passkeys/login/options"], ["post", "/passkeys/login"], ["post", "/login/passkey"], ["post", "/passkeys/register/options"]] as const) {
      expect(handlersOf(authPasskeysRouter, m, p)).toContain(passkeyCeremonyLimiter);
    }
  });

  it("rate-limits the SSO entry and callback routes", () => {
    expect(handlersOf(authSsoRouter, "get", "/saml/login")).toContain(ssoEntryLimiter);
    expect(handlersOf(authSsoRouter, "get", "/oidc/login")).toContain(ssoEntryLimiter);
    expect(handlersOf(authSsoRouter, "post", "/saml/callback")).toContain(ssoCallbackLimiter);
    expect(handlersOf(authSsoRouter, "get", "/oidc/callback")).toContain(ssoCallbackLimiter);
    expect(handlersOf(authSsoRouter, "get", "/entra-proxy/login")).toContain(entraProxyLoginLimiter);
  });
});
