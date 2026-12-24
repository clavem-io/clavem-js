import type { ClavemStorage, StoredDetails } from './types.js';

/**
 * Everything the SDK keeps for one product, as JSON under the name `clavem-<productId>`. Only `v` is always there.
 * `key` with `instanceId` and `token` is this device's activation; `keptKey` is a key whose activation was removed
 * (kept only to fill in the field again); `installId` names this installation when no machine id can be read.
 */
export interface StoredRecord {
  v: 1;
  key?: string;
  instanceId?: string;
  token?: string;
  /** The highest `iat` this SDK ever verified for the stored key. A clock below it was moved back. */
  maxIat?: number;
  /** A floating seat's heartbeat interval, from the last answer. */
  heartbeatSeconds?: number;
  /** A borrowed floating seat's end, as the server sent it (ISO 8601). */
  borrowedUntil?: string;
  details?: StoredDetails;
  keptKey?: string;
  installId?: string;
}

export function recordName(productId: number): string {
  return `clavem-${productId}`;
}

/** A storage that forgets everything when the process ends. */
export function memoryStorage(): ClavemStorage {
  const items = new Map<string, string>();
  return {
    get: (name) => items.get(name) ?? null,
    set: (name, value) => void items.set(name, value),
    delete: (name) => void items.delete(name),
  };
}

interface WebStorage {
  getItem(name: string): string | null;
  setItem(name: string, value: string): void;
  removeItem(name: string): void;
}

/** The runtime's localStorage, looked up on every call; access may throw (a sandboxed frame), and that throw is passed on. */
function webStorage(): WebStorage {
  const storage = (globalThis as { localStorage?: WebStorage }).localStorage;
  if (!storage) throw new Error('localStorage is not available in this runtime.');
  return storage;
}

/** A storage in the browser's localStorage, each name with `prefix` in front. */
export function localStorageStorage(prefix = ''): ClavemStorage {
  return {
    get: (name) => webStorage().getItem(prefix + name),
    set: (name, value) => webStorage().setItem(prefix + name, value),
    delete: (name) => webStorage().removeItem(prefix + name),
  };
}

type Loose = Record<string, unknown>;

const isObject = (value: unknown): value is Loose => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const numberOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** Only the string values of an object. */
export function stringEntries(value: Loose): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, v] of Object.entries(value)) if (typeof v === 'string') out[name] = v;
  return out;
}

function decodeDetails(value: unknown): StoredDetails | undefined {
  if (!isObject(value)) return undefined;
  const details: StoredDetails = {};
  const { trial, seats, metadata } = value;
  if (isObject(trial)) {
    details.trial = { endsAt: textOrNull(trial.endsAt), daysLeft: numberOrNull(trial.daysLeft), buyUrl: textOrNull(trial.buyUrl) };
  }
  if (isObject(seats)) {
    details.seats = { total: numberOrNull(seats.total), inUse: numberOrNull(seats.inUse), assigned: numberOrNull(seats.assigned) };
  }
  if (isObject(metadata)) details.metadata = stringEntries(metadata);
  return Object.keys(details).length > 0 ? details : undefined;
}

/**
 * The record a stored text holds. Anything unreadable (cut-off JSON, not an object, another `v`) is nothing stored,
 * `{ v: 1 }`, keeping only the install id when it can be read so the device stays the same device. Each field of
 * the wrong type is dropped on its own.
 */
export function decodeRecord(raw: string | null | undefined): StoredRecord {
  if (typeof raw !== 'string') return { v: 1 };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { v: 1 };
  }
  if (!isObject(value)) return { v: 1 };
  const installId = text(value.installId);
  if (value.v !== 1) return installId ? { v: 1, installId } : { v: 1 };

  const record: StoredRecord = { v: 1 };
  const key = text(value.key);
  const instanceId = text(value.instanceId);
  const token = text(value.token);
  const keptKey = text(value.keptKey);
  const borrowedUntil = text(value.borrowedUntil);
  const details = decodeDetails(value.details);
  if (key) record.key = key;
  if (instanceId) record.instanceId = instanceId;
  if (token) record.token = token;
  if (typeof value.maxIat === 'number' && Number.isFinite(value.maxIat)) record.maxIat = value.maxIat;
  if (typeof value.heartbeatSeconds === 'number' && Number.isFinite(value.heartbeatSeconds) && value.heartbeatSeconds > 0) {
    record.heartbeatSeconds = value.heartbeatSeconds;
  }
  if (borrowedUntil) record.borrowedUntil = borrowedUntil;
  if (details) record.details = details;
  if (keptKey) record.keptKey = keptKey;
  if (installId) record.installId = installId;
  return record;
}

export function encodeRecord(record: StoredRecord): string {
  return JSON.stringify(record);
}

/** True when the record holds nothing but its version: the stored entry can be deleted. */
export function isEmptyRecord(record: StoredRecord): boolean {
  return Object.entries(record).every(([name, value]) => name === 'v' || value === undefined);
}
