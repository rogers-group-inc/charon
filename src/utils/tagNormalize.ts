/**
 * src/utils/tagNormalize.ts — the `region:` tag prefix (ported from polaris,
 * trimmed to what the notification port still reads).
 *
 * Polaris routed alerts by map region; an asset's region tag carried the
 * `region:` prefix while user/role tags stored bare names. Charon has no
 * regions (PORT-PLAN: region routing dropped), so only the prefix constant and
 * its stripper remain, for the engine code that still names them
 * (notificationService re-exports both). Delete this file once those readers
 * are gone; Charon's own tag normalization lives with its tag services.
 */

export const REGION_TAG_PREFIX = "region:";

/** Strip the `region:` prefix from a tag (case-insensitive). */
export function stripRegionPrefix(tag: string): string {
  return tag.toLowerCase().startsWith(REGION_TAG_PREFIX)
    ? tag.slice(REGION_TAG_PREFIX.length)
    : tag;
}
