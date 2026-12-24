import type { Platform } from '../src/client';
import { memoryStorage } from '../src/storage';
import { decodeBase64Url } from '../src/token';
import type { ClavemStorage } from '../src/types';
import type { Reply } from './fake-server';
import { answers, fixtures } from './load-fixtures';

/** What the trial and floating tests share: the License API's paths, a test platform, records and crafted tokens. */

export const RECORD = 'clavem-75';
export const ACTIVATE = '/v1/licenses/activate';
export const VALIDATE = '/v1/licenses/validate';
export const DEACTIVATE = '/v1/licenses/deactivate';
export const HEARTBEAT = '/v1/licenses/heartbeat';
export const BORROW = '/v1/licenses/borrow';
export const ADDON_CHECKOUT = '/v1/licenses/addon-checkout';
export const TRIAL_START = '/v1/trials/start';

export function platform(over: Partial<Platform> = {}): Platform {
  return {
    storage: memoryStorage(),
    fingerprint: async () => fixtures.fingerprint,
    deviceName: async () => "Ada's MacBook Pro",
    deviceInfo: () => ({ os: 'macos', os_version: '15.2' }),
    userAgent: 'clavem-js/1.0.0',
    ...over,
  };
}

export async function seed(storage: ClavemStorage, record: Record<string, unknown>): Promise<void> {
  await storage.set(RECORD, JSON.stringify({ v: 1, ...record }));
}

export async function stored(storage: ClavemStorage): Promise<Record<string, any>> {
  const raw = await storage.get(RECORD);
  return raw ? JSON.parse(raw) : {};
}

export function claimsOf(name: string): Record<string, any> {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(fixtures.tokens[name]!.split('.')[1]!)));
}

/** A fixture token with other claims (a claim set to undefined is left out). Only a client whose Ed25519 check accepts everything takes it. */
export function craft(name: string, patch: Record<string, unknown>): string {
  const [prefix, , signature] = fixtures.tokens[name]!.split('.');
  return `${prefix}.${Buffer.from(JSON.stringify({ ...claimsOf(name), ...patch })).toString('base64url')}.${signature}`;
}

export const acceptAll = async () => true;

/** A fixture token as the server's next answer would carry it, issued `seconds` later. Needs `acceptAll`. */
export function later(name: string, seconds: number): string {
  const c = claimsOf(name);
  return craft(name, { iat: c.iat + seconds, refresh_by: c.refresh_by + seconds, ...(c.lease_exp ? { lease_exp: c.lease_exp + seconds } : {}) });
}

export const body = (name: string) => answers[name]!.body as Record<string, any>;

/** An answer of the fixtures with another token in it. */
export const withToken = (name: string, token: string | null): Reply => ({ status: answers[name]!.status, body: { ...body(name), token } });
