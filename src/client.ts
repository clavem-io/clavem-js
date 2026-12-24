import { CODE_REASONS, detailsFrom, heartbeatSecondsFrom, isObject, LOCAL_HOSTS, numberOrNull, openableUrl, refusalReason, text } from './answers.js';
import type { Loose } from './answers.js';
import { Api } from './api.js';
import type { ApiResult } from './api.js';
import { borrowedUntilFrom, classifyBorrow, classifyHeartbeat, HeartbeatSchedule, isBorrowed, seatOf } from './floating.js';
import { keyHash, normalizeLicenseKey } from './key.js';
import type { Sha256 } from './key.js';
import { defaultMessage, NONE_STATE, stateFromToken } from './state.js';
import type { TokenStateResult } from './state.js';
import { decodeRecord, encodeRecord, isEmptyRecord, recordName } from './storage.js';
import type { StoredRecord } from './storage.js';
import { decodeBase64Url, verifyToken } from './token.js';
import type { Claims, Ed25519Verify } from './token.js';
import { classifyTrial, endedReason, LICENSE_ACTIVE, trialKeyFrom } from './trial.js';
import type {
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

/** What a runtime supplies: where to store, how to name and recognize this device, and how to verify. */
export interface Platform {
  storage: ClavemStorage;
  /** This device's fingerprint: the same text on the same machine, every time. */
  fingerprint: () => Promise<string>;
  deviceName: () => Promise<string>;
  deviceInfo: () => { os?: string; os_version?: string };
  /** For runtimes whose Web Crypto lacks Ed25519. */
  ed25519?: Ed25519Verify;
  /** For runtimes without Web Crypto (Node 18 without a flag). */
  sha256?: Sha256;
  /** Sent as the User-Agent header; leave out where the runtime refuses it (browsers). */
  userAgent?: string;
}

const DEFAULT_API_BASE = 'https://clavem.io';
const DAY_MS = 86_400_000;
/** The daily check runs within this long after midnight UTC, so that apps do not all ask at once. */
const SPREAD_MS = 3 * 3_600_000;
const MAX_DEVICE_NAME = 120;
const MAX_FINGERPRINT = 200;

const noop = () => undefined;

function hex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

const webCryptoSha256: Sha256 = async (data) => {
  const subtle = (globalThis as { crypto?: { subtle?: { digest(a: string, d: BufferSource): Promise<ArrayBuffer> } } }).crypto?.subtle;
  if (!subtle) throw new Error('Web Crypto is not available in this runtime: pass a sha256 function.');
  return new Uint8Array(await subtle.digest('SHA-256', data as BufferSource));
};

/** The built-in fingerprint: 64 lowercase hex characters of SHA-256 over the UTF-8 text `<salt>:<machine id>`. */
export async function fingerprintOf(salt: string, machineId: string, sha256: Sha256 = webCryptoSha256): Promise<string> {
  return hex(await sha256(new TextEncoder().encode(`${salt}:${machineId}`)));
}

/** A random version 4 UUID, the install id of a device whose machine id cannot be read. */
export function randomId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof c?.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const h = hex(bytes);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function isPublicKey(value: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return false;
  try {
    return decodeBase64Url(value).length === 32;
  } catch {
    return false;
  }
}

/** The API base without a trailing slash: https, or plain http on this machine only. */
function apiBaseOf(value: unknown): string {
  if (value === undefined) return DEFAULT_API_BASE;
  const refuse = () => new TypeError('Clavem: apiBase must be an https address; plain http only for localhost, 127.0.0.1 and [::1].');
  if (typeof value !== 'string') throw refuse();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw refuse();
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))) throw refuse();
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

/** A device name the server takes: trimmed, at most 120 characters, never a lone half of a surrogate pair. */
function deviceNameOf(value: unknown): string {
  let name = typeof value === 'string' ? value.trim() : '';
  if (name.length > MAX_DEVICE_NAME) {
    name = name.slice(0, MAX_DEVICE_NAME);
    const last = name.charCodeAt(name.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) name = name.slice(0, -1);
    name = name.trim();
  }
  return name || 'Device';
}

/** A fingerprint the server takes: text of 1 to 200 characters once trimmed; null for anything else. */
function usableFingerprint(value: unknown): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed !== '' && trimmed.length <= MAX_FINGERPRINT ? trimmed : null;
}

/** The record without its undefined fields. */
function compact(record: StoredRecord): StoredRecord {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(record)) if (value !== undefined) out[name] = value;
  return out as unknown as StoredRecord;
}

/** A device limit: the code, or (a server from before the code) the usage at the limit of a working license. */
function isDeviceLimit(code: unknown, license: Loose): boolean {
  if (code === 'device_limit') return true;
  if (code !== undefined && code !== null) return false;
  const { status, activation_limit: limit, activation_usage: usage } = license;
  return (status === 'active' || status === 'inactive') && typeof limit === 'number' && typeof usage === 'number' && usage >= limit;
}

function refused(reason: Reason, message: string | null): Extract<ActivateResult, { outcome: 'refused' }> {
  return { outcome: 'refused', reason, message: message ?? defaultMessage(reason) ?? '' };
}

/** A valid:false verdict without a code: the token's status says why; a working status is only signed beyond a sandbox's cap. */
function statusReason(status: Claims['status']): Reason {
  return status === 'expired' || status === 'disabled' ? status : 'sandbox_full';
}

/**
 * What a change listener compares: everything but `source` (a token answering what the server said is no change) and
 * `license.refreshBy` (it moves with every server answer, and decides nothing until it passes, when the reason changes).
 */
function signature(state: LicenseState): string {
  return JSON.stringify({ ...state, source: undefined, license: state.license && { ...state.license, refreshBy: undefined } });
}

const STORAGE_WARNING =
  'Clavem: the license record could not be written to the configured storage, so the latest verdict holds in memory only until the app quits.';
const UNVERIFIED_WARNING =
  "Clavem: the license token in the server's answer could not be verified. Check that publicKey and productId belong to the same product (a sandbox product has its own), and that this runtime supports Ed25519 or a platform ed25519 function is passed.";
const FINGERPRINT_ERROR =
  'Clavem: the fingerprint option gave no usable fingerprint. It must give the same text of 1 to 200 characters on this machine every time.';

type LocalView = TokenStateResult & { claims: Claims | null };
interface ServerView {
  token: string;
  claims: Claims;
  result: TokenStateResult;
}

/**
 * An activation the server granted, not yet stored: the caller decides whether storing comes before the verdict. A
 * refusal from a token that checked out (a test license) carries that token's state, so a check() can show its license.
 * `unclear` marks an answer the SDK does not know (any other 4xx): a typed key is refused with the server's words, a
 * stored one stays, as only a 404 says that a key does not exist.
 */
type Activation =
  | { outcome: 'activated'; state: LicenseState; record: StoredRecord }
  | (Extract<ActivateResult, { outcome: 'refused' }> & { state?: LicenseState; unclear?: boolean })
  | Exclude<ActivateResult, { outcome: 'activated' | 'refused' }>;

/**
 * The license of one product on this device: the launch-time check, activation, deactivation, the daily check and
 * change events. Operations that touch the stored record run one at a time, in the order they were called; calls to
 * `check()` made while one is pending share it.
 */
export class ClavemClient {
  protected readonly productId: number;
  protected readonly publicKey: string;
  protected readonly allowTestLicenses: boolean;
  protected readonly platform: Platform;
  protected readonly storage: ClavemStorage;
  protected readonly api: Api;
  /** Milliseconds since the epoch. */
  protected readonly now: () => number;
  /** The record as last read or written; operations read it afresh before they act. */
  protected record: StoredRecord = { v: 1 };

  private readonly options: ClavemOptions;
  private readonly recordKey: string;
  private current: LicenseState = NONE_STATE;
  private readonly listeners = new Set<(state: LicenseState) => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private pendingCheck: { force: boolean; promise: Promise<LicenseState> } | null = null;
  private dailyTimer: ReturnType<typeof setTimeout> | null = null;
  /** A floating seat's heartbeats. In the background nobody awaits one: a failure (storage, say) never becomes an unhandled rejection, and they go on. */
  private readonly heartbeats = new HeartbeatSchedule(() => {
    this.exclusive(() => this.runHeartbeat()).catch(() => this.armHeartbeat(true));
  });
  private closed = false;
  private loaded = false;
  private fingerprintValue: string | null = null;
  private keyHashMemo: { key: string; hash: string } | null = null;
  private readonly warned = new Set<string>();
  /** A write failed: the record in memory stands in for the storage until a write succeeds. */
  private unsaved = false;

  constructor(options: ClavemOptions, platform: Platform) {
    if (typeof options !== 'object' || options === null) throw new TypeError('Clavem: pass the options, with productId and publicKey.');
    const { productId } = options;
    if (typeof productId !== 'number' || !Number.isSafeInteger(productId) || productId <= 0) {
      throw new TypeError('Clavem: productId must be the product id from the Developers page, a whole number such as 75.');
    }
    const publicKey = typeof options.publicKey === 'string' ? options.publicKey.trim() : '';
    if (!isPublicKey(publicKey)) {
      throw new TypeError("Clavem: publicKey must be the product's public key from the Developers page, 43 characters of base64url.");
    }
    const apiBase = apiBaseOf(options.apiBase);
    if (options.fetch !== undefined ? typeof options.fetch !== 'function' : typeof fetch !== 'function') {
      throw new TypeError('Clavem: this runtime has no fetch. Pass one as the fetch option.');
    }
    const storage = options.storage ?? platform?.storage;
    if (!storage || typeof storage.get !== 'function' || typeof storage.set !== 'function' || typeof storage.delete !== 'function') {
      throw new TypeError('Clavem: storage must have get, set and delete.');
    }
    const fp = options.fingerprint;
    if (fp !== undefined && typeof fp !== 'function' && !(typeof fp === 'string' && fp.trim() !== '' && fp.trim().length <= MAX_FINGERPRINT)) {
      throw new TypeError('Clavem: fingerprint must be text of 1 to 200 characters, or a function that returns it.');
    }

    this.options = options;
    this.productId = productId;
    this.publicKey = publicKey;
    this.allowTestLicenses = options.allowTestLicenses === true;
    this.platform = platform;
    this.storage = storage;
    this.recordKey = recordName(productId);
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.api = new Api({
      fetch: options.fetch ?? ((input, init) => fetch(input, init)),
      apiBase,
      userAgent: platform.userAgent,
      now: this.now,
    });
  }

  /** The last verdict. `none` until the first `check()`. */
  get state(): LicenseState {
    return this.current;
  }

  /** A key whose activation on this device was removed, kept only to fill in the field again. */
  get keptKey(): string | null {
    return this.record.keptKey ?? null;
  }

  /**
   * The launch-time flow: answers from the stored token when Clavem answered today, otherwise asks the server, and
   * without an answer lets the stored token decide until its `refresh_by`. `force` always asks. After `close()` it
   * asks nothing and answers the last state.
   */
  check(options: { force?: boolean } = {}): Promise<LicenseState> {
    if (this.closed) return Promise.resolve(this.current);
    const force = options?.force === true;
    const pending = this.pendingCheck;
    if (pending && (pending.force || !force)) return pending.promise;
    const entry = { force, promise: this.exclusive(() => this.runCheck(force)) };
    this.pendingCheck = entry;
    const settle = () => {
      if (this.pendingCheck === entry) this.pendingCheck = null;
      this.scheduleDaily();
      this.armHeartbeat(false);
    };
    entry.promise.then(settle, settle);
    return entry.promise;
  }

  /**
   * Activates this device with a key and stores the activation, replacing whatever was stored. The activation is
   * stored before it becomes the state: a storage that fails rejects the call and leaves the state as it was (the
   * same fingerprint gets the same seat back on the next try). After `close()`: `no_answer`, and nothing is asked;
   * an activation granted after `close()` is discarded.
   */
  activate(key: string): Promise<ActivateResult> {
    if (typeof key !== 'string') return Promise.reject(new TypeError('Clavem: activate(key) takes the license key as text.'));
    if (this.closed) return Promise.resolve({ outcome: 'no_answer', retryAfter: null });
    this.afterThis();
    return this.exclusive(async () => {
      if (this.closed) return { outcome: 'no_answer', retryAfter: null };
      await this.load();
      const normalized = normalizeLicenseKey(key);
      if (normalized === '') return refused('not_found', 'Enter a license key.');
      const result = await this.activateKey(normalized);
      // A refusal changes nothing stored and is answered as it is (without the state a check() would show).
      if (result.outcome === 'refused') return refused(result.reason, result.message);
      if (result.outcome !== 'activated') return result;
      // Decided before anything is stored: a grant that comes in after close() is discarded.
      if (this.closed) return { outcome: 'no_answer', retryAfter: null };
      await this.save(result.record);
      this.commit(result.state);
      this.scheduleDaily();
      this.armHeartbeat(true);
      return { outcome: 'activated', state: result.state };
    });
  }

  /**
   * Frees this device's seat and forgets the license, the kept key included. False when the server could not be
   * reached: then nothing changes. Once the server confirmed it, the license is forgotten and written so even if
   * `close()` came in between. A heartbeat out when it is called stores nothing. After `close()` a new call asks
   * nothing and answers false.
   */
  deactivate(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    this.afterThis();
    return this.whileReleasing(async () => {
      if (this.closed) return false;
      const record = await this.load();
      if (record.key && record.instanceId) {
        const answer = await this.api.post('/v1/licenses/deactivate', {
          license_key: record.key,
          product_id: this.productId,
          instance_id: record.instanceId,
        });
        if (answer.kind !== 'answer' || (answer.status !== 200 && answer.status !== 404)) return false;
      }
      this.stopDaily();
      this.commit(NONE_STATE);
      await this.keep(this.forgotten());
      return true;
    });
  }

  /**
   * Starts this device's free trial, or gets back the one it already has, and stores it like any license, in place of
   * what was stored. A working license that is not a trial is never replaced: then `unavailable`, and nothing is asked
   * (a stray "Start trial" must not drop a paid key). `email` is sent only when given, for products that ask for one.
   * A trial started or resumed is stored before it becomes the state, as an activation is; one that ended is the state
   * at once and then written, even if `close()` came in between. After `close()`: `no_answer`, and nothing is asked.
   */
  startTrial(options: { email?: string } = {}): Promise<TrialResult> {
    const email: unknown = options?.email;
    if (email !== undefined && email !== null && typeof email !== 'string') {
      return Promise.reject(new TypeError('Clavem: startTrial({ email }) takes the email address as text.'));
    }
    if (this.closed) return Promise.resolve({ outcome: 'no_answer', retryAfter: null });
    this.afterThis();
    return this.exclusive(async () => {
      if (this.closed) return { outcome: 'no_answer', retryAfter: null };
      await this.load();
      if (await this.holdsLicense()) return { outcome: 'unavailable', message: LICENSE_ACTIVE };
      const given = typeof email === 'string' ? email.trim() : '';
      const answer = await this.api.post('/v1/trials/start', {
        product_id: this.productId,
        fingerprint: await this.fingerprint(),
        instance_name: deviceNameOf(await this.deviceName()),
        ...(given !== '' ? { email: given } : {}),
        ...this.deviceFields(),
      });
      const verdict = classifyTrial(answer);
      if (verdict.kind === 'result') return verdict.result;
      const key = trialKeyFrom(verdict.body);
      if (!key) return { outcome: 'no_answer', retryAfter: null };
      return verdict.kind === 'granted' ? this.trialGranted(verdict.outcome, key, verdict.body) : this.trialEnded(key, verdict.body);
    });
  }

  /**
   * Gives this device's floating seat back, so another machine can take it at once (call it when the app quits).
   * The key stays: the next `check()` takes a seat again. True once the seat is free (also when the server had let
   * it go already), and when no floating seat is held (a device license keeps its activation; `deactivate()` moves
   * it). False when the server could not be reached: then nothing changes and the heartbeats go on. A heartbeat out
   * when it is called stores nothing, and none is sent after it. After `close()` a new call asks nothing and answers false.
   */
  release(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    this.afterThis();
    return this.whileReleasing(async () => {
      if (this.closed) return false;
      const record = await this.load();
      const key = record.key;
      if (!seatOf(record) || !key) return true;
      const local = await this.localView(key, record);
      const answer = await this.api.post('/v1/licenses/deactivate', {
        license_key: key,
        product_id: this.productId,
        instance_id: record.instanceId,
      });
      if (answer.kind !== 'answer' || (answer.status !== 200 && answer.status !== 404)) return false;
      // The seat is free: forgotten and written even if close() came in between. The daily check would take it again.
      this.stopDaily();
      await this.verdict(this.stateOf('lease_ended', 'none', null, false, local.state.license), this.withoutActivation());
      return true;
    });
  }

  /**
   * Keeps this device's floating seat for `hours` (1 to the product's longest borrow) for work offline: no heartbeat
   * is sent until the borrow ends, and the token works offline until then. `refused` carries the server's code
   * (`borrow_disabled`, `borrow_too_long`, `instance_not_found`, `not_floating`), or null when the answer's token does
   * not unlock (a test license in a build that refuses them); then nothing changes, nor without an answer. A borrow is
   * stored before it becomes the state: a storage that fails rejects the call.
   */
  borrow(hours: number): Promise<BorrowResult> {
    if (typeof hours !== 'number' || !Number.isSafeInteger(hours) || hours < 1) {
      return Promise.reject(new TypeError('Clavem: borrow(hours) takes a whole number of hours, at least 1.'));
    }
    if (this.closed) return Promise.resolve({ outcome: 'no_answer' });
    this.afterThis();
    return this.exclusive(async () => {
      if (this.closed) return { outcome: 'no_answer' };
      const record = await this.load();
      const key = record.key;
      if (!key || !record.instanceId) return { outcome: 'refused', code: null, message: 'There is no floating seat on this device to borrow.' };
      const local = await this.localView(key, record);
      const answer = await this.api.post('/v1/licenses/borrow', { license_key: key, product_id: this.productId, instance_id: record.instanceId, hours });
      const verdict = classifyBorrow(answer);
      if (verdict.kind === 'result') return verdict.result;
      const details = detailsFrom(verdict.body);
      const view = await this.serverView(verdict.body.token, key, details, this.record.instanceId ?? null, this.floor(local));
      // Its token decides, as every answer's: one that does not check out, is not newer, or names another device is no verdict.
      if (!view || view.result.copied) return { outcome: 'no_answer' };
      const state = view.result.state;
      // A verdict that does not unlock (a test license in a build that refuses them) is refused: nothing changes.
      if (!state.licensed) return { outcome: 'refused', code: null, message: state.message ?? '' };
      // Decided before anything is stored: a grant that comes in after close() is discarded.
      if (!this.counts(state, true)) return { outcome: 'no_answer' };
      const until = borrowedUntilFrom(verdict.body) ?? new Date(view.claims.refresh_by * 1000).toISOString();
      const next: StoredRecord = {
        ...this.record,
        token: view.token,
        maxIat: view.claims.iat,
        heartbeatSeconds: heartbeatSecondsFrom(verdict.body) ?? this.record.heartbeatSeconds,
        borrowedUntil: until,
        details,
      };
      await this.save(next);
      this.commit(state);
      this.armHeartbeat(true);
      return { outcome: 'borrowed', until: new Date(until) };
    });
  }

  /**
   * Where the customer buys an add-on (its key, such as `themes`) for the stored license: an https address to open in
   * the browser. Null when the server says no (an add-on this license is not offered, the key of a person on a seat),
   * without an answer, with no key stored, and after `close()`.
   */
  addonCheckoutUrl(addon: string): Promise<string | null> {
    if (typeof addon !== 'string') return Promise.reject(new TypeError('Clavem: addonCheckoutUrl(addon) takes the add-on key as text.'));
    if (this.closed) return Promise.resolve(null);
    return this.exclusive(async () => {
      if (this.closed) return null;
      const { key } = await this.load();
      const name = addon.trim();
      if (!key || name === '') return null;
      const answer = await this.api.post('/v1/licenses/addon-checkout', { license_key: key, product_id: this.productId, addon: name });
      return answer.kind === 'answer' && answer.status === 200 ? openableUrl(answer.body.url) : null;
    });
  }

  /** True when the license works and the entitlement is on: true, a number other than 0, or non-empty text or list. */
  has(name: string): boolean {
    const value = this.entitlement(name);
    return Array.isArray(value) ? value.length > 0 : Boolean(value);
  }

  /** An entitlement of a working license; undefined when the license does not work or has none of that name. */
  entitlement(name: string): Entitlement | undefined {
    const { licensed, license } = this.current;
    if (!licensed || !license) return undefined;
    return Object.prototype.hasOwnProperty.call(license.entitlements, name) ? license.entitlements[name] : undefined;
  }

  /**
   * Calls `listener` with each new state that differs from the last (a change of `source` or `license.refreshBy`
   * alone does not count: they move with every answer). Returns the function that stops it.
   */
  onChange(listener: (state: LicenseState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Stops the daily check and the heartbeats, ends a 503's retry wait, drops every listener and sends no new request.
   * An answer that comes in later counts only when it takes the license away (a refusal, or a confirmed deactivation
   * or release): that is still committed and written, so a license the server refused never survives on disk. A late
   * grant is discarded.
   */
  close(): void {
    this.closed = true;
    this.stopDaily();
    this.heartbeats.stop();
    this.api.close();
    this.listeners.clear();
  }

  /* ------------------------------------------------------------------ for the runtimes and later flows */

  /**
   * Called by an operation that changes the license (activate, deactivate) before it is queued: a `check()` asked for
   * from now on runs after it instead of joining a check from before it.
   */
  protected afterThis(): void {
    this.pendingCheck = null;
  }

  /** Runs `task` after every operation called before it has finished, whatever they came to. */
  protected exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(noop, noop);
    return run;
  }

  protected async load(): Promise<StoredRecord> {
    // After a failed write the record in memory stands in for the storage, so an older stored record can never undo
    // a verdict the server gave in this session.
    if (this.unsaved) return this.record;
    this.record = decodeRecord(await this.storage.get(this.recordKey));
    this.loaded = true;
    return this.record;
  }

  /** Writes the record (an empty one is deleted) and only then takes it as the record in memory. Throws what the storage throws. */
  protected async save(record: StoredRecord): Promise<void> {
    const next = compact(record);
    // A new token is a fresh answer of the server: the clock is judged anew from now on (a wrong clock that was ahead once heals).
    if (next.token && next.token !== this.record.token) await this.resetClock();
    if (isEmptyRecord(next)) {
      await this.storage.delete(this.recordKey);
      await this.resetClock();
    }
    else await this.storage.set(this.recordKey, encodeRecord(next));
    this.record = next;
    this.unsaved = false;
  }

  /**
   * The write that follows a verdict already committed (check() and deactivate()). It always happens once the verdict
   * was accepted, even if a listener called close() during the commit. A storage that fails never undoes the verdict:
   * the record is kept in memory, stands in for the storage until a write succeeds, and the failure is reported once.
   */
  protected async keep(record: StoredRecord): Promise<void> {
    const next = compact(record);
    if (!this.unsaved && encodeRecord(next) === encodeRecord(this.record)) return;
    try {
      await this.save(next);
    } catch {
      this.record = next;
      this.unsaved = true;
      this.warnOnce(STORAGE_WARNING);
    }
  }

  /** One `console.warn` per message and client. Messages never carry a key, a token or the public key. */
  protected warnOnce(message: string): void {
    if (this.warned.has(message)) return;
    this.warned.add(message);
    if (typeof console !== 'undefined' && typeof console.warn === 'function') console.warn(message);
  }

  /**
   * Whether a verdict still counts, decided once before it is committed. A refusal from the server (any unlicensed
   * verdict) always counts, and is committed and written even after close(). A grant, and whatever the stored token
   * says on its own (`fromServer` false), count only before close().
   */
  protected counts(state: LicenseState, fromServer: boolean): boolean {
    return !this.closed || (fromServer && !state.licensed);
  }

  /**
   * Takes a new state and tells the listeners when it differs from the last (after close() there are none). Callers
   * decide with `counts()` first whether the state is taken at all.
   */
  protected commit(state: LicenseState): LicenseState {
    const before = this.current;
    this.current = state;
    if (signature(before) !== signature(state)) {
      for (const listener of [...this.listeners]) {
        try {
          listener(state);
        } catch (error) {
          // A listener's mistake is reported like any uncaught error, and never stops the SDK or the other listeners.
          queueMicrotask(() => {
            throw error;
          });
        }
      }
    }
    return state;
  }

  /** The salt of the built-in fingerprint. */
  protected salt(): string {
    return this.options.fingerprintSalt ?? `clavem:${this.productId}`;
  }

  /** This installation's random id, made and stored the first time it is needed. */
  protected async installId(): Promise<string> {
    if (!this.loaded) await this.load();
    if (this.record.installId) return this.record.installId;
    const installId = randomId();
    await this.save({ ...this.record, installId });
    return installId;
  }

  /**
   * The fingerprint this device sends and its tokens carry, never empty. The app's own (`options.fingerprint`) fails
   * closed: when it gives nothing usable (not text of 1 to 200 characters) or throws, the operation rejects and
   * nothing is kept, so the next call asks it again; it never falls back to the install id, which copied data
   * carries along. Only the platform's built-in fingerprint falls back to the install id. Kept once it worked.
   */
  protected async fingerprint(): Promise<string> {
    if (this.fingerprintValue !== null) return this.fingerprintValue;
    const source = this.options.fingerprint;
    if (source !== undefined) {
      let value: unknown;
      try {
        value = typeof source === 'string' ? source : await source();
      } catch (error) {
        throw new Error(FINGERPRINT_ERROR, { cause: error });
      }
      const own = usableFingerprint(value);
      if (own === null) throw new Error(FINGERPRINT_ERROR);
      this.fingerprintValue = own;
      return own;
    }
    const builtIn = usableFingerprint(await this.platform.fingerprint());
    this.fingerprintValue = builtIn ?? (await fingerprintOf(this.salt(), await this.installId(), this.platform.sha256));
    return this.fingerprintValue;
  }

  /** `app_version`, `os` and `os_version`, unless the app turned them off. */
  protected deviceFields(): Record<string, string> {
    if (this.options.sendDeviceInfo === false) return {};
    const fields: Record<string, string> = {};
    const appVersion = this.options.appVersion;
    if (typeof appVersion === 'string' && appVersion.trim() !== '') fields.app_version = appVersion.trim();
    let info: { os?: string; os_version?: string } = {};
    try {
      info = this.platform.deviceInfo() ?? {};
    } catch {
      // Analytics never stop a license check.
    }
    if (typeof info.os === 'string' && info.os !== '') fields.os = info.os;
    if (typeof info.os_version === 'string' && info.os_version !== '') fields.os_version = info.os_version;
    return fields;
  }

  /** The record that is left when this device's activation is forgotten and its key is kept. */
  protected withoutActivation(): StoredRecord {
    const { v, key, maxIat, installId } = this.record;
    return { v, key, maxIat, installId };
  }

  /** The record that is left when everything is forgotten: only this installation's id. maxIat starts over. */
  protected forgotten(): StoredRecord {
    return { v: 1, installId: this.record.installId };
  }

  protected scheduleDaily(): void {
    if (this.closed || this.options.autoCheck === false || !this.record.key) return;
    this.stopDaily();
    const now = this.now();
    const delay = (Math.floor(now / DAY_MS) + 1) * DAY_MS - now + Math.floor(Math.random() * SPREAD_MS);
    const timer = setTimeout(() => {
      this.dailyTimer = null;
      // In the background nobody awaits it: a failure (storage, say) must never become an unhandled rejection.
      this.check().catch(noop);
    }, delay);
    // Never keeps a Node process alive.
    (timer as unknown as { unref?: () => void }).unref?.();
    this.dailyTimer = timer;
  }

  protected stopDaily(): void {
    if (this.dailyTimer !== null) clearTimeout(this.dailyTimer);
    this.dailyTimer = null;
  }

  /**
   * Keeps the heartbeat timer in step with the record: one timer while it holds a floating seat (due when a borrow
   * ends, else after the interval of the last answer, never after a running lease ends), none otherwise, after
   * close(), or while a release is under way. `reset` starts the wait over; without it a timer already set stays.
   */
  protected armHeartbeat(reset: boolean): void {
    this.heartbeats.arm(this.closed ? null : seatOf(this.record), this.now(), reset);
  }

  /**
   * The check() table for device and named licenses. Every verdict is committed before the record is written, so a
   * storage that fails can never leave a license unlocked that the server refused.
   */
  protected async runCheck(force: boolean): Promise<LicenseState> {
    // A check queued before close() and run after it asks nothing.
    if (this.closed) return this.current;
    const record = await this.load();
    const key = record.key;
    if (!key) return this.stored(record.keptKey ? this.stateOf('device_removed', 'none') : NONE_STATE);
    // A key without an activation: a new Mac, data copied from another device, or a trial that ended (its refusal
    // token, stored with the key, still shows the license whatever the activation says).
    if (!record.instanceId) return this.activateStored(key, await this.storedRefusal(key, record));

    const local = await this.localView(key, record);
    // Copied data: instance and token are forgotten with the activation's verdict, the key stays.
    if (local.copied) return this.activateStored(key);
    // A floating seat goes by the heartbeat rows, never by the daily shortcut or validate.
    if (local.usable && local.claims?.lt === 'floating') return this.floatingCheck(key, record, local, force);
    if (!force && local.usable && local.fresh && local.state.licensed) return this.stored(local.state);
    if (this.closed) return this.current;

    const answer = await this.api.post('/v1/licenses/validate', {
      license_key: key,
      product_id: this.productId,
      instance_id: record.instanceId,
      ...this.deviceFields(),
    });
    return this.applyValidate(key, answer, local);
  }

  /**
   * The activate table. Stores nothing and commits nothing: a granted activation comes back with its record and
   * state, for the caller to store and commit in the order its flow needs.
   */
  protected async activateKey(key: string): Promise<Activation> {
    const answer = await this.api.post('/v1/licenses/activate', {
      license_key: key,
      product_id: this.productId,
      instance_name: deviceNameOf(await this.deviceName()),
      fingerprint: await this.fingerprint(),
      ...this.deviceFields(),
    });
    if (answer.kind === 'no_answer' || answer.status === 429) return { outcome: 'no_answer', retryAfter: answer.retryAfter };
    const { status, body } = answer;
    const message = text(body.error);
    const license: Loose = isObject(body.license_key) ? body.license_key : {};

    if ((status === 200 || status === 201) && body.activated === true) return this.granted(key, body);
    if (status === 400 && isDeviceLimit(body.code, license)) {
      return {
        outcome: 'limit_reached',
        used: numberOrNull(license.activation_usage) ?? 0,
        limit: numberOrNull(license.activation_limit) ?? 0,
        message: message ?? defaultMessage('limit_reached') ?? '',
      };
    }
    if (status === 409 && body.code === 'seats_full') {
      return { outcome: 'seats_full', seats: numberOrNull(body.seats), inUse: numberOrNull(body.seats_in_use), message: message ?? defaultMessage('seats_full') ?? '' };
    }
    const reason = status === 400 ? refusalReason(body) : null;
    if (reason) return refused(reason, message);
    if (status >= 400 && status < 500) return { ...refused('not_found', message), unclear: status !== 404 };
    return { outcome: 'no_answer', retryAfter: answer.retryAfter };
  }

  /* ------------------------------------------------------------------ internals */

  private async deviceName(): Promise<string> {
    const source = this.options.deviceName;
    try {
      return typeof source === 'string' ? source : typeof source === 'function' ? await source() : await this.platform.deviceName();
    } catch {
      // A name is for the device page only; a failing one never stops an activation.
      return '';
    }
  }

  private async hashOf(key: string): Promise<string> {
    if (this.keyHashMemo?.key === key) return this.keyHashMemo.hash;
    const hash = await keyHash(key, this.platform.sha256);
    this.keyHashMemo = { key, hash };
    return hash;
  }

  /**
   * An unlicensed state of a verdict without a token of its own. `license` is that of the stored token when it checked
   * out: null only without one (nothing stored, an unknown key, a removed device, a key without a usable token).
   */
  private stateOf(
    reason: Reason,
    source: LicenseState['source'],
    message: string | null = null,
    offline = false,
    license: LicenseInfo | null = null,
  ): LicenseState {
    return { licensed: false, reason, message: message ?? defaultMessage(reason), source, offline, license };
  }

  /**
   * The stored token of a record without an activation, when it is a refusal (valid false) that checks out: a trial
   * that ended. A working token without its activation is never used, for unlocking or for display.
   */
  private async storedRefusal(key: string, record: StoredRecord): Promise<LocalView | undefined> {
    if (!record.token) return undefined;
    const local = await this.localView(key, record);
    return local.usable && !local.copied && local.claims?.valid === false ? local : undefined;
  }

  /** The stored token judged by this device's clock: the daily shortcut and the offline answer. */
  private async localView(key: string, record: StoredRecord): Promise<LocalView> {
    const claims = record.token ? await verifyToken(record.token, this.publicKey, this.platform.ed25519) : null;
    const nowSeconds = Math.floor(this.now() / 1000);
    const maxClock = await this.clockFloor();
    const iat = typeof claims?.iat === 'number' ? claims.iat : 0;
    const result = stateFromToken({
      claims,
      key,
      keyHash: await this.hashOf(key),
      productId: this.productId,
      fingerprint: claims ? await this.fingerprint() : null,
      instanceId: record.instanceId ?? null,
      allowTestLicenses: this.allowTestLicenses,
      nowSeconds,
      // The stored token's own iat was verified too.
      maxIat: Math.max(record.maxIat ?? 0, iat),
      maxClock,
      details: record.details,
    });
    // Remember the highest clock reading, so setting the clock back does not restart the offline period. Written at most
    // every ten minutes, and only for a record that holds a token; a storage that fails never changes the answer.
    if (record.token && this.record.token === record.token && nowSeconds > maxClock + 600) await this.noteClock(nowSeconds);
    return { ...result, claims };
  }

  /**
   * A token from a server answer. It is a verdict only when it checks out (signature, version, product, key) and
   * was issued after every token this device ever verified (`iat` above `floor`): a replayed older answer is none.
   * A verdict is judged at the server's time (its own `iat`), never by this device's clock, so a good answer unlocks
   * a customer whose clock is set forward. `instanceId` is the activation the token must name, null to take its own.
   * Null when the answer is no verdict; the first token that does not check out tells the developer why.
   */
  private async serverView(
    token: unknown,
    key: string,
    details: StoredDetails | undefined,
    instanceId: string | null,
    floor: number,
  ): Promise<ServerView | null> {
    if (typeof token !== 'string') return null;
    const claims = await verifyToken(token, this.publicKey, this.platform.ed25519);
    const result =
      claims && typeof claims.iat === 'number'
        ? stateFromToken({
            claims,
            key,
            keyHash: await this.hashOf(key),
            productId: this.productId,
            fingerprint: await this.fingerprint(),
            instanceId,
            allowTestLicenses: this.allowTestLicenses,
            nowSeconds: claims.iat,
            maxIat: 0,
            details,
          })
        : null;
    if (!claims || !result?.usable) {
      this.warnOnce(UNVERIFIED_WARNING);
      return null;
    }
    if (claims.iat <= floor) return null;
    return { token, claims, result: { ...result, state: { ...result.state, source: 'server' } } };
  }

  /** A granted activation, checked and not yet stored. */
  private async granted(key: string, body: Loose): Promise<Activation> {
    const details = detailsFrom(body);
    const answered = text(isObject(body.instance) ? body.instance.id : undefined);
    const view = await this.serverView(body.token, key, details, answered, this.record.maxIat ?? 0);
    // A token that does not check out, is not newer than every verified one, or is not this device's, is no verdict.
    if (!view || view.result.copied) return { outcome: 'no_answer', retryAfter: null };
    if (view.claims.test === true && !this.allowTestLicenses) return { ...refused('test_license', null), state: view.result.state };
    const instanceId = view.claims.iid ?? answered;
    if (!instanceId) return { outcome: 'no_answer', retryAfter: null };
    const record: StoredRecord = {
      v: 1,
      key,
      instanceId,
      token: view.token,
      // Monotonic across keys: a replaced key never lowers it.
      maxIat: view.claims.iat,
      heartbeatSeconds: heartbeatSecondsFrom(body),
      // A machine that gets its own borrowed seat back keeps the borrow.
      borrowedUntil: borrowedUntilFrom(body),
      details,
      installId: this.record.installId,
    };
    return { outcome: 'activated', state: view.result.state, record };
  }

  /**
   * The check() row of a key stored without an activation (a new Mac, copied data, a trial that ended): activates with
   * the stored key, commits the verdict, then writes the record (the instance and token of copied data are gone with
   * it). `prior` is the stored token when it checked out: a verdict without a token of its own shows its license,
   * and a refusal token (valid false) stays stored with its details, so the license shows after a restart too. With
   * `fallBack` (a trial that ended, a floating seat whose lease ended) no answer leaves the record as it was and the
   * stored token decides offline (`expired`, `lease_ended`); a floating seat's heartbeats then go on trying.
   */
  private async activateStored(key: string, prior?: LocalView, fallBack = prior !== undefined): Promise<LicenseState> {
    if (this.closed) return this.current; // no new request after close()
    const answer = await this.activateKey(key);
    const result: Activation = answer.outcome === 'refused' && answer.unclear ? { outcome: 'no_answer', retryAfter: null } : answer;
    if (result.outcome === 'no_answer' && prior && fallBack) return this.offline(prior);
    const license = prior?.state.license ?? null;
    const keepsToken = prior !== undefined && prior.usable && !prior.copied && prior.claims?.valid === false;
    let state: LicenseState;
    let record: StoredRecord = keepsToken ? { ...this.withoutActivation(), token: this.record.token, details: this.record.details } : this.withoutActivation();
    switch (result.outcome) {
      case 'activated':
        state = result.state;
        record = result.record;
        break;
      case 'limit_reached':
        // The key stays: the next check tries again (the old device may have been removed by then).
        state = this.stateOf('limit_reached', 'server', result.message, false, license);
        break;
      case 'seats_full':
        state = this.stateOf('seats_full', 'server', result.message, false, license);
        break;
      case 'refused':
        // Only an unknown key is forgotten, and the license with it.
        if (result.reason === 'not_found') {
          state = this.stateOf('not_found', 'server', result.message);
          record = this.forgotten();
        } else {
          state = result.state ?? this.stateOf(result.reason, 'server', result.message, false, license);
        }
        break;
      case 'no_answer':
        state = this.stateOf('stale', 'none', null, true, license);
        break;
    }
    // Decided before the commit: after close() a grant or no answer is discarded, a refusal still counts.
    if (!this.counts(state, result.outcome !== 'no_answer')) return this.current;
    const committed = this.commit(state);
    await this.keep(record);
    return committed;
  }

  /** The validate rows of the check() table. Each verdict is committed first, then written. */
  private async applyValidate(key: string, answer: ApiResult, local: LocalView): Promise<LicenseState> {
    if (answer.kind === 'no_answer' || answer.status === 429) return this.offline(local);
    const { status, body } = answer;

    if (status === 200 && typeof body.valid === 'boolean') {
      const details = detailsFrom(body);
      const view = await this.serverView(body.token, key, details, this.record.instanceId ?? null, this.floor(local));
      if (!view) return this.offline(local);
      if (view.result.copied) return this.activateStored(key);
      let state = view.result.state;
      if (body.valid === false) {
        const reason = CODE_REASONS.get(body.code) ?? statusReason(view.claims.status);
        state = { ...state, licensed: false, reason, message: text(body.error) ?? defaultMessage(reason) };
      }
      // Decided before the commit: after close() a grant is discarded, a refusal is still committed and written.
      if (!this.counts(state, true)) return this.current;
      const committed = this.commit(state);
      // valid:false keeps the key and the new token too: a renewal can revive the license.
      await this.keep({
        ...this.record,
        token: view.token,
        maxIat: view.claims.iat,
        heartbeatSeconds: heartbeatSecondsFrom(body) ?? this.record.heartbeatSeconds,
        details,
      });
      return committed;
    }

    if (status === 404) {
      // Refusals: they count even after close(). The license exists and this device's activation does not: a device
      // license answers with the license and without a code, floating and named licenses with the code. The key is
      // kept only to fill in the field again, and maxIat stays with it.
      if (isObject(body.license_key) || body.code === 'instance_not_found') {
        const kept: StoredRecord = { v: 1, keptKey: key, maxIat: this.record.maxIat, installId: this.record.installId };
        return this.verdict(this.stateOf('device_removed', 'server', text(body.error)), kept);
      }
      // An unknown key, or a key of another product: everything is forgotten.
      return this.verdict(this.stateOf('not_found', 'server', text(body.error)), this.forgotten());
    }

    // Any other answer is no verdict on the license.
    return this.offline(local);
  }

  /** No verdict from the server: the stored token decides, until its refresh_by. */
  private offline(local: LocalView): LicenseState {
    return this.stored(local.usable && !local.copied ? { ...local.state, offline: true } : this.stateOf('stale', 'none', null, true));
  }

  /** A state from the stored record alone, without a verdict of the server: taken only before close(). */
  private stored(state: LicenseState): LicenseState {
    return this.counts(state, false) ? this.commit(state) : this.current;
  }

  /**
   * The highest clock reading (seconds) at which a stored token was judged, kept next to the record under its own storage
   * key. A clock more than an hour below it was set back, and the token is stale. A new token from the server resets it.
   */
  private maxClock: number | undefined;

  private get clockKey(): string {
    return `${this.recordKey}:clock`;
  }

  private async clockFloor(): Promise<number> {
    if (this.maxClock === undefined) {
      try {
        const n = Number(await this.storage.get(this.clockKey));
        this.maxClock = Number.isFinite(n) && n > 0 ? n : 0;
      } catch {
        this.maxClock = 0;
      }
    }
    return this.maxClock;
  }

  private async noteClock(seconds: number): Promise<void> {
    this.maxClock = seconds;
    try {
      await this.storage.set(this.clockKey, String(seconds));
    } catch {
      // Kept in memory for this run; a storage that fails never changes an answer.
    }
  }

  private async resetClock(): Promise<void> {
    this.maxClock = 0;
    try {
      await this.storage.delete(this.clockKey);
    } catch {
      // Nothing stored then, or a storage that fails: the next reading starts over in memory.
    }
  }

  /** The highest iat ever verified here: the record's, or the stored token's own when it checks out. */
  private floor(local: LocalView): number {
    const storedIat = local.usable && typeof local.claims?.iat === 'number' ? local.claims.iat : 0;
    return Math.max(this.record.maxIat ?? 0, storedIat);
  }

  /** An unlicensed verdict of the server: it counts even after close(), and is committed first, then written. */
  private async verdict(state: LicenseState, record: StoredRecord): Promise<LicenseState> {
    const committed = this.commit(state);
    await this.keep(record);
    return committed;
  }

  /* ------------------------------------------------------------------ floating seats (the rules are in ./floating) */

  /**
   * The heartbeat rows of check(): a lease that ended takes a seat again. A working seat that this client keeps with its
   * heartbeat timer, or a borrowed one, answers from its token without a request, keeping the offline flag of the last
   * heartbeat (an app may call check() on every window focus); otherwise (at launch, or with `force`) a heartbeat
   * goes out at once.
   */
  private async floatingCheck(key: string, record: StoredRecord, local: LocalView, force: boolean): Promise<LicenseState> {
    const now = this.now();
    if ((local.claims?.refresh_by ?? 0) * 1000 <= now) return this.activateStored(key, local);
    const seat = seatOf(record);
    if (!force && seat && local.state.licensed && (isBorrowed(seat, now) || this.heartbeats.armed)) {
      return this.stored({ ...local.state, offline: this.current.offline });
    }
    const state = await this.heartbeat(key, local);
    this.armHeartbeat(true);
    return state;
  }

  /** The heartbeat timer's work: a heartbeat for the floating seat the record holds, then the next one is set. */
  private async runHeartbeat(): Promise<LicenseState> {
    if (this.closed) return this.current;
    const record = await this.load();
    const seat = seatOf(record);
    const key = record.key;
    let state = this.current;
    // A timer that wakes during a long borrow only waits again.
    if (seat && key && !isBorrowed(seat, this.now())) {
      const local = await this.localView(key, record);
      state = local.copied ? await this.activateStored(key) : await this.heartbeat(key, local);
    }
    this.armHeartbeat(true);
    return state;
  }

  /**
   * One heartbeat, mapped by the floating rows. When release() or deactivate() is called while it is out, its answer
   * counts for nothing: it stores nothing and takes no seat.
   */
  private async heartbeat(key: string, local: LocalView): Promise<LicenseState> {
    if (this.closed || this.heartbeats.releasing) return this.current;
    const epoch = this.heartbeats.epoch;
    const answer = await this.api.post('/v1/licenses/heartbeat', { license_key: key, product_id: this.productId, instance_id: this.record.instanceId });
    if (epoch !== this.heartbeats.epoch) return this.current;
    const verdict = classifyHeartbeat(answer);
    if (verdict.kind === 'seat_lost') return this.seatLost(key, local);
    if (verdict.kind === 'refused') {
      // The seat's token shows its license, unless the key itself is unknown and forgotten.
      const license = verdict.forgetKey ? null : local.state.license;
      return this.verdict(this.stateOf(verdict.reason, 'server', verdict.message, false, license), verdict.forgetKey ? this.forgotten() : this.withoutActivation());
    }
    // No verdict: the seat's token decides by the clock now, as a lease may have ended while the request was out.
    if (verdict.kind === 'no_answer') return this.offline(await this.localView(key, this.record));
    const { body } = verdict;
    const details = detailsFrom(body);
    const view = await this.serverView(body.token, key, details, this.record.instanceId ?? null, this.floor(local));
    if (!view) return this.offline(await this.localView(key, this.record));
    if (view.result.copied) return this.seatLost(key, local);
    // Decided before the commit: after close() a renewal is discarded, a refusal is still committed and written.
    if (!this.counts(view.result.state, true)) return this.current;
    const committed = this.commit(view.result.state);
    await this.keep({
      ...this.record,
      token: view.token,
      maxIat: view.claims.iat,
      heartbeatSeconds: heartbeatSecondsFrom(body) ?? this.record.heartbeatSeconds,
      borrowedUntil: borrowedUntilFrom(body),
      details,
    });
    return committed;
  }

  /**
   * The server holds no seat for this instance any more: take one with the stored key (its verdicts show the seat's
   * license, and without an answer the dead seat is not kept). After close() nothing is asked, and the seat is forgotten.
   */
  private seatLost(key: string, local: LocalView): Promise<LicenseState> {
    if (!this.closed) return this.activateStored(key, local, false);
    return this.verdict(this.stateOf('lease_ended', 'server', null, false, local.state.license), this.withoutActivation());
  }

  /**
   * Runs release() or deactivate(): from the call on, a heartbeat out stores nothing when its answer comes and none is
   * sent; once it is over the heartbeats go on if a floating seat is still held (there was no answer).
   */
  private whileReleasing(task: () => Promise<boolean>): Promise<boolean> {
    this.heartbeats.beginRelease();
    const run = this.exclusive(task);
    const done = () => {
      this.heartbeats.endRelease();
      this.armHeartbeat(false);
    };
    run.then(done, done);
    return run;
  }

  /* ------------------------------------------------------------------ trials (the answers are in ./trial) */

  /**
   * A working license that is not a trial, which a trial never replaces: by the state in force, or before the
   * first check() by the stored token on its own (it must name this device and its activation).
   */
  private async holdsLicense(): Promise<boolean> {
    const working = (state: LicenseState) => state.licensed && state.license !== null && state.license.trial === null;
    if (working(this.current)) return true;
    const { key, instanceId, token } = this.record;
    if (!key || !instanceId || !token) return false;
    const local = await this.localView(key, this.record);
    return local.usable && !local.copied && working(local.state);
  }

  /** A trial started or resumed: checked like an activation, stored, and only then the state. */
  private async trialGranted(outcome: 'started' | 'resumed', key: string, body: Loose): Promise<TrialResult> {
    const result = await this.granted(key, body);
    // A test license in a build that refuses them: no trial here.
    if (result.outcome === 'refused') return { outcome: 'unavailable', message: result.message };
    // Decided before anything is stored: a grant that comes in after close() is discarded.
    if (result.outcome !== 'activated' || this.closed) return { outcome: 'no_answer', retryAfter: null };
    await this.save(result.record);
    this.commit(result.state);
    this.scheduleDaily();
    this.armHeartbeat(true);
    return { outcome, state: result.state };
  }

  /**
   * A trial that ended, its key kept: the state from its token, or from the answer alone when it carries none (a
   * floating license is only signed with a seat). A refusal: committed first, then written, even after close().
   */
  private async trialEnded(key: string, body: Loose): Promise<TrialResult> {
    const details = detailsFrom(body);
    const message = text(body.error);
    let state = this.stateOf(endedReason(body), 'server', message);
    let record: StoredRecord = { v: 1, key, maxIat: this.record.maxIat, details, installId: this.record.installId };
    if (body.token !== null && body.token !== undefined) {
      const view = await this.serverView(body.token, key, details, null, this.record.maxIat ?? 0);
      if (!view || view.result.copied) return { outcome: 'no_answer', retryAfter: null };
      const reason = endedReason(body, view.claims.status);
      state = { ...view.result.state, licensed: false, reason, message: message ?? defaultMessage(reason) };
      record = { ...record, token: view.token, maxIat: view.claims.iat };
    }
    const committed = await this.verdict(state, record);
    this.armHeartbeat(false);
    return { outcome: 'ended', state: committed };
  }
}
