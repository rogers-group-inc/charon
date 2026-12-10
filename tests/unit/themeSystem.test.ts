// The polaris theme system is spread over four files that have to agree:
// theme-core.js (THEMES / TRANSIT_THEMES / PLAIN_THEMES — the catalogue, and
// the account's theme of business rule 21), app.js (THEME_BAND_POS — the
// dial), theme-init.js (KNOWN — the pre-paint resolver) and styles.css (one
// token block per id, copied verbatim from polaris). None of them is
// typechecked, so this reads them as text.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const pub = (p: string) => fileURLToPath(new URL(`../../public/${p}`, import.meta.url));
const appJs = readFileSync(pub("js/app.js"), "utf8");
const coreJs = readFileSync(pub("js/theme-core.js"), "utf8");
const initJs = readFileSync(pub("js/theme-init.js"), "utf8");
const css = readFileSync(pub("css/styles.css"), "utf8");

function ids(block: RegExp, src: string): string[] {
  const m = src.match(block);
  if (!m) throw new Error(`block not found: ${block}`);
  return [...m[1].matchAll(/id:\s*"([a-z]+)"/g)].map((x) => x[1]);
}

const selectable = ids(/var THEMES = \[([\s\S]*?)\];/, coreJs);
const transit = ids(/var TRANSIT_THEMES = \[([\s\S]*?)\];/, coreJs);
const plain = [...(coreJs.match(/var PLAIN_THEMES = \[([\s\S]*?)\];/)?.[1] ?? "").matchAll(/id:\s*"([a-z-]+)"/g)].map((x) => x[1]);

describe("theme system (polaris port)", () => {
  it("theme-core.js lists the polaris themes in day order", () => {
    expect(selectable).toEqual(["morning", "noon", "nightfall"]);
    expect(transit).toEqual(["afternoon"]);
  });

  it("theme-init.js KNOWN mirrors theme-core.js THEMES (no transit ids)", () => {
    const m = initJs.match(/var KNOWN = \[([^\]]*)\]/);
    expect(m).not.toBeNull();
    const known = [...m![1].matchAll(/"([a-z]+)"/g)].map((x) => x[1]);
    expect(known).toEqual(selectable);
  });

  it("theme-init.js and theme-core.js share the storage keys", () => {
    expect(initJs).toContain('"charon-theme"');
    expect(coreJs).toContain('THEME_STORAGE_KEY = "charon-theme"');
    expect(initJs).toContain('"charon-theme-pref"');
    expect(coreJs).toContain('THEME_PREF_KEY = "charon-theme-pref"');
    expect(initJs).toContain('"charon-theme-vars"');
    expect(coreJs).toContain('THEME_VARS_KEY = "charon-theme-vars"');
  });

  it("every theme has a band position and a token block in styles.css", () => {
    for (const id of [...selectable, ...transit]) {
      expect(appJs).toMatch(new RegExp(`THEME_BAND_POS = \\{[^}]*\\b${id}:`));
      expect(css).toContain(`[data-theme="${id}"]`);
    }
  });

  // Business rule 21: the plain Default pair has token blocks, is known to
  // theme-init.js (with a preference only) and has no band position.
  it("the plain Default pair has token blocks and no band position", () => {
    expect(plain).toEqual(["default-dark", "default-light"]);
    const plainInit = initJs.match(/var PLAIN = \[([^\]]*)\]/);
    expect([...plainInit![1].matchAll(/"([a-z-]+)"/g)].map((x) => x[1])).toEqual(plain);
    for (const id of plain) {
      expect(css).toContain(`[data-theme="${id}"]`);
      expect(appJs).not.toMatch(new RegExp(`THEME_BAND_POS = \\{[^}]*${id}`));
    }
  });

  it("app.js keeps no catalogue of its own (theme-core.js is the one)", () => {
    expect(appJs).not.toMatch(/var (THEMES|TRANSIT_THEMES|PLAIN_THEMES|DEFAULT_THEME) =/);
  });

  // Every page that runs app.js needs theme-core.js first (the catalogue and
  // the account's theme are its globals); every page paints before first
  // paint through theme-init.js in <head>.
  const pages = readdirSync(pub("")).filter((f) => f.endsWith(".html"));
  for (const page of pages) {
    const html = readFileSync(pub(page), "utf8");
    it(`${page} runs theme-init.js in <head>`, () => {
      expect(html.slice(0, html.indexOf("</head>"))).toContain('<script src="/js/theme-init.js"></script>');
    });
    if (html.includes('<script src="/js/app.js"></script>')) {
      it(`${page} loads theme-core.js before app.js`, () => {
        const core = html.indexOf('<script src="/js/theme-core.js"></script>');
        expect(core).toBeGreaterThan(-1);
        expect(core).toBeLessThan(html.indexOf('<script src="/js/app.js"></script>'));
      });
    }
  }

  it("no retired dark/light theme ids remain in the shell", () => {
    expect(appJs).not.toMatch(/data-theme",\s*"(dark|light)"/);
    expect(appJs).not.toContain("theme-toggle\"");
    expect(initJs).not.toMatch(/\|\|\s*"dark"/);
  });

  it("ships the band art", () => {
    expect(existsSync(pub("img/brand/time-strip-desktop.webp"))).toBe(true);
  });
});
