const VALIDATION_BASE_URL = "https://synch.invalid";

export function resolveBillingPortalReturnUrl(
  returnPath: string,
  wwwBaseUrl: string,
): string | null {
  if (
    !returnPath.startsWith("/") ||
    returnPath.startsWith("//") ||
    returnPath.includes("\\") ||
    hasAsciiControlChar(returnPath)
  ) {
    return null;
  }
  try {
    const base = new URL(wwwBaseUrl);
    const resolved = new URL(returnPath, base);
    if (resolved.origin !== base.origin) {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

export function isValidBillingPortalReturnPath(returnPath: string): boolean {
  return resolveBillingPortalReturnUrl(returnPath, VALIDATION_BASE_URL) !== null;
}

function hasAsciiControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}
