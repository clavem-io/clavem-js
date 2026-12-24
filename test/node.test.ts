import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile, readdir } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Clavem,
  fileStorage,
  machineFingerprint,
  memoryStorage,
  nodeEd25519,
  osVersion,
  parseIoreg,
  parseLinuxMachineId,
  parseRegOutput,
  parseSystemVersion,
  readMachineId,
} from '../src/node';
import { parseRetryAfter } from '../src/api';
import { answers, fixtures } from './load-fixtures';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'clavem-node-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('machineFingerprint', () => {
  it('is the SHA-256 hex of "<salt>:<machine id>"', async () => {
    const expected = createHash('sha256').update('clavem:75:4c4c4544-0042-3510-8051-b4c04f565431').digest('hex');
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
    expect(await machineFingerprint('clavem:75', '4c4c4544-0042-3510-8051-b4c04f565431')).toBe(expected);
    // The literal, so a change of the formula shows here.
    expect(expected).toBe('4a401eb212090cc3231c811f0eed38cf15a4c8012e8591fc5b9cf009ca96e4ac');
  });
});

describe('reading the machine id', () => {
  it.runIf(process.platform === 'darwin')('does not depend on the PATH: another one would make it a new device', async () => {
    const id = await readMachineId();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    vi.stubEnv('PATH', dir);
    try {
      expect(await readMachineId()).toBe(id);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('what the network answers', () => {
  async function serve(listener: RequestListener) {
    const server = createServer(listener);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  it.each([301, 302, 303, 307, 308])('never follows a %i redirect: the license key goes to the API and nowhere else', async (status) => {
    let elsewhere = 0;
    const other = await serve((_req, res) => {
      elsewhere++;
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answers.activate_ok!.body));
    });
    const api = await serve((_req, res) => {
      res.writeHead(status, { location: `${other.base}/v1/licenses/activate`, 'content-type': 'application/json' }).end(JSON.stringify(answers.activate_ok!.body));
    });
    try {
      const c = new Clavem({ productId: 75, publicKey: fixtures.publicKey, apiBase: api.base, storage: memoryStorage(), autoCheck: false });
      expect(await c.activate(fixtures.key)).toEqual({ outcome: 'no_answer', retryAfter: null });
      expect(elsewhere).toBe(0);
      c.close();
    } finally {
      await Promise.all([api.close(), other.close()]);
    }
  });

  it('reads a Retry-After that is no usable number as none', () => {
    expect(parseRetryAfter('60', 0)).toBe(60);
    expect(parseRetryAfter('9'.repeat(400), 0)).toBeNull();
  });
});

describe('machine id parsing, like node-machine-id original', () => {
  it('reads IOPlatformUUID from ioreg', () => {
    const out = [
      '+-o Root  <class IORegistryEntry, id 0x100000100, retain 25>',
      '  +-o MacBookPro18,3  <class IOPlatformExpertDevice, id 0x10000020f, registered, matched, active, busy 0 (1021 ms), retain 34>',
      '    {',
      '      "IOPolledInterface" = "AppleARMWatchdogTimerHibernateHandler is not serializable"',
      '      "IOPlatformUUID" = "4C4C4544-0042-3510-8051-B4C04F565431"',
      '      "IOPlatformSerialNumber" = "ABC123"',
      '    }',
    ].join('\n');
    expect(parseIoreg(out)).toBe('4c4c4544-0042-3510-8051-b4c04f565431');
    expect(parseIoreg('nothing here')).toBeNull();
  });
  it('reads MachineGuid from REG.exe', () => {
    const out = '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    4C4C4544-0042-3510-8051-B4C04F565431\r\n\r\n';
    expect(parseRegOutput(out)).toBe('4c4c4544-0042-3510-8051-b4c04f565431');
    expect(parseRegOutput('')).toBeNull();
  });
  it('strips whitespace and lower-cases the Linux file', () => {
    expect(parseLinuxMachineId('  4C4C4544004235108051B4C04F565431\n')).toBe('4c4c4544004235108051b4c04f565431');
    expect(parseLinuxMachineId(' \n')).toBeNull();
  });
});

describe('fileStorage', () => {
  it('stores one file per name with mode 0600 and replaces it', async () => {
    const storage = fileStorage(dir);
    expect(await storage.get('clavem-75')).toBeNull();
    await storage.set('clavem-75', '{"v":1}');
    await storage.set('clavem-75', '{"v":1,"key":"x"}');
    expect(await storage.get('clavem-75')).toBe('{"v":1,"key":"x"}');
    const names = await readdir(dir);
    expect(names).toEqual(['clavem-75.json']);
    if (process.platform !== 'win32') expect((await stat(join(dir, names[0]!))).mode & 0o777).toBe(0o600);
    await storage.delete('clavem-75');
    expect(await storage.get('clavem-75')).toBeNull();
    await storage.delete('clavem-75');
  });
  it('hands back a cut-off file as it is and a later write replaces it', async () => {
    await writeFile(join(dir, 'clavem-75.json'), '{"v":1,"ke');
    const storage = fileStorage(dir);
    expect(await storage.get('clavem-75')).toBe('{"v":1,"ke');
    await storage.set('clavem-75', '{"v":1}');
    expect(await readFile(join(dir, 'clavem-75.json'), 'utf8')).toBe('{"v":1}');
  });
  it('creates the directory and keeps names inside it', async () => {
    const storage = fileStorage(join(dir, 'a', 'b'));
    await storage.set('../evil', 'x');
    expect(await storage.get('../evil')).toBe('x');
    expect(await readdir(join(dir, 'a', 'b'))).toHaveLength(1);
  });
});

describe('Clavem (Node)', () => {
  const options = () => ({ productId: fixtures.productId, publicKey: fixtures.publicKey, dir });
  it('keeps one install id across two instances when no machine id can be read', async () => {
    const a = new Clavem({ ...options(), machineId: async () => null });
    const b = new Clavem({ ...options(), machineId: async () => null });
    const fa = await (a as any).fingerprint();
    const fb = await (b as any).fingerprint();
    expect(fa).toMatch(/^[0-9a-f]{64}$/);
    expect(fb).toBe(fa);
    const raw = JSON.parse(await readFile(join(dir, `clavem-${fixtures.productId}.json`), 'utf8'));
    expect(typeof raw.installId).toBe('string');
    expect(fa).toBe(createHash('sha256').update(`clavem:${fixtures.productId}:${raw.installId}`).digest('hex'));
  });
  it('uses the machine id when there is one', async () => {
    const c = new Clavem({ ...options(), machineId: async () => 'abc' });
    expect(await (c as any).fingerprint()).toBe(createHash('sha256').update(`clavem:${fixtures.productId}:abc`).digest('hex'));
  });
  it('honors fingerprintSalt', async () => {
    const c = new Clavem({ ...options(), fingerprintSalt: 'my-app', machineId: async () => 'abc' });
    expect(await (c as any).fingerprint()).toBe(createHash('sha256').update('my-app:abc').digest('hex'));
  });
  it('refuses a missing or non-string dir in the constructor, with a TypeError that names it', () => {
    const base = { productId: fixtures.productId, publicKey: fixtures.publicKey };
    for (const bad of [{}, { dir: 42 }, { dir: '' }, { dir: '   ' }, { dir: null }]) {
      expect(() => new Clavem({ ...base, ...bad } as any), JSON.stringify(bad)).toThrow(TypeError);
      expect(() => new Clavem({ ...base, ...bad } as any), JSON.stringify(bad)).toThrow(/dir/);
    }
    // A storage of its own needs no folder; a folder given anyway must still be text.
    expect(() => new Clavem({ ...base, storage: memoryStorage() } as any)).not.toThrow();
    expect(() => new Clavem({ ...base, storage: memoryStorage(), dir: 42 } as any)).toThrow(/dir/);
    expect(() => new Clavem({ ...base, dir })).not.toThrow();
  });
  it('sends the version of the operating system, not of the Darwin kernel', () => {
    const c = new Clavem({ ...options(), machineId: async () => 'abc' });
    expect((c as any).platform.deviceInfo().os_version).toBe(osVersion());
    if (process.platform === 'darwin') {
      const mac = parseSystemVersion(readFileSync('/System/Library/CoreServices/SystemVersion.plist', 'utf8'));
      expect(mac).toMatch(/^\d+\.\d+(\.\d+)?$/);
      expect(osVersion()).toBe(mac);
      expect(osVersion()).not.toBe(release()); // the kernel, such as 24.2.0 for macOS 15.2
    } else {
      expect(osVersion()).toBe(release());
    }
    // Electron's main process names the system's version itself.
    const electron = process as { getSystemVersion?: () => string };
    electron.getSystemVersion = () => '14.6.1';
    try {
      expect(osVersion()).toBe('14.6.1');
      expect((c as any).platform.deviceInfo().os_version).toBe('14.6.1');
    } finally {
      delete electron.getSystemVersion;
    }
  });
});

describe('SystemVersion.plist', () => {
  it('gives its ProductVersion', () => {
    const plist = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '\t<key>BuildID</key>',
      '\t<string>6B5C9A7E-2C26-11EF-9F49-3F6C5A1D2E01</string>',
      '\t<key>ProductBuildVersion</key>',
      '\t<string>24C101</string>',
      '\t<key>ProductName</key>',
      '\t<string>macOS</string>',
      '\t<key>ProductUserVisibleVersion</key>',
      '\t<string>15.2</string>',
      '\t<key>ProductVersion</key>',
      '\t<string>15.2</string>',
      '\t<key>iOSSupportVersion</key>',
      '\t<string>18.2</string>',
      '</dict>',
      '</plist>',
    ].join('\n');
    expect(parseSystemVersion(plist)).toBe('15.2');
    expect(parseSystemVersion(plist.replace('<string>15.2</string>\n\t<key>iOS', '<string>14.7.2</string>\n\t<key>iOS'))).toBe('14.7.2');
    expect(parseSystemVersion('<plist><dict><key>ProductName</key><string>macOS</string></dict></plist>')).toBeNull();
    expect(parseSystemVersion('<key>ProductVersion</key><string>  </string>')).toBeNull();
    expect(parseSystemVersion('')).toBeNull();
  });
});

describe('Ed25519 through node:crypto', () => {
  it('verifies the fixture tokens even when Web Crypto refuses Ed25519', async () => {
    const subtle = globalThis.crypto.subtle;
    vi.spyOn(subtle, 'importKey').mockRejectedValue(new Error('Ed25519 not supported'));
    const verify = nodeEd25519;
    const { decodeBase64Url } = await import('../src/token');
    const [prefix, payload, sig] = fixtures.tokens['active']!.split('.');
    const message = new TextEncoder().encode(`${prefix}.${payload}`);
    expect(await verify(decodeBase64Url(fixtures.publicKey), message, decodeBase64Url(sig!))).toBe(true);
    expect(await verify(decodeBase64Url(fixtures.otherPublicKey), message, decodeBase64Url(sig!))).toBe(false);
    const { verifyToken } = await import('../src/token');
    expect(await verifyToken(fixtures.tokens['active']!, fixtures.publicKey, verify)).not.toBeNull();
    expect(await verifyToken(fixtures.tokens['tampered']!, fixtures.publicKey, verify)).toBeNull();
  });
});
