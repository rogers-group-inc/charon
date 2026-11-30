/**
 * tests/helpers/tlsFixtures.ts — two throwaway self-signed TLS certificates
 * for the pinning tests, minted in memory once per test process.
 *
 * Polaris commits these as tests/fixtures/tls-pin-{a,b}.{pem,key}. Charon is a
 * public repo and gitignores *.pem / *.key, so no private key — not even a
 * test one — is ever committed: the pair is generated at run time instead.
 */

import { generate } from "selfsigned";

export interface TlsFixture {
  cert: string;
  key: string;
}

// selfsigned >= 5 generates via WebCrypto and is async; validity defaults to 365 days.
async function mint(cn: string): Promise<TlsFixture> {
  const pems = await generate([{ name: "commonName", value: cn }], {
    keySize: 2048,
    algorithm: "sha256",
  });
  return { cert: pems.cert, key: pems.private };
}

// Top-level await keeps the exports plain values, so callers stay synchronous.
const [a, b] = await Promise.all([mint("charon-tls-pin-test-a"), mint("charon-tls-pin-test-b")]);

/** Certificate A: the one a test pins first. */
export const tlsPinA: TlsFixture = a;
/** Certificate B: a DIFFERENT certificate for the same host — the "changed" one. */
export const tlsPinB: TlsFixture = b;
