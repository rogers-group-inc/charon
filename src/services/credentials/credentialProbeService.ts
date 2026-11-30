/**
 * src/services/credentials/credentialProbeService.ts — the one-shot probes
 * behind Server Settings → Credentials (Test Connection). Ported from polaris
 * src/services/monitoringService.ts (probeCredentialAgainstHost, probeWinRm /
 * probeSsh / probeRestApiCredential) — the transport code is verbatim apart
 * from:
 *
 *   - only the credential types an agent-based Charon stores: WinRM and SSH
 *     (agent push deployment) and REST API. polaris's SNMP / HTTP-check
 *     probes and the MIB walk are not ported — Charon polls no devices;
 *   - trust-on-first-use pinning (SSH host keys, and the TLS certificate of
 *     any HTTPS endpoint a secret is sent to without a CA check) uses the
 *     shared SshHostKey / TlsCertPin stores, as in polaris. A mismatch refuses
 *     BEFORE any secret is written and logs a warning Event; re-trusting a
 *     legitimately re-keyed host is done under Server Settings → Web Server →
 *     Pinned server identities.
 */

import { performance } from "node:perf_hooks";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { Client as SshClient } from "ssh2";
import { bareHost, urlHost } from "../../utils/cidr.js";
import { buildHostVerifier } from "../../utils/remoteExec.js";
import { pinnedAgentFor } from "../../utils/pinnedTlsAgent.js";
import type { CredentialType } from "./credentialService.js";

export interface ProbeResult {
  success: boolean;
  /** Wall-clock duration of the probe, rounded to integer ms. */
  responseTimeMs: number;
  /** Short human-readable reason on failure. */
  error?: string;
}

/** polaris HARDCODED_FLOOR.probeTimeoutMs — the operator-driven test default. */
export const PROBE_TIMEOUT_MS = 5000;

function finish(startedAt: number, success: boolean, error?: string): ProbeResult {
  const r: ProbeResult = { success, responseTimeMs: Math.max(0, Math.round(performance.now() - startedAt)) };
  if (!success) r.error = error || "Probe failed";
  return r;
}

function toPositiveInt(v: unknown, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

// Trust-on-first-use pins: the shared SshHostKey / TlsCertPin stores, via
// utils/remoteExec.ts → buildHostVerifier() and utils/pinnedTlsAgent.ts → pinnedAgentFor().

// ─── WinRM / SSH / REST API ──────────────────────────────────────────────────

async function probeWinRm(host: string, config: Record<string, unknown>, start: number, timeoutMs: number): Promise<ProbeResult> {
  const useHttps = config.useHttps !== false;
  const port = toPositiveInt(config.port, useHttps ? 5986 : 5985);
  const username = String(config.username || "");
  const password = String(config.password || "");
  if (!username || !password) return finish(start, false, "WinRM credential incomplete");

  // Minimal WS-Management Identify request — exercises authentication
  // without needing a configured shell/runspace.
  const body =
    `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" ` +
    `xmlns:wsmid="http://schemas.dmtf.org/wbem/wsman/identity/1/wsmanidentity.xsd">` +
    `<s:Header/><s:Body><wsmid:Identify/></s:Body></s:Envelope>`;

  const url = new URL(`${useHttps ? "https" : "http"}://${urlHost(host)}:${port}/wsman`);
  const auth = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");

  return await new Promise<ProbeResult>((resolve) => {
    let resolved = false;
    const finishOnce = (r: ProbeResult) => {
      if (resolved) return;
      resolved = true;
      resolve(r);
    };
    const reqFn = useHttps ? httpsRequest : httpRequest;
    const req = reqFn({
      hostname: bareHost(url.hostname),
      port: Number(url.port),
      path: url.pathname,
      method: "POST",
      headers: {
        "Authorization":  auth,
        "Content-Type":   "application/soap+xml;charset=UTF-8",
        "Content-Length": Buffer.byteLength(body).toString(),
      },
      // verifyTls: true checks the CA chain; otherwise the certificate is
      // pinned on first use and checked before the Authorization header is
      // written (polaris business rule 113).
      rejectUnauthorized: config.verifyTls === true,
      ...(useHttps && config.verifyTls !== true ? { agent: pinnedAgentFor(bareHost(url.hostname), Number(url.port)) } : {}),
      timeout: timeoutMs,
    } as any, (res) => {
      res.on("data", () => {});
      res.on("end", () => {
        if (res.statusCode === 200) return finishOnce(finish(start, true));
        if (res.statusCode === 401) return finishOnce(finish(start, false, "WinRM authentication failed"));
        finishOnce(finish(start, false, `WinRM HTTP ${res.statusCode}`));
      });
    });
    req.on("timeout", () => { try { req.destroy(); } catch { /* ignore */ } finishOnce(finish(start, false, "WinRM timed out")); });
    req.on("error", (err) => finishOnce(finish(start, false, err.message || "WinRM error")));
    req.write(body);
    req.end();
  });
}

async function probeSsh(host: string, config: Record<string, unknown>, start: number, timeoutMs: number): Promise<ProbeResult> {
  const port = toPositiveInt(config.port, 22);
  const username = String(config.username || "");
  const password = typeof config.password === "string" ? config.password : "";
  const privateKey = typeof config.privateKey === "string" ? config.privateKey : "";
  const passphrase = typeof config.passphrase === "string" ? config.passphrase : "";
  if (!username || (!password && !privateKey)) return finish(start, false, "SSH credential incomplete");

  return await new Promise<ProbeResult>((resolve) => {
    let resolved = false;
    const client = new SshClient();
    const finishOnce = (r: ProbeResult) => {
      if (resolved) return;
      resolved = true;
      try { client.end(); } catch { /* ignore */ }
      resolve(r);
    };
    const timer = setTimeout(() => finishOnce(finish(start, false, "SSH timed out")), timeoutMs);
    client.on("ready", () => {
      clearTimeout(timer);
      finishOnce(finish(start, true));
    });
    client.on("error", (err) => {
      clearTimeout(timer);
      finishOnce(finish(start, false, err.message || "SSH error"));
    });
    try {
      const opts: any = { host, port, username, readyTimeout: timeoutMs };
      if (privateKey) {
        opts.privateKey = privateKey;
        if (passphrase) opts.passphrase = passphrase;
      } else {
        opts.password = password;
      }
      const verifier = buildHostVerifier(host, port, config);
      if (verifier) opts.hostVerifier = verifier;
      client.connect(opts);
    } catch (err: any) {
      clearTimeout(timer);
      finishOnce(finish(start, false, err?.message || "SSH connect failed"));
    }
  });
}

/**
 * REST API credential test — HTTPS GET to the credential's baseUrl with
 * `Authorization: Bearer <apiToken>`; 200/204 = success, 401/403 named as an
 * auth failure (the URL is reachable, the token is wrong).
 */
async function probeRestApiCredential(config: Record<string, unknown>, start: number, timeoutMs: number): Promise<ProbeResult> {
  const baseUrl = String(config.baseUrl || "");
  const apiToken = String(config.apiToken || "");
  const verifyTls = config.verifyTls === true;
  if (!baseUrl) return finish(start, false, "REST API credential is missing baseUrl");
  if (!apiToken) return finish(start, false, "REST API credential is missing apiToken");
  let url: URL;
  try { url = new URL(baseUrl); }
  catch { return finish(start, false, "REST API baseUrl is not a valid URL"); }
  const isHttps = url.protocol === "https:";
  const reqFn = isHttps ? httpsRequest : httpRequest;
  const restPort = url.port ? Number(url.port) : (isHttps ? 443 : 80);
  return await new Promise<ProbeResult>((resolve) => {
    let resolved = false;
    const finishOnce = (r: ProbeResult) => {
      if (resolved) return;
      resolved = true;
      resolve(r);
    };
    const req = reqFn({
      hostname: bareHost(url.hostname),
      port:     restPort,
      path:     url.pathname + (url.search || ""),
      method:   "GET",
      headers:  { "Authorization": "Bearer " + apiToken, "Accept": "application/json,*/*" },
      rejectUnauthorized: !!verifyTls,
      ...(isHttps && !verifyTls ? { agent: pinnedAgentFor(bareHost(url.hostname), restPort) } : {}),
      timeout:  timeoutMs,
    } as any, (res) => {
      res.on("data", () => {});
      res.on("end", () => {
        const code = res.statusCode || 0;
        if (code === 200 || code === 204) return finishOnce(finish(start, true));
        if (code === 401 || code === 403) return finishOnce(finish(start, false, "REST API authentication failed (HTTP " + code + ")"));
        if (code === 0)                   return finishOnce(finish(start, false, "REST API request returned no status"));
        finishOnce(finish(start, false, "REST API HTTP " + code));
      });
    });
    req.on("timeout", () => { try { req.destroy(); } catch { /* ignore */ } finishOnce(finish(start, false, "REST API timed out")); });
    req.on("error",   (err) => finishOnce(finish(start, false, err.message || "REST API error")));
    req.end();
  });
}

/**
 * Run a one-shot probe against `host` with the given credential type +
 * config, writing nothing but trust-on-first-use pins.
 */
export async function probeCredentialAgainstHost(
  host: string,
  type: CredentialType,
  config: Record<string, unknown>,
): Promise<ProbeResult> {
  const start = performance.now();
  if (!host && type !== "restapi") return finish(start, false, "Host is required");
  const timeoutMs = PROBE_TIMEOUT_MS;
  try {
    if (type === "winrm")   return await probeWinRm(host, config, start, timeoutMs);
    if (type === "ssh")     return await probeSsh(host, config, start, timeoutMs);
    if (type === "restapi") return await probeRestApiCredential(config, start, timeoutMs);
    return finish(start, false, `Unsupported credential type "${String(type)}"`);
  } catch (err: any) {
    return finish(start, false, err?.message || "Probe failed");
  }
}
