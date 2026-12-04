export type OfflineDetector = () => boolean;

const OFFLINE_ERROR_MARKERS = [
  "offline",
  "failed to fetch",
  "networkerror",
  "network error",
  "network request failed",
  "load failed",
  "internet",
  "enotfound",
  "econnrefused",
  "econnreset",
  "etimedout",
];

export function isBrowserOffline(): boolean {
  const host: object = globalThis;
  const navigator = "navigator" in host ? host.navigator : undefined;
  return (
    typeof navigator === "object" &&
    navigator !== null &&
    "onLine" in navigator &&
    navigator.onLine === false
  );
}

export function isOffline(isOfflineOverride?: OfflineDetector): boolean {
  return isOfflineOverride?.() ?? isBrowserOffline();
}

export function isOfflineLikeError(
  error: unknown,
  isOfflineOverride?: OfflineDetector,
): boolean {
  if (isOffline(isOfflineOverride)) {
    return true;
  }

  const message = getErrorText(error).toLowerCase();
  return OFFLINE_ERROR_MARKERS.some((marker) => message.includes(marker));
}

function getErrorText(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name} ${error.message}`;
  }

  return String(error);
}
