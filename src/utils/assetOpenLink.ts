/**
 * src/utils/assetOpenLink.ts — the ONE endpoint link Charon hands out to a
 * reader who is not yet in the app: the "Open endpoint" button in an alert
 * email, the `{asset.link}` template token, and the tray button on a web push.
 *
 * Polaris resolved a surface-neutral `/assets/<id>` path per request, to send a
 * phone to its mobile SPA. Charon has no mobile app, so the link is the
 * Endpoints page itself, naming the endpoint in a fragment the page reads to
 * open it (`#endpoint=<id>`). A signed-out reader goes through the login page
 * and back, like every other Charon page.
 */

/** The Endpoints-page path that opens ONE endpoint — what emails and pushes embed. */
export function assetOpenPath(endpointId: string): string {
  return `/endpoints.html#endpoint=${encodeURIComponent(endpointId)}`;
}
