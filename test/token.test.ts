import { createHash, verify as nodeVerify, createPublicKey } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { keyHash, normalizeLicenseKey } from '../src/key';
import { decodeBase64Url, verifyToken } from '../src/token';
import { fixtures } from './load-fixtures';

const { tokens, publicKey } = fixtures;
const FAILING = ['otherKey', 'tampered'];

describe('verifyToken', () => {
  for (const name of Object.keys(tokens).filter((n) => !FAILING.includes(n))) {
    it(`verifies ${name}`, async () => {
      const claims = await verifyToken(tokens[name]!, publicKey);
      expect(claims).not.toBeNull();
      expect(claims!.pid).toBeTypeOf('number');
    });
  }

  it('reads the claims', async () => {
    const claims = await verifyToken(tokens.plan!, publicKey);
    expect(claims!.plan).toBe('pro');
    expect(claims!.iat).toBe(fixtures.now);
  });

  it('rejects a token signed by another key', async () => {
    expect(await verifyToken(tokens.otherKey!, publicKey)).toBeNull();
    expect(await verifyToken(tokens.active!, fixtures.otherPublicKey)).toBeNull();
  });

  it('rejects a tampered payload', async () => {
    expect(await verifyToken(tokens.tampered!, publicKey)).toBeNull();
  });

  it('rejects malformed tokens', async () => {
    const [, body, sig] = tokens.active!.split('.');
    expect(await verifyToken(`sgt1.${body}`, publicKey)).toBeNull();
    expect(await verifyToken(`xyz1.${body}.${sig}`, publicKey)).toBeNull();
    expect(await verifyToken(`sgt1.${body}.!!!`, publicKey)).toBeNull();
    expect(await verifyToken('', publicKey)).toBeNull();
    expect(await verifyToken(tokens.active!, '!!!')).toBeNull();
  });

  it('uses a supplied Ed25519 verifier instead of Web Crypto', async () => {
    let calls = 0;
    const yes = async () => (calls++, true);
    expect(await verifyToken(tokens.otherKey!, publicKey, yes)).not.toBeNull();
    expect(calls).toBe(1);
    expect(await verifyToken(tokens.active!, publicKey, async () => false)).toBeNull();
  });
});

describe('decodeBase64Url', () => {
  it('decodes without padding and with the url alphabet', () => {
    expect(Array.from(decodeBase64Url('-_8'))).toEqual([251, 255]);
    expect(new TextDecoder().decode(decodeBase64Url('aGVsbG8'))).toBe('hello');
  });
});

describe('keys', () => {
  it('hashes the key the token carries', async () => {
    const claims = await verifyToken(tokens.active!, publicKey);
    expect(await keyHash(fixtures.key)).toBe(claims!.kh);
  });

  it('normalizes spaces, case and look-alike letters before hashing', async () => {
    expect(await keyHash(' abcde-fghjk-mnpqr-stvwx-yz0o1 ')).toBe(await keyHash('ABCDE-FGHJK-MNPQR-STVWX-YZ001'));
    expect(await keyHash('abcde-fghjk-mnpqr-stvwx-yz0o1')).toBe(await keyHash('ABCDE-FGHJK-MNPQR-STVWX-YZ001'));
    expect(await keyHash('ABCDE-FGHJK-MNPQR-STVWX-YZ001')).toMatch(/^[0-9a-f]{16}$/);
  });

  it('lower-cases a key that is not in the native format', () => {
    expect(normalizeLicenseKey('38B1460A-5104-4067-A91D-77B872934D51')).toBe('38b1460a-5104-4067-a91d-77b872934d51');
    expect(normalizeLicenseKey('  ABC  ')).toBe('abc');
  });

  it('maps I, L to 1, O to 0 and U to V in a native key', () => {
    expect(normalizeLicenseKey('ilo0u-ILOUU-11111-22222-33333')).toBe('1100V-110VV-11111-22222-33333');
  });
});

describe('without Web Crypto', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const sha256 = async (d: Uint8Array) => new Uint8Array(createHash('sha256').update(d).digest());
  const ed25519 = async (pub: Uint8Array, msg: Uint8Array, sig: Uint8Array) =>
    nodeVerify(
      null,
      msg,
      createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pub]), format: 'der', type: 'spki' }),
      sig,
    );
  const remove = () => Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  afterEach(() => {
    if (original) Object.defineProperty(globalThis, 'crypto', original);
  });

  it('keyHash uses a supplied sha256 and otherwise says what is missing', async () => {
    remove();
    const claims = await verifyToken(tokens.active!, publicKey, ed25519);
    expect(await keyHash(fixtures.key, sha256)).toBe(claims!.kh);
    await expect(keyHash(fixtures.key)).rejects.toThrow(/Web Crypto is not available/);
  });

  it('verifyToken verifies through an injected ed25519', async () => {
    remove();
    expect(await verifyToken(tokens.active!, publicKey, ed25519)).not.toBeNull();
    expect(await verifyToken(tokens.otherKey!, publicKey, ed25519)).toBeNull();
  });
});
