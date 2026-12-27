import { expectReplicas, type ReplicaObservation } from "../../harness/observations";
import { cases } from "./catalog";
import { parseScenarios, type Action, type Scenario, type Transfer } from "./schema";

export const sharedScenarios = parseScenarios(cases);

export function fileBytes(content: Scenario["initial"][number]["content"]) {
  return typeof content === "string" ? new TextEncoder().encode(content) : Uint8Array.from(content);
}

export function fixtureFiles(files: Scenario["initial"]) {
  return new Map<string, Buffer>(files.map(file => [file.path, Buffer.from(file.content)]));
}

export function expectScenario(
  scenario: Scenario, replicas: readonly ReplicaObservation[], initial: ReadonlyMap<string, string>, cursor: number,
) {
  const expected = fixtureFiles(scenario.expected);
  const ids = expectReplicas(replicas, expected, cursor);
  const originals = new Set(initial.values());
  for (const { path, from } of scenario.expected) {
    const id = ids.get(path);
    if (!id) throw new Error(`Missing identity for ${path}`);
    if (from != null) {
      if (id !== initial.get(from)) throw new Error(`${path} did not retain the identity of ${from}`);
    } else if (originals.has(id)) {
      throw new Error(`${path} reused an original identity`);
    }
  }
  return { ids, expected, cursor };
}

/** While a transfer is paused the editor changes only the disk. The host
 * decides when it is safe to report that change to the sync engine. */
export interface FileEdits {
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}

interface TransferControls {
  publish(): Promise<void>;
  loseCommitReply(): Promise<void>;
  duringCommit(save: () => Promise<void>): Promise<void>;
  duringTransfer(transfer: Transfer, edit: (disk: FileEdits) => Promise<void>): Promise<void>;
  reopenDuringTransfer(transfer: Transfer): Promise<void>;
}

/** A stable participant over the lifetime of a scenario, including reloads.
 * Only hosts with control of the transport expose transfer interruptions. */
export interface TestDevice extends FileEdits {
  write(path: string, bytes: Uint8Array): Promise<void>;
  writeUnnoticed(path: string, bytes: Uint8Array): Promise<void>;
  manualSync(): Promise<void>;
  reopen(): Promise<void>;
  transfers?: TransferControls;
}

type Participants = ReadonlyMap<string, TestDevice>;

function plan(action: Action, devices: Participants, label: string) {
  const peer = devices.get(action.device)!;
  function controls(name = action.device) {
    const transfers = devices.get(name)?.transfers;
    if (!transfers) throw new Error(`${label}: ${name} cannot control transfers`);
    return transfers;
  }
  switch (action.op) {
    case "write": return () => peer.write(action.path, fileBytes(action.content));
    case "writeUnnoticed": return () => peer.writeUnnoticed(action.path, fileBytes(action.content));
    case "rename": return () => peer.rename(action.from, action.to);
    case "delete": return () => peer.remove(action.path);
    case "reopen": return () => peer.reopen();
    case "manualSync": return () => peer.manualSync();
    case "writeDuringCommit": {
      const sender = controls(action.sender);
      return () => sender.duringCommit(() => peer.write(action.path, fileBytes(action.content)));
    }
  }
  const transfer = controls();
  switch (action.op) {
    case "publish": return () => transfer.publish();
    case "loseCommitReply": return () => transfer.loseCommitReply();
    case "renameDuringTransfer":
      return () => transfer.duringTransfer(action.transfer, disk => disk.rename(action.from, action.to));
    case "deleteDuringTransfer":
      return () => transfer.duringTransfer(action.transfer, disk => disk.remove(action.path));
    case "reopenDuringTransfer": return () => transfer.reopenDuringTransfer(action.transfer);
    default: throw new Error("Unhandled action: " + JSON.stringify(action satisfies never));
  }
}

export async function executeActions(scenario: Scenario, devices: Participants) {
  for (const name of scenario.devices) {
    if (!devices.has(name)) throw new Error(`${scenario.name}: missing device ${name}`);
  }
  // Reject unsupported scenarios before the first edit, even for a later fault.
  const steps = scenario.actions.map((action, index) => {
    const label = `${scenario.name}: action ${index + 1} (${action.device} ${action.op})`;
    return { label, run: plan(action, devices, label) };
  });
  for (const { label, run } of steps) {
    try { await run(); }
    catch (cause) { throw new Error(label + " failed", { cause }); }
  }
}
