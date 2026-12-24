import { USER_AGENT } from './api.js';
import { ClavemClient, fingerprintOf } from './client.js';
import { localStorageStorage, memoryStorage } from './storage.js';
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

interface NavigatorLike {
  userAgent?: string;
  userAgentData?: { platform?: string };
}

function navigatorLike(): NavigatorLike | undefined {
  try {
    return (globalThis as { navigator?: NavigatorLike }).navigator;
  } catch {
    return undefined;
  }
}

/** Node 21 and later name themselves here; older Node has neither a navigator nor a localStorage. */
const isNode = () => navigatorLike()?.userAgent?.startsWith('Node.js/') === true;
/** Browsers and webviews (Electron's renderer, Tauri) refuse a User-Agent header of the page's own. */
const isBrowser = () => navigatorLike()?.userAgent?.startsWith('Mozilla/') === true;

/** localStorage where there is one, otherwise null. */
function localStorageOrNull(): ClavemStorage | null {
  // Node 25 and later warn as soon as localStorage is touched without --localstorage-file; Node apps use @clavem-io/sdk/node.
  if (isNode()) return null;
  try {
    const storage = (globalThis as { localStorage?: { getItem?: unknown } }).localStorage;
    if (storage && typeof storage.getItem === 'function') return localStorageStorage();
  } catch {
    // A sandboxed frame refuses access to localStorage.
  }
  return null;
}

const MEMORY_WARNING =
  "Clavem: this runtime has no localStorage, so the license record is kept in memory only: it is gone at the next launch, and with the built-in fingerprint every launch counts as a new device. In Node, Bun and Electron's main process use @clavem-io/sdk/node with a dir, or pass a storage of your own.";

/**
 * The SDK for any runtime with `fetch` and Web Crypto: browsers, webviews and Deno. It keeps its record in
 * localStorage (memory where there is none) and recognizes the device by a random install id kept in that record.
 * Node, Bun and Electron's main process use `@clavem-io/sdk/node`, which reads the machine id and keeps the record in a file.
 */
export class Clavem extends ClavemClient {
  constructor(options: ClavemOptions) {
    // The platform's functions run only after construction, when `self.client` is set.
    const self: { client?: Clavem } = {};
    const local = options?.storage === undefined ? localStorageOrNull() : null;
    super(options, {
      storage: options?.storage ?? local ?? memoryStorage(),
      fingerprint: async () => fingerprintOf(self.client!.salt(), await self.client!.installId()),
      deviceName: async () => navigatorLike()?.userAgentData?.platform || 'Browser',
      deviceInfo: () => ({}),
      userAgent: isBrowser() ? undefined : USER_AGENT,
    });
    self.client = this;
    // Outside a browser a record in memory makes a new install id, and so a new device, on every launch.
    if (options.storage === undefined && local === null && !isBrowser()) this.warnOnce(MEMORY_WARNING);
  }
}
