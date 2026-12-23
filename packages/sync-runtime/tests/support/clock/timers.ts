import { onTestFinished, vi } from "bun:test";

export function useTestTimers(): void {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
}
