/**
 * src/services/osUserBindingService.ts — Bind a user from the agent's report
 * of who is signed in to the operating system.
 *
 * Off by default. Setting `agent.userBinding` = { mode: "login" | "os-user" }:
 *
 *   login    (default) only `charon-agent login` binds a user.
 *   os-user  additionally, when exactly ONE person the directory knows is
 *            signed in to the host, bind them without a login.
 *
 * This is weaker than a login and is treated that way:
 *   - It is the DEVICE asserting who its user is. Anyone with administrator
 *     rights on an enrolled endpoint can make it assert any name — so it is
 *     opt-in, and it only ever resolves to an account already mirrored in
 *     DirectoryObject (a made-up name binds nothing).
 *   - It never displaces a login binding, and never clears one
 *     (verificationService enforces both with conditional writes).
 *   - Ambiguity binds nobody: two directory users signed in at once (a
 *     terminal server, a jump host) leaves the endpoint unbound rather than
 *     picking one.
 *
 * Scale: the heartbeat carries the session list every minute for every
 * endpoint. The directory lookup runs only when the reported list CHANGED
 * (it is stored on the Endpoint), so a steady fleet costs no extra queries.
 */

import { prisma } from "../db.js";
import { createSettingStore } from "./settingsStore.js";
import { bindOsUser, clearBinding } from "./verificationService.js";
import { logEvent } from "./eventService.js";

export type UserBindingMode = "login" | "os-user";

export interface UserBindingSettings {
  mode: UserBindingMode;
}

export interface OsUser {
  name: string;
  domain?: string;
}

export const USER_BINDING_SETTING_KEY = "agent.userBinding";
/** The agent caps its report at 32; anything longer is not from our agent. */
export const MAX_OS_USERS = 32;

export function parseUserBindingSettings(raw: unknown): UserBindingSettings {
  const mode = (raw as { mode?: unknown } | null | undefined)?.mode;
  return { mode: mode === "os-user" ? "os-user" : "login" };
}

const store = createSettingStore<UserBindingSettings>({ key: USER_BINDING_SETTING_KEY, ttlMs: 30_000, parse: parseUserBindingSettings });

/** A read failure answers the strict default: an outage never widens trust. */
export async function getUserBindingSettings(): Promise<UserBindingSettings> {
  try {
    return await store.get();
  } catch {
    return { mode: "login" };
  }
}

export async function updateUserBindingSettings(input: { mode: UserBindingMode }, actor?: string): Promise<UserBindingSettings> {
  const next = parseUserBindingSettings(input);
  const prev = await getUserBindingSettings();
  const saved = await store.save(next);
  if (prev.mode !== saved.mode) {
    await logEvent({
      action: "agent.user_binding.mode_changed",
      level: saved.mode === "os-user" ? "warning" : "info",
      resourceType: "setting",
      resourceName: USER_BINDING_SETTING_KEY,
      actor,
      message: saved.mode === "os-user"
        ? "Agent user binding now trusts the OS-reported user (a device assertion, weaker than a login)"
        : "Agent user binding now requires a login",
    });
  }
  return saved;
}

/** Drop the settings cache (tests). */
export function invalidateUserBindingSettings(): void {
  store.invalidate();
}

/** Trim, drop empties and duplicates, cap, and sort — a stable form to store and compare. */
export function normalizeOsUsers(raw: readonly OsUser[]): OsUser[] {
  const seen = new Set<string>();
  const out: OsUser[] = [];
  for (const u of raw) {
    const name = typeof u?.name === "string" ? u.name.trim().slice(0, 256) : "";
    const domain = typeof u?.domain === "string" ? u.domain.trim().slice(0, 256) : "";
    if (!name) continue;
    const key = `${domain.toLowerCase()}\\${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(domain ? { name, domain } : { name });
  }
  out.sort((a, b) => `${a.domain ?? ""}\\${a.name}`.toLowerCase().localeCompare(`${b.domain ?? ""}\\${b.name}`.toLowerCase()));
  return out.slice(0, MAX_OS_USERS);
}

/**
 * The spellings one OS session might match a directory `identifier` under.
 * Directory identifiers are a UPN ("alice@corp.example") or a sAMAccountName
 * ("alice"), depending on the integration. A bare name is only tried when the
 * session carries NO domain: "alice" on a local account must not be mistaken
 * for the directory's alice.
 */
export function identifierCandidates(u: OsUser): string[] {
  const name = u.name.toLowerCase();
  const domain = (u.domain ?? "").toLowerCase();
  if (!domain) return name.includes("@") ? [name] : [];
  // "CORP\alice" gives the NetBIOS domain, which is not the UPN suffix — the
  // UPN form is only certain when the OS reported a DNS-style domain.
  return domain.includes(".") ? [`${name}@${domain}`, name] : [name];
}

/**
 * Apply a heartbeat's OS-session report. Returns true when the endpoint's
 * binding changed (the caller reconciles its tags).
 */
export async function applyOsUsers(endpointId: string, reported: readonly OsUser[]): Promise<boolean> {
  const next = normalizeOsUsers(reported);
  const ep = await prisma.endpoint.findUnique({ where: { id: endpointId }, select: { osUsers: true, boundVia: true, boundUserKey: true } });
  if (!ep) return false;

  const settings = await getUserBindingSettings();
  const unchanged = JSON.stringify(ep.osUsers ?? []) === JSON.stringify(next);
  if (!unchanged) await prisma.endpoint.update({ where: { id: endpointId }, data: { osUsers: next as object[] } });

  if (settings.mode !== "os-user") {
    // Turned off: an os-user binding made earlier must not linger.
    return ep.boundVia === "os-user" ? clearBinding(endpointId, "os-user") : false;
  }
  // A login outranks the report, and an unchanged report on an already
  // resolved endpoint has nothing new to say. (An os-user endpoint whose
  // report is unchanged still holds the right user.)
  if (ep.boundVia === "login") return false;
  if (unchanged && ep.boundVia === "os-user") return false;
  if (unchanged && ep.boundVia === null && next.length === 0) return false;

  const match = await resolveSingleDirectoryUser(next);
  if (!match) return clearBinding(endpointId, "os-user");
  if (ep.boundVia === "os-user" && ep.boundUserKey === match.userKey) return false;
  return bindOsUser(endpointId, match);
}

/** Exactly one directory user among the sessions, or null (none, or ambiguous). */
async function resolveSingleDirectoryUser(users: readonly OsUser[]): Promise<{ userKey: string; userName: string } | null> {
  const candidates = [...new Set(users.flatMap(identifierCandidates))];
  if (!candidates.length) return null;
  const rows = await prisma.directoryObject.findMany({
    where: { kind: "user", OR: candidates.map((c) => ({ identifier: { equals: c, mode: "insensitive" as const } })) },
    select: { identifier: true, name: true },
    take: 10,
  });
  // Distinct PEOPLE, not rows: the same account mirrored by two integrations
  // is one person.
  const people = new Map<string, { userKey: string; userName: string }>();
  for (const r of rows) {
    if (!r.identifier) continue;
    people.set(r.identifier.toLowerCase(), { userKey: r.identifier, userName: r.name });
  }
  // A UPN and a sAMAccountName for the same session can both match (two
  // integrations spelling one person differently). Per-session, prefer the
  // first candidate that matched; across sessions, more than one is ambiguous.
  const perSession = new Set<string>();
  for (const u of users) {
    const hit = identifierCandidates(u).find((c) => people.has(c));
    if (hit) perSession.add(hit);
  }
  if (perSession.size !== 1) return null;
  return people.get([...perSession][0]) ?? null;
}
