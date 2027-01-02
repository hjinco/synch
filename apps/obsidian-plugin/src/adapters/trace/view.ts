import { traceEvents, traceRange } from "@synch/sync-runtime/trace";
import type { SyncLogRow as Row } from "../../ui/contracts";
import { readStartup } from "./startup";

const MAX_ROWS = 512;
type TraceEvent = { sequence: string; event: unknown };

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return typeof value === "object" && value ? value as Fields : {};
}

function variant(value: unknown): [string, unknown] {
  if (typeof value === "string") return [value, undefined];
  return Object.entries(fields(value))[0] ?? ["observation", undefined];
}

// The control labels are localized. The event names and outcomes stay in English.
const startupLabels: Record<string, string> = {
  opening: "Starting the sync engine",
  recovering: "Recovering local files",
  "recovery-failed": "Could not recover local files",
  "recording-resumed": "Recording enabled",
  "engine-failed": "Sync engine failed to start",
  "store-failed": "Could not open the local sync store",
  ready: "Sync engine ready",
};

function outcome(name: string, data: unknown) {
  if (typeof data === "string") return data;
  const value = fields(data);
  if (name === "issue") return [value.area, value.reason].filter(Boolean).join(" ");
  if (name === "failed") return [fields(value.delivery).worker, value.kind].filter(Boolean).join(" ");
  if (name === "local.snapshot") return [value.stage, value.check].filter(Boolean).join(" ");
  const result = value.result ?? value.decision ?? value.change;
  if (typeof result === "string") return result;
}

function alias(prefix: string, value: unknown) {
  if (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) return prefix + String(value);
}

// Only the closed, validated Rust event vocabulary can reach this formatter.
// Never format a plugin object, a path, a thrown error or a raw host event.
function describe(session: string, row: TraceEvent): Row {
  let [name, data] = variant(row.event);
  if (name === "host") [name, data] = variant(data);
  const position = `#${row.sequence}`;
  const details = { session, event: row.event };
  if (name === "startup" && typeof data === "string") {
    return { position, event: startupLabels[data] ?? data, details };
  }

  const context = [];
  if (name === "evidence") {
    const e = fields(data);
    context.push(alias("F", e.file), alias("P", e.path), alias("E", e.edit), alias("S", e.submission));
    if (e.aliases_lost) context.push("Aliases unavailable");
    const [family, event] = variant(e.detail);
    if (family === "issue") {
      name = family;
      data = event;
    } else {
      const [action, params] = variant(event);
      name = `${family}.${action}`;
      data = params;
    }
  }
  context.push(outcome(name, data));
  return { position, event: name, context: context.filter(Boolean).join(" "), details };
}

export class Timeline {
  private readonly ends = new Map<string, { last: bigint; closed: boolean }>();
  private rows: Row[] = [];
  partial = false;

  get records(): readonly Row[] { return this.rows; }

  through(session: string) { return this.ends.get(session)?.last ?? 0n; }

  append(session: string, rows: readonly TraceEvent[], closed = false, end?: bigint) {
    const previous = this.ends.get(session);
    if (previous?.closed) return false;
    let last = previous?.last ?? 0n;
    const next: Row[] = [];
    const gap = (through: bigint) => {
      next.push({ position: `#${last + 1n}–#${through}`, event: "Missing events", details: { session } });
      this.partial = true;
    };
    for (const row of rows) {
      const seq = BigInt(row.sequence);
      if (seq <= last) continue;
      if (seq > last + 1n) gap(seq - 1n);
      next.push(describe(session, row));
      last = seq;
    }
    if (end !== undefined && end > last) {
      gap(end);
      last = end;
    }
    // A close frame may contain just the final checkpoint. Keep it exportable
    // without adding synthetic start/end rows around every session.
    if (closed && !last) {
      next.push({ position: session.slice(0, 8), event: "Checkpoint only", details: { session } });
    }
    if (!next.length) {
      if (closed && previous) previous.closed = true;
      return false;
    }
    this.ends.set(session, { last, closed });
    if (this.ends.size > MAX_ROWS) {
      const oldest = this.ends.keys().next();
      if (!oldest.done) this.ends.delete(oldest.value);
    }
    if (this.rows.length + next.length > MAX_ROWS) this.partial = true;
    this.rows = this.rows.concat(next).slice(-MAX_ROWS);
    return true;
  }

  read(bytes: Uint8Array, startupOnly: boolean) {
    const startup = readStartup(bytes);
    if (startup) return this.append(startup.session, startup.rows, true);
    if (startupOnly) return false;
    const range = traceRange(bytes);
    return this.append(range.session, traceEvents(bytes, MAX_ROWS), range.closed, BigInt(range.end));
  }
}
