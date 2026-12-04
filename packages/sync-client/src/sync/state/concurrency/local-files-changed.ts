import { SyncStateChangedError } from "./coordinator";

export class LocalFilesChangedError extends SyncStateChangedError {
  constructor(readonly paths: string[]) {
    super();
  }
}
