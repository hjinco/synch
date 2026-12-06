import { onTestFinished, vi } from "vitest";

export function useTestTimers(): void {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
}
