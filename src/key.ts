// Native keys are five groups of five characters. Anything else (an imported UUID, say) is matched exactly, lower-cased.
const NATIVE_FORMAT = /^[0-9A-Za-z]{5}(?:-[0-9A-Za-z]{5}){4}$/;

/** The canonical form of a key. Identical to the server's normalizeLicenseKey. */
export function normalizeLicenseKey(input: string): string {
  const trimmed = input.trim();
  if (NATIVE_FORMAT.test(trimmed)) {
    return trimmed.toUpperCase().replace(/[IL]/g, '1').replace(/O/g, '0').replace(/U/g, 'V');
  }
  return trimmed.toLowerCase();
}

export type Sha256 = (data: Uint8Array) => Promise<Uint8Array>;

const webCryptoSha256: Sha256 = async (data) => {
  const subtle = (globalThis as { crypto?: { subtle?: { digest(a: string, d: BufferSource): Promise<ArrayBuffer> } } }).crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto is not available in this runtime: pass a sha256 function.');
  return new Uint8Array(await subtle.digest('SHA-256', data as BufferSource));
};

/**
 * First 16 hex characters of the SHA-256 of the normalized key: the `kh` claim of a token. Runtimes without
 * Web Crypto (Node 18 without a flag) pass their own `sha256`.
 */
export async function keyHash(key: string, sha256: Sha256 = webCryptoSha256): Promise<string> {
  const digest = await sha256(new TextEncoder().encode(normalizeLicenseKey(key)));
  let hex = '';
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0');
  return hex.slice(0, 16);
}
