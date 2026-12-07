import type { LocalFileStat } from "../entries";
import { recordChange, type LocalEventDeps } from "../runtime/local-events";
import type { ChangedFile, LocalChangeEvent } from "../runtime/change-source";

export function testEvents(deps: LocalEventDeps) {
  const send = async (event: LocalChangeEvent) => typeof await recordChange(deps, event) !== "string";
  function file(content: Uint8Array | ChangedFile["readBytes"], stat?: LocalFileStat | null, currentFile?: ChangedFile["currentFile"]): ChangedFile {
    return { readBytes: typeof content === "function" ? content : async () => content, stat: stat ?? undefined, currentFile };
  }
  return {
    delete: (path: string) => send({ operation: "delete", path }),
    edit: (path: string, ...args: Parameters<typeof file>) => send({ operation: "modify", path, file: file(...args) }),
    rename: (oldPath: string, path: string, ...args: Parameters<typeof file>) =>
      send({ operation: "rename", oldPath, path, fromIncluded: true, file: file(...args) }),
  };
}
