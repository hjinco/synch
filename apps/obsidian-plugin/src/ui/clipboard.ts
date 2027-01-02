import { Notice } from "obsidian";

export async function copyToClipboard(
  text: string,
  messages: { copied: string; copyFailed: string },
): Promise<boolean> {
  let copied = false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    // Embedded webviews can deny clipboard access.
  }
  new Notice(copied ? messages.copied : messages.copyFailed);
  return copied;
}
