import { envelope } from "./metadata-envelope";
import type { V3Mutation, VaultOperations } from "../../src/server/engine";
import type { EntrySession } from "../../src/server/engine/application/ports/session";
import type { UploadPlan } from "../../src/server/engine/domain/transfers/upload";
import { confirmUpload } from "./upload-sessions";
import { block, page } from "./v3-objects";
import { testId } from "./uuid";

export function commitMutation(plan: UploadPlan): V3Mutation {
  const { mutationId, entryId, transferId, baseRevision, root } = plan;
  if (root.kind === "page") throw new Error("Invalid test plan");
  return {
    mutationId,
    entryId,
    transferId,
    baseRevision,
    op: "upsert",
    contentRef: { rootKind: root.kind, rootId: root.blobId },
    encryptedMetadata: envelope("sealed-" + mutationId),
  };
}

export async function sealUpload(
  uploads: VaultOperations["uploads"],
  actor: EntrySession,
  plan: UploadPlan,
) {
  const { transferId, root, memberKind } = plan;
  await uploads.begin(actor, plan);
  if (memberKind) {
    const child = block(testId("child-" + transferId));
    const index = memberKind === "page" ? page(testId("page-" + transferId)) : null;
    await uploads.declare(actor, {
      transferId,
      parentId: root.blobId,
      batch: 0,
      children: [index ?? child],
    });
    if (index)
      await uploads.declare(actor, {
        transferId,
        parentId: index.blobId,
        batch: 0,
        children: [child],
      });
    await confirmUpload(uploads, actor, plan, child, index?.blobId);
    if (index) await confirmUpload(uploads, actor, plan, index);
  }
  await confirmUpload(uploads, actor, plan);
  if (memberKind) await uploads.seal(actor, transferId);
  return commitMutation(plan);
}
