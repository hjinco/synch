import { choice } from "../../../../simulation/config/environment.ts";
import type { Plan } from "./plans.ts";
import type { Client } from "./profiles.ts";

const codes = {
  disconnect: "net",
  timeout: "time",
  "disk-full": "full",
  "write-failure": "write",
  "upload-interrupted": "put",
  "lost-commit-reply": "ack",
  throttle: "rate",
};
export type Fault = { kind: keyof typeof codes; at: number };

export function injection(name?: string, at?: string) {
  if (name === undefined) {
    if (at !== undefined) throw new Error("--fault-at requires --fault");
    return {};
  }
  return { fault: { kind: choice(codes, name, "fault"), at: Number(at ?? 1) } };
}

export function faultSuffix({ fault, workload, remote, profile }: Plan, client: Client) {
  if (fault === undefined) return "";
  if (
    !fault ||
    typeof fault !== "object" ||
    Object.keys(fault).length !== 2 ||
    client !== "simulation" ||
    !profile ||
    !remote
  ) {
    throw new Error("--fault requires --backend simulation");
  }
  const kind = choice(codes, fault.kind, "fault");
  if (!Number.isSafeInteger(fault.at) || fault.at < 1 || fault.at > 256)
    throw new Error("--fault-at must be 1..256");
  const push = ["initial-push", "single-push", "offline", "move"].includes(workload);
  const pull = ["initial-pull", "single-pull"].includes(workload);
  if (kind === "lost-commit-reply" && remote !== "api")
    throw new Error("Lost commit replies require --remote api");
  if (
    !(push || pull) ||
    (kind === "lost-commit-reply" && !push) ||
    (kind === "upload-interrupted" && (!push || workload === "move")) ||
    ((kind === "disk-full" || kind === "write-failure") && !pull)
  ) {
    throw new Error("Unsupported fault for " + workload);
  }
  return "-" + codes[kind] + fault.at;
}
