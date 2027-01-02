import { URL } from "node:url";
import { readdir, readFile, stat } from "node:fs/promises";
import { describe, expect, it } from "bun:test";

const sections = [
  "account",
  "device",
  "signin",
  "signup",
  "vaults",
  "organizations",
  "invitations",
];
const publicDir = new URL("../../../public/", import.meta.url);
const localesDir = new URL("../../../web/src/locales/", import.meta.url);
type Catalog = Record<string, Record<string, string>>;

describe("built API public pages", () => {
  it("builds the shared shell with local scripts, styles and favicon", async () => {
    const html = await readFile(new URL("_shell.html", publicDir), "utf8");
    expect(html).toMatch(/<html[^>]+class="dark"/);
    expect(html).toMatch(/<script type="module"[^>]*src="\/assets\/[^"]+\.js"/);
    for (const [tag] of html.matchAll(/<script\b[^>]*>[\s\S]*?<\/script>/gi)) {
      expect(tag).toMatch(/\ssrc="\/assets\/[^"]+\.js"[^>]*><\/script>$/i);
    }
    expect(html).toMatch(/<link rel="stylesheet"[^>]*href="\/assets\/[^"]+\.css"/);
    expect(html).toContain('href="/favicon.ico"');
    for (const [, asset] of html.matchAll(/(?:src|href)="\/([^"]+)"/g)) {
      expect((await stat(new URL(asset, publicDir))).isFile(), asset).toBe(true);
    }
    expect(html).not.toContain("/src/");
  });

  it("rewrites only UI routes to the shell on Cloudflare", async () => {
    const redirects = await readFile(new URL("_redirects", publicDir), "utf8");
    expect(redirects.trim().split("\n").sort()).toEqual(
      ["device", "vaults", "organizations", "invitations", "o/:organizationId/vaults"].flatMap((page) => [`/${page} /_shell 200`, `/${page}/ /_shell 200`]).sort(),
    );
  });
});

describe("API page translation catalogs", () => {
  it("keeps every locale's keys and interpolation parameters in sync with English", async () => {
    const english: Catalog = JSON.parse(
      await readFile(new URL("en.json", localesDir), "utf8"),
    );
    expect(Object.keys(english).sort()).toEqual([...sections].sort());
    const locales = (await readdir(localesDir)).filter(
      (name) => name.endsWith(".json") && name !== "en.json",
    );
    expect(locales.sort()).toEqual([
      "de.json",
      "ja.json",
      "ko.json",
      "ru.json",
      "uk.json",
      "zh-cn.json",
      "zh-tw.json",
    ]);
    const parameters = (message: string) =>
      [...message.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    for (const locale of locales) {
      const catalog: Catalog = JSON.parse(
        await readFile(new URL(locale, localesDir), "utf8"),
      );
      expect(Object.keys(catalog).sort(), locale).toEqual([...sections].sort());
      for (const page of sections) {
        expect(Object.keys(catalog[page]).sort(), `${locale}:${page}`).toEqual(
          Object.keys(english[page]).sort(),
        );
        for (const [key, message] of Object.entries(english[page])) {
          expect(
            parameters(catalog[page][key]),
            `${locale}:${page}:${key}`,
          ).toEqual(parameters(message));
        }
      }
    }
  });
});
