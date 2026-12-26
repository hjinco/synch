import { changedFiles } from "../planning/plans";
import { datasets, noteBytes, attachmentBytes, recipe } from "../../../../simulation/scenarios/catalog.ts";
import type { FilesystemVault } from "./vault";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Scenario, reconcileIds } from "../planning/profiles";

const reconcileNotes = {
  "initial-notes-10": datasets["notes-10"].notes,
  "initial-notes-1k": datasets["notes-1k"].notes,
  "initial-notes-10k": datasets["notes-10k"].notes,
  "initial-notes-50k": datasets["notes-50k"].notes,
  "initial-notes-100k": datasets["notes-100k"].notes,
  "initial-attachments": 0,
  "initial-mixed": 10_000,
  "reopen-unchanged-10k": 10_000,
} satisfies Record<typeof reconcileIds[number] | "initial-notes-10" | "initial-notes-100k", number>;

function isReconcile(kind: Scenario["fixture"]): kind is keyof typeof reconcileNotes {
  return Object.hasOwn(reconcileNotes, kind);
}

type Entry = { path: string; size: number; hash: string; seed: number; changed: boolean };
export type Fixture = { version: 1; kind: Scenario["fixture"]; entries: Entry[]; bytes: number; fingerprint: string };
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export function bytesFor(kind: Scenario["fixture"], entry: Omit<Entry, "hash">, changed: boolean): Uint8Array {
  if (kind === "blocks" || kind === "blocks-note" || kind === "blocks-tail") {
    if (entry.path.endsWith(".md")) return new TextEncoder().encode(`# Note ${entry.seed}\n`.padEnd(entry.size, "x"));
    // Unique markers prevent a constant attachment from collapsing to one reused block.
    const bytes = Buffer.alloc(entry.size, 37);
    for (let i = 0; i < bytes.length; i += 65536) bytes.writeUInt32LE(i, i);
    if (changed) bytes.fill(38, bytes.length - 4096);
    return bytes;
  }
  if (kind === "mixed" || kind === "attachment") return entry.path.endsWith(".bin")
    ? new Uint8Array(entry.size).fill(37)
    : new TextEncoder().encode(`# Note ${entry.seed}\n`.padEnd(entry.size, "x"));
  if (kind === "notes" || (isReconcile(kind) && entry.path.endsWith(".md"))) return new TextEncoder().encode(`# Note ${entry.seed}\n`.padEnd(entry.size, changed ? "y" : "x"));
  const ascii = entry.path.endsWith(".md");
  const seed = entry.seed + (changed ? 900_000 : 0);
  const period = ascii ? 95 : 256;
  const pattern = Buffer.alloc(period);
  for (let i = 0; i < period; i++) {
    const value = (i * 31 + seed * 17) % period;
    pattern[i] = ascii ? 32 + value : value;
  }
  return Buffer.alloc(entry.size, pattern);
}

/** Plaintext recipe matches the previous workloads; IDs and encryption are per-run. */
export function recipesFor(kind: Scenario["fixture"]) {
  const recipes: Omit<Entry, "hash">[] = [];
  if (isReconcile(kind)) {
    const notes = reconcileNotes[kind];
    for (let i = 0; i < notes; i++) {
      const path = `notes/${Math.floor(i / 100)}/note-${i}.md`;
      recipes.push({ path, size: noteBytes, seed: i, changed: false });
    }
    if (kind === "initial-attachments" || kind === "initial-mixed") {
      for (let i = 0; i < 100; i++) {
        recipes.push({ path: `attachments/${i}.bin`, size: 10 * 1024 ** 2, seed: i, changed: false });
      }
    }
  } else if (kind === "blocks" || kind === "blocks-note" || kind === "blocks-tail") {
    recipes.push({ path: "blocks.bin", size: datasets[kind].attachmentBytes!, seed: 0, changed: false });
    if (datasets[kind].notes) recipes.push({ path: "notes/0000.md", size: noteBytes, seed: 0, changed: false });
  } else if (kind === "attachment") {
    recipes.push({ path: "attachment.bin", size: attachmentBytes, seed: 0, changed: false });
  } else if (kind === "large" || kind === "large-batch") {
    for (let i = 0; i < (kind === "large" ? 1 : 4); i++) {
      recipes.push({ path: `attachments/${i}.bin`, size: 100_000_000, seed: i, changed: false });
    }
  } else if (kind === "bulk") {
    for (const [folder, ext, count, size, seed, changedCount] of [
      ["notes", "md", 2048, 128 * 1024, 1, 128],
      ["attachments", "bin", 128, 4 * 1024 ** 2, 10000, 8],
      ["exports", "bin", 32, 8 * 1024 ** 2, 20000, 2],
    ] as const) for (let i = 0; i < count; i++) recipes.push({ path: `${folder}/${String(i + 1).padStart(5, "0")}.${ext}`, size, seed: seed + i, changed: i < changedCount });
  } else if (kind === "notes") {
    for (let i = 0; i < 500; i++) recipes.push({ path: `notes/entry-${String(i).padStart(4, "0")}.md`, size: noteBytes, seed: i, changed: false });
  } else {
    recipes.push({ path: "000-attachment.bin", size: attachmentBytes, seed: 0, changed: false });
    for (let i = 0; i < datasets.mixed.notes; i++) recipes.push({ path: `notes/${String(i).padStart(4, "0")}.md`, size: noteBytes, seed: i, changed: false });
  }
  return recipes;
}

export function scenarioRecipes(scenario: Scenario) {
  const recipes = recipesFor(scenario.fixture);
  const spec = recipe(scenario);
  if (spec?.expect === "modified" || spec?.expect === "moved") {
    for (const entry of recipes.slice(0, changedFiles(scenario, recipes.length))) {
      entry.changed = true;
      if (spec.expect === "moved") entry.path = "source/" + entry.path;
    }
  }
  return recipes;
}

export function movedPath(path: string) {
  if (!path.startsWith("source/")) throw new Error("Invalid move source");
  return "moved/" + path.slice("source/".length);
}

export async function materialize(input: Scenario["fixture"] | Scenario, directory?: string): Promise<Fixture> {
  const kind = typeof input === "string" ? input : input.fixture;
  const recipes = typeof input === "string" ? recipesFor(kind) : scenarioRecipes(input);
  const entries: Entry[] = [];
  const folders = new Set<string>();
  for (const recipe of recipes) {
    const bytes = bytesFor(kind, recipe, false);
    if (directory) {
      const folder = dirname(join(directory, recipe.path));
      if (!folders.has(folder)) {
        await mkdir(folder, { recursive: true });
        folders.add(folder);
      }
      await writeFile(join(directory, recipe.path), bytes);
    }
    entries.push({ ...recipe, hash: hash(bytes) });
  }
  return { version: 1, kind, entries, bytes: entries.reduce((n, e) => n + e.size, 0), fingerprint: hash(JSON.stringify({ version: 1, kind, entries })) };
}

export async function applyChanges(fixture: Fixture, directory: string) {
  for (const entry of fixture.entries) if (entry.changed) {
    const bytes = bytesFor(fixture.kind, entry, true);
    await writeFile(join(directory, entry.path), bytes);
  }
}

export function expectedHash(fixture: Fixture, entry: Entry, incremental: boolean) {
  return incremental && entry.changed ? hash(bytesFor(fixture.kind, entry, true)) : entry.hash;
}

export async function verifyVault(fixture: Fixture, vault: FilesystemVault, incremental: boolean, native = false) {
  for (const entry of fixture.entries) {
    const bytes = await readFile(join(vault.directory, entry.path));
    const expected = expectedHash(fixture, entry, incremental);
    if (bytes.length !== entry.size || hash(bytes) !== expected) throw new Error(`Content mismatch: ${entry.path}`);
  }
  const paths = (await vault.listFiles()).map(f => f.path)
    .filter(path => !(native && path === ".synch/directory-id")).sort();
  const expected = fixture.entries.map(e => e.path).sort();
  if (JSON.stringify(paths) !== JSON.stringify(expected)) throw new Error("Vault path/count mismatch");
}
