export async function hashRequest(canonicalRequest: string) {
  const bytes = new TextEncoder().encode(canonicalRequest);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}
