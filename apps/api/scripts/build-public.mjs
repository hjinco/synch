import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { createBuilder } from "vite";
import { publicUiPaths } from "../src/server/http/public-ui-paths.mjs";

const projectDir = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(await readFile(path.join(projectDir, "metadata.json"), "utf8"));
if (typeof version !== "string" || !/^(?:dev|\d{4}\.\d{2}\.\d{2}(?:\.[1-9]\d*)?)$/.test(version)) {
  throw new Error("Invalid version in metadata.json");
}

const builder = await createBuilder({
  configFile: path.join(projectDir, "vite.config.mts"),
});
await builder.buildApp();

// The static hosts can serve the prerendered bootstrap as same-origin assets.
// Keep each script in place so execution order and document.currentScript survive.
const publicDir = path.join(projectDir, "public");
const shellPath = path.join(publicDir, "_shell.html");
const shell = new JSDOM(await readFile(shellPath, "utf8"));
for (const script of shell.window.document.querySelectorAll("script:not([src])")) {
  const source = script.textContent;
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 16);
  const asset = `assets/shell-${hash}.js`;
  await writeFile(path.join(publicDir, asset), source);
  script.setAttribute("src", `/${asset}`);
  script.textContent = "";
}
await writeFile(shellPath, shell.serialize());
await writeFile(
  path.join(publicDir, "_redirects"),
  publicUiPaths
    .flatMap((route) => [route, route + "/"])
    .map((route) => route + " /_shell 200")
    .join("\n") + "\n",
);
