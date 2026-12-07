// wasm-bindgen replaces unpaired UTF-16 surrogates with U+FFFD. Never let
// that conversion redirect a vault operation to a different file.
export function wasmPath(path: string): string {
  if (/[\uD800-\uDFFF]/u.test(path)) throw new Error("Invalid Unicode in vault path");
  return path;
}
