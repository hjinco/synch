import { Notice, type App } from "obsidian";
import { t } from "../../i18n";
import { openConfirmModal } from "../modals/confirm-modal";
import type { ConflictAction } from "./conflict-files";
import { ConflictPreviewModal, type ConflictPreviewModalOptions } from "./conflict-preview-modal";
import type { ConflictViewController } from "./conflict-view";

interface ComparisonEvents {
  active(): boolean;
  checkEditors?(): void;
  setResolving?(value: boolean): void;
  resolved?(): Promise<void>;
}

export async function openConflictComparison(
  app: App,
  controller: Pick<ConflictViewController, "previewConflict" | "resolveConflict">,
  conflict: ConflictPreviewModalOptions["conflict"],
  events: ComparisonEvents,
): Promise<void> {
  const { originalPath: path, copyPath } = conflict;
  function report(error: unknown) {
    new Notice(t("conflict.resolveFailed", {
      message: error instanceof Error ? error.message : String(error),
    }));
  }

  try {
    events.checkEditors?.();
    const preview = await controller.previewConflict(copyPath);
    if (!events.active()) return;

    const apply = async (action: ConflictAction) => {
      if (!events.active()) return;
      if (typeof action === "string") {
        const question = action === "keep-original"
          ? t("conflict.resolveKeepOriginal", { path })
          : action === "keep-copy"
            ? t(preview.originalFile ? "conflict.resolveKeepCopy" : "conflict.confirmRestore", { path })
            : t("conflict.resolveMerge", { path });
        if (!(await openConfirmModal(app, question, t("conflict.resolve"))) || !events.active()) return;
      }

      events.checkEditors?.();
      events.setResolving?.(true);
      try {
        await controller.resolveConflict(copyPath, action, preview);
        new Notice(action === "keep-original"
          ? t("conflict.resolvedKeepOriginal")
          : action === "keep-copy"
            ? t("conflict.resolvedKeepCopy")
            : t("conflict.resolvedMerge"));
        await events.resolved?.();
      } finally {
        events.setResolving?.(false);
      }
    };

    new ConflictPreviewModal(app, {
      conflict,
      preview,
      onChoose: (action) => { void apply(action).catch(report); },
    }).open();
  } catch (error) {
    if (events.active()) report(error);
  }
}
