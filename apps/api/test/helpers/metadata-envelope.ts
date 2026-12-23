export function envelope(ciphertext: string, version = 2) {
  return JSON.stringify({ version, nonce: "AAECAwQFBgcICQoL", ciphertext: btoa(ciphertext) });
}
