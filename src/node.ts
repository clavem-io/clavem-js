import { createHash, createPublicKey, verify } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { hostname, release } from 'node:os';
import { join } from 'node:path';
import { USER_AGENT } from './api.js';
import { ClavemClient, fingerprintOf } from './client.js';
import type { Sha256 } from './key.js';
import type { Ed25519Verify } from './token.js';
import type { ClavemOptions, ClavemStorage } from './types.js';

export { ClavemClient } from './client.js';
export type { Platform } from './client.js';
export { normalizeLicenseKey } from './key.js';
export type { Sha256 } from './key.js';
export { localStorageStorage, memoryStorage } from './storage.js';
export type { Ed25519Verify } from './token.js';
export type {
  ActivateResult,
  BorrowResult,
  ClavemOptions,
  ClavemStorage,
  Entitlement,
  LicenseInfo,
  LicenseState,
  Reason,
  StoredDetails,
  TrialResult,
} from './types.js';

/** SHA-256 through node:crypto: Node 18 has no global Web Crypto. */
export const nodeSha256: Sha256 = async (data) => new Uint8Array(createHash('sha256').update(data).digest());

/** Ed25519 through node:crypto, from the raw 32-byte public key (a JWK of type OKP). Never touches a global. */
export const nodeEd25519: Ed25519Verify = async (publicKey, message, signature) => {
  const key = createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKey).toString('base64url') },
    format: 'jwk',
  });
  return verify(null, message, key, signature);
};

/** The fingerprint of a machine id: 64 lowercase hex characters of SHA-256 over the UTF-8 text `<salt>:<machine id>`. */
export function machineFingerprint(salt: string, machineId: string): Promise<string> {
  return fingerprintOf(salt, machineId, nodeSha256);
}

const clean = (text: string) => text.replace(/\s+/g, '').toLowerCase();

/** The IOPlatformUUID in the output of `ioreg -rd1 -c IOPlatformExpertDevice`, lower-cased, or null. */
export function parseIoreg(output: string): string | null {
  const line = output.split('IOPlatformUUID')[1]?.split('\n')[0];
  if (line === undefined) return null;
  const id = clean(line.replace(/[="]/g, ''));
  return id || null;
}

/** The MachineGuid in the output of `REG.exe QUERY … /v MachineGuid`, lower-cased, or null. */
export function parseRegOutput(output: string): string | null {
  const rest = output.split('REG_SZ')[1];
  if (rest === undefined) return null;
  const id = clean(rest);
  return id || null;
}

/** The content of /var/lib/dbus/machine-id or /etc/machine-id (also a kenv or sysctl answer), lower-cased, or null. */
export function parseLinuxMachineId(output: string): string | null {
  return clean(output) || null;
}

function run(file: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: 5000, windowsHide: true, encoding: 'utf8' }, (error, stdout) => resolve(error ? null : stdout));
    } catch {
      resolve(null);
    }
  });
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * The operating system's machine id, as `node-machine-id` returns it with `original: true`: the macOS IOPlatformUUID,
 * the Windows MachineGuid, the Linux machine-id file, the FreeBSD hardware UUID; lower-cased, whitespace removed.
 * Null when it cannot be read.
 */
export async function readMachineId(): Promise<string | null> {
  try {
    switch (process.platform) {
      case 'darwin': {
        // By its full path, here and below: an app started with another PATH would otherwise count as a new device.
        const out = await run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']);
        return out === null ? null : parseIoreg(out);
      }
      case 'win32': {
        const windir = process.env.windir ?? process.env.SystemRoot ?? 'C:\\Windows';
        const query = ['QUERY', 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'];
        const reg = `${windir}\\System32\\REG.exe`;
        const wow = process.arch === 'ia32' && process.env.PROCESSOR_ARCHITEW6432 !== undefined;
        const out = wow ? await run(`${windir}\\sysnative\\cmd.exe`, ['/c', reg, ...query]) : await run(reg, query);
        return out === null ? null : parseRegOutput(out);
      }
      case 'linux': {
        const text = (await readText('/var/lib/dbus/machine-id')) ?? (await readText('/etc/machine-id'));
        return text === null ? null : parseLinuxMachineId(text);
      }
      case 'freebsd': {
        const out = (await run('/bin/kenv', ['-q', 'smbios.system.uuid'])) ?? (await run('/sbin/sysctl', ['-n', 'kern.hostuuid']));
        return out === null ? null : parseLinuxMachineId(out);
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let counter = 0;

/**
 * A storage in a folder: one JSON file per name, mode 0600, written to a temporary file in the same folder and then
 * renamed over the old one. Windows can refuse a rename while a scanner holds the file; that is retried briefly.
 */
export function fileStorage(dir: string): ClavemStorage {
  const path = (name: string) => join(dir, `${encodeURIComponent(name).replace(/\./g, '%2E')}.json`);
  return {
    async get(name) {
      try {
        return await readFile(path(name), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    async set(name, value) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const target = path(name);
      const temp = `${target}.${process.pid}.${Date.now()}.${counter++}.tmp`;
      try {
        await writeFile(temp, value, { mode: 0o600 });
        await chmod(temp, 0o600).catch(() => undefined);
        for (let attempt = 0; ; attempt++) {
          try {
            await rename(temp, target);
            return;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (attempt >= 6 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error;
            await sleep(20 * (attempt + 1));
          }
        }
      } catch (error) {
        await unlink(temp).catch(() => undefined);
        throw error;
      }
    },
    async delete(name) {
      try {
        await unlink(path(name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
  };
}

const OS_NAMES: Record<string, string> = { darwin: 'macos', win32: 'windows', linux: 'linux' };

/** The ProductVersion in the text of macOS's /System/Library/CoreServices/SystemVersion.plist, such as 15.2, or null. */
export function parseSystemVersion(plist: string): string | null {
  const version = /<key>ProductVersion<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1]?.trim();
  return version || null;
}

/** The macOS version, read once: it does not change while the process runs. */
let macVersion: string | null | undefined;

/**
 * The version of the operating system, sent as `os_version`: what Electron's main process names, the macOS version
 * from SystemVersion.plist on a Mac (`os.release()` gives the Darwin kernel's, such as 24.2.0 for macOS 15.2), and
 * `os.release()` elsewhere and as the fallback.
 */
export function osVersion(): string {
  const electron = (process as { getSystemVersion?: () => unknown }).getSystemVersion;
  if (typeof electron === 'function') {
    try {
      const version = electron.call(process);
      if (typeof version === 'string' && version.trim() !== '') return version.trim();
    } catch {
      // Analytics never stop a license check.
    }
  }
  if (process.platform === 'darwin') {
    if (macVersion === undefined) {
      try {
        macVersion = parseSystemVersion(readFileSync('/System/Library/CoreServices/SystemVersion.plist', 'utf8'));
      } catch {
        macVersion = null;
      }
    }
    if (macVersion) return macVersion;
  }
  return release();
}

const DIR_ERROR = "Clavem: dir must be the folder for the license record, such as Electron's app.getPath('userData'), as text.";

/** The storage of the Node entry: the app's own, or a file inside `dir`. A `dir` that is missing (without a storage) or not text is refused. */
function nodeStorage(options: ClavemNodeOptions): ClavemStorage | undefined {
  // Options that are not an object are refused by ClavemClient, with its own message.
  if (typeof options !== 'object' || options === null) return undefined;
  const { dir, storage } = options as { dir?: unknown; storage?: ClavemStorage };
  if (storage !== undefined && dir === undefined) return storage;
  if (typeof dir !== 'string' || dir.trim() === '') throw new TypeError(DIR_ERROR);
  return storage ?? fileStorage(dir);
}

export interface ClavemNodeOptions extends ClavemOptions {
  /** The folder for the license record, such as Electron's `app.getPath('userData')`. Used unless `storage` is given. */
  dir: string;
  /** Replaces the machine id reader (tests). */
  machineId?: () => Promise<string | null>;
}

/**
 * The SDK for Node, Bun and Electron's main process. The device is recognized by the operating system's machine id
 * (the install id kept in the record when it cannot be read), and the record lives in a file inside `dir`.
 */
export class Clavem extends ClavemClient {
  constructor(options: ClavemNodeOptions) {
    // The platform's functions run only after construction, when `self.client` is set.
    const self: { client?: Clavem } = {};
    super(options, {
      storage: nodeStorage(options)!,
      fingerprint: async () => {
        const id = await (options.machineId ?? readMachineId)();
        return machineFingerprint(self.client!.salt(), id || (await self.client!.installId()));
      },
      deviceName: async () => hostname().slice(0, 120),
      deviceInfo: () => {
        const os = OS_NAMES[process.platform];
        return { ...(os ? { os } : {}), os_version: osVersion() };
      },
      ed25519: nodeEd25519,
      sha256: nodeSha256,
      userAgent: USER_AGENT,
    });
    self.client = this;
  }
}

