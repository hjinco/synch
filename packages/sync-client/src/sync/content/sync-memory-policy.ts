/** Bound concurrent work even on high-RAM devices. A single larger v2 transfer runs alone. */
export function resolveSyncMemoryBudget(input: {
  totalMemoryBytes?: number;
  isMobile: boolean;
}): number {
  const total = input.totalMemoryBytes;
  const ceiling = (input.isMobile ? 128 : 512) * 1024 ** 2;
  if (total === undefined || !Number.isFinite(total) || total <= 0) return ceiling;
  const share = Math.floor(total * (input.isMobile ? 0.1 : 0.2));
  return Math.max(1, Math.min(ceiling, share));
}
