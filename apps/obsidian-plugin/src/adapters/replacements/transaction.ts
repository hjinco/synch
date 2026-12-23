import type { DataAdapter } from "obsidian";
import { hashBytes } from "@synch/sync-runtime/content";
import { getAvailableConflictCopyPath } from "@synch/sync-runtime/vault";
import { toArrayBuffer } from "@synch/vault-crypto";
import { copyIfAbsent, digest } from "./files";
import { isReplacementPath, requireCopy, ROOT } from "./host-files";

export interface Replacement {
  id: string;
  config?: true;
  path: string;
  expected: string;
  target: string;
  started: number;
  phase: "staging" | "prepared" | "publishing" | "restoring" | "installed";
}

// A journal record authorizes only one live path. All private names derive
// from the operation ID. No destination chosen by the network can be used
// as a scratch path. Protected adapters reject occupied live paths; mobile
// adapters check for occupancy immediately before publishing.
export class ReplacementFiles {
  private readonly source: string;
  private readonly incoming: string;
  private readonly partial: string;

  constructor(
    private readonly adapter: DataAdapter,
    private readonly record: Replacement,
    private readonly save: (record: Replacement) => void,
    private readonly limit = Infinity,
  ) {
    const prefix = ROOT + "/" + record.id;
    this.source = prefix + ".source";
    this.incoming = prefix + ".incoming";
    this.partial = prefix + ".partial";
  }

  private digest(path: string, limit = this.limit) {
    return digest(this.adapter, path, limit);
  }

  private async copyToVacant(source: string, destination: string): Promise<boolean> {
    const mode = await requireCopy(this.adapter);
    // Mobile copy may overwrite. This check is serialized with journaled
    // replacements, but another app can still write before the native copy.
    if (mode === "direct" && (await this.adapter.exists(destination))) return false;
    return copyIfAbsent(this.adapter, source, destination);
  }

  private setPhase(phase: Replacement["phase"]): void {
    this.save({ ...this.record, phase });
    this.record.phase = phase;
  }

  async prepare(bytes: Uint8Array): Promise<void> {
    for (const path of [this.source, this.partial, this.incoming]) {
      if (await this.adapter.exists(path)) throw new Error("Replacement path in use");
    }
    this.setPhase("staging");
    // Recheck after persisting the intent, immediately before writing.
    if (!isReplacementPath(this.incoming) || (await this.adapter.exists(this.incoming))) {
      throw new Error("Replacement path in use");
    }
    await this.adapter.writeBinary(this.incoming, toArrayBuffer(bytes));
    if ((await this.digest(this.incoming, bytes.length)) !== this.record.target) {
      throw new Error("Incomplete staged attachment");
    }
  }

  async capture(limit = Infinity, allowed?: () => boolean): Promise<boolean> {
    const { path, expected } = this.record;
    const stat = await this.adapter.stat(path);
    if (stat?.type !== "file" || stat.size > limit) return false;
    if (await this.adapter.exists(this.source)) throw new Error("Capture path in use");
    if (allowed && !allowed()) return false;
    this.setPhase("prepared");
    await this.adapter.rename(path, this.source);
    return (await this.digest(this.source, limit)) === expected;
  }

  async publish(limit: number): Promise<boolean> {
    const { path, target } = this.record;
    this.setPhase("publishing");
    if (!(await this.copyToVacant(this.incoming, path))) {
      this.setPhase("prepared");
      return false;
    }
    if ((await this.digest(path, limit)) !== target)
      throw new Error("Attachment changed during publication");
    this.setPhase("installed");
    return true;
  }

  // Use the same name on replay if an earlier recovery finished the copy
  // but stopped before removing the captured file.
  private async preserve(source: string, hash: string): Promise<void> {
    const { path, started } = this.record;
    const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    const beside =
      parent && (await this.adapter.stat(parent))?.type !== "folder"
        ? path.slice(path.lastIndexOf("/") + 1)
        : path;
    const conflict = await getAvailableConflictCopyPath(
      {
        exists: async (candidate) => {
          if (!(await this.adapter.exists(candidate))) return false;
          const stat = await this.adapter.stat(candidate);
          // An unrelated larger copy cannot match the admitted source.
          return (
            stat?.type !== "file" ||
            stat.size > this.limit ||
            (await this.digest(candidate)) !== hash
          );
        },
      },
      beside,
      () => started,
    );
    if (!(await this.adapter.exists(conflict))) {
      await this.copyToVacant(source, conflict);
    }
    if ((await this.digest(conflict)) !== hash || (await this.digest(source)) !== hash) {
      throw new Error("Could not preserve a concurrent attachment edit");
    }
  }

  // A copy interrupted by e.g. a full disk may leave a prefix. Keep even
  // that prefix as a conflict file, since a user could have saved it too.
  private async interrupted(from: string, expected: string): Promise<boolean> {
    const { path } = this.record;
    const stage = await this.adapter.stat(from);
    const live = await this.adapter.stat(path);
    if (
      stage?.type !== "file" ||
      live?.type !== "file" ||
      live.size >= stage.size ||
      (await this.digest(from)) !== expected
    )
      return false;
    if (stage.size > this.limit || live.size > this.limit) throw new Error("Recovery file grew");
    const prefix = new Uint8Array(await this.adapter.readBinary(path));
    if (prefix.length !== live.size) throw new Error("Recovery prefix changed");
    const bytes = new Uint8Array(await this.adapter.readBinary(from));
    if (bytes.length !== stage.size) throw new Error("Recovery stage changed");
    return prefix.length < bytes.length && prefix.every((byte, i) => byte === bytes[i]);
  }

  // During staging the original has not moved. After a crash, defer an
  // ambiguous prefix until a retry supplies the same verified download.
  private async discardIncoming(bytes?: Uint8Array): Promise<boolean> {
    const hash = await this.digest(this.incoming, bytes?.length);
    if (hash === null) return true;
    if (hash !== this.record.target) {
      if (!bytes) return false;
      const stat = await this.adapter.stat(this.incoming);
      if (
        stat?.type !== "file" ||
        stat.size >= bytes.length ||
        (await hashBytes(bytes.subarray(0, stat.size))) !== hash
      )
        return false;
    }
    await this.adapter.remove(this.incoming);
    return true;
  }

  private async preservePartial(): Promise<void> {
    const partial = await this.digest(this.partial);
    if (partial !== null) {
      await this.preserve(this.partial, partial);
      await this.adapter.remove(this.partial);
    }
  }

  private async restore(hash: string): Promise<void> {
    const { path, expected, target, phase } = this.record;
    // A failed rollback can leave a second prefix at the live path. Keep
    // the previous one before reusing the private name on this retry.
    if (phase === "restoring") await this.preservePartial();
    const folder = (await this.adapter.stat(path))?.type === "folder";
    let live = folder ? null : await this.digest(path);
    if (
      (phase === "publishing" || phase === "restoring") &&
      live !== null &&
      live !== target &&
      live !== hash &&
      !(await this.adapter.exists(this.partial)) &&
      (await this.interrupted(
        phase === "publishing" ? this.incoming : this.source,
        phase === "publishing" ? target : hash,
      ))
    ) {
      await this.adapter.rename(path, this.partial);
      live = await this.digest(path);
    }
    if (phase === "publishing") await this.discardIncoming();
    if (folder) {
      await this.preserve(this.source, hash);
      return;
    }
    if (live === null && phase !== "installed") {
      const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
      if (!parent || (await this.adapter.stat(parent))?.type === "folder") {
        this.setPhase("restoring");
        const restored = await this.copyToVacant(this.source, path);
        live = await this.digest(path);
        if (live === null || (restored && live !== hash))
          throw new Error("Incomplete attachment restore");
      }
    }
    if (live !== hash && (hash !== expected || (phase !== "installed" && live !== target))) {
      await this.preserve(this.source, hash);
    }
    if ((await this.digest(this.source)) !== hash) throw new Error("Captured attachment changed");
  }

  async finish(bytes?: Uint8Array): Promise<boolean> {
    const { expected, phase } = this.record;
    if (phase === "staging") return this.discardIncoming(bytes);
    // Release space before attempting a restore on a full disk. A publication
    // interrupted mid-copy still needs its stage to identify a possible prefix.
    if (phase !== "publishing") await this.discardIncoming();
    // Hash after the potentially long stage cleanup. An editor can still
    // write through a handle opened before we moved the original.
    const hash = await this.digest(this.source);
    if (phase === "publishing" && hash === null) await this.discardIncoming();
    if (hash !== null) {
      // Never recreate a file deleted after publication. An open editor
      // could still have modified the captured file before release.
      if (phase !== "installed" || hash !== expected) await this.restore(hash);
      await this.adapter.remove(this.source);
    }
    if (phase === "publishing" || phase === "restoring") {
      await this.preservePartial();
    }
    return true;
  }
}
