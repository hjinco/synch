import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const file = "apps/api/metadata.json";

export function nextVersion(tags, previous, now) {
  const day = now.toISOString().slice(0, 10).replaceAll("-", ".");
  let next = 0;
  // An unpublished release has a version but no Git tag yet.
  for (const tag of [...tags, `api-${previous}`]) {
    const match = /^api-(\d{4}\.\d{2}\.\d{2})(?:\.([1-9]\d*))?$/.exec(tag);
    if (match?.[1] === day) next = Math.max(next, Number(match[2] ?? 0) + 1);
  }
  return next ? `${day}.${next}` : day;
}

export function prepareCommit(cwd, source, now = new Date()) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("fetch", "--quiet", "--tags", "origin", "refs/heads/main");
  const head = git("rev-parse", "FETCH_HEAD");
  const metadata = JSON.parse(git("show", `${head}:${file}`));
  const previous = metadata.version;
  // A re-run can start at either the dispatch SHA or the release itself.
  if (
    /^\d{4}\.\d{2}\.\d{2}(?:\.[1-9]\d*)?$/.test(previous) &&
    git("log", "-1", "--format=%s", head) === `release(api): ${previous}` &&
    (head === source || git("rev-parse", `${head}^`) === source)
  ) {
    return head;
  }
  if (head !== source || git("rev-parse", "HEAD") !== source) {
    throw new Error("main moved since dispatch. Start a new deployment from main.");
  }
  const version = nextVersion(git("tag", "-l", "api-*").split("\n"), previous, now);
  metadata.version = version;
  writeFileSync(path.join(cwd, file), JSON.stringify(metadata, null, "\t") + "\n");
  git(
    "-c",
    "user.name=github-actions[bot]",
    "-c",
    "user.email=41898282+github-actions[bot]@users.noreply.github.com",
    "commit",
    "-m",
    `release(api): ${version}`,
    "--",
    file,
  );
  git("push", "origin", "HEAD:refs/heads/main");
  return git("rev-parse", "HEAD");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const revision = prepareCommit(process.cwd(), process.env.GITHUB_SHA);
  appendFileSync(process.env.GITHUB_OUTPUT, `revision=${revision}\n`);
}
