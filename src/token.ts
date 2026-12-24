import type { Entitlement } from './types.js';

export const TOKEN_PREFIX = 'sgt1';

/** Every field of the server's LicenseTokenPayload. */
export interface Claims {
  v: 1;
  /** License id. */
  lid: number;
  /** Product id. */
  pid: number;
  /** First 16 hex characters of the SHA-256 of the normalized key. */
  kh: string;
  status: 'active' | 'inactive' | 'expired' | 'disabled';
  valid: boolean;
  iid?: string;
  fp?: string;
  email?: string;
  plan?: string;
  ent?: Record<string, Entitlement>;
  trial?: true;
  test?: true;
  /** Issued at, seconds since the epoch. */
  iat: number;
  exp?: number;
  uu?: number;
  refresh_by: number;
  lt?: 'floating' | 'named';
  lease_exp?: number;
  aid?: number;
}

export type Ed25519Verify = (publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array) => Promise<boolean>;

export function decodeBase64Url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('invalid base64url');
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const webCryptoVerify: Ed25519Verify = async (publicKey, message, signature) => {
  const key = await crypto.subtle.importKey('raw', publicKey as BufferSource, { name: 'Ed25519' }, false, ['verify']);
  return crypto.subtle.verify({ name: 'Ed25519' }, key, signature as BufferSource, message as BufferSource);
};

/**
 * Checks the shape and the signature of a token and returns its claims, or null. Nothing else is checked here:
 * version, product, key, expiry and clock are the job of stateFromToken.
 */
export async function verifyToken(
  token: string,
  publicKey: string,
  ed25519: Ed25519Verify = webCryptoVerify,
): Promise<Claims | null> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null;
    const message = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const ok = await ed25519(decodeBase64Url(publicKey), message, decodeBase64Url(parts[2]!));
    if (!ok) return null;
    const claims: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1]!)));
    if (!claims || typeof claims !== 'object') return null;
    return claims as Claims;
  } catch {
    return null;
  }
}
