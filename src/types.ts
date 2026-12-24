/** Why a license does or does not unlock the app. */
export type Reason =
  | 'licensed'
  | 'none'
  | 'expired'
  | 'disabled'
  | 'not_found'
  | 'device_removed'
  | 'limit_reached'
  | 'revoked'
  | 'suspended'
  | 'seats_full'
  | 'lease_ended'
  | 'stale'
  | 'test_license'
  | 'sandbox_full';

/** A feature flag, a numeric limit, a short string or a short list of strings. */
export type Entitlement = boolean | number | string | string[];

export interface LicenseInfo {
  key: string;
  email: string | null;
  status: 'active' | 'inactive' | 'expired' | 'disabled';
  type: 'devices' | 'floating' | 'named';
  plan: string | null;
  entitlements: Record<string, Entitlement>;
  expiresAt: Date | null;
  updatesUntil: Date | null;
  refreshBy: Date;
  test: boolean;
  trial: { endsAt: Date | null; daysLeft: number | null; buyUrl: string | null } | null;
  instanceId: string | null;
  seats: { total: number | null; inUse: number | null; assigned: number | null } | null;
  metadata: Record<string, string> | null;
}

export interface LicenseState {
  licensed: boolean;
  reason: Reason;
  message: string | null;
  source: 'server' | 'token' | 'none';
  offline: boolean;
  license: LicenseInfo | null;
}

/** What the last answer said that the token does not carry, kept for display. */
export interface StoredDetails {
  trial?: { endsAt: string | null; daysLeft: number | null; buyUrl: string | null };
  seats?: { total: number | null; inUse: number | null; assigned: number | null };
  metadata?: Record<string, string>;
}

/** Where the SDK keeps its one record per product. Each method may answer at once or with a promise. */
export interface ClavemStorage {
  get(name: string): string | null | Promise<string | null>;
  set(name: string, value: string): void | Promise<void>;
  delete(name: string): void | Promise<void>;
}

export interface ClavemOptions {
  /** The product's id on the Developers page, such as 75. */
  productId: number;
  /** The product's Ed25519 public key: 43 characters of base64url. */
  publicKey: string;
  /** Accept test licenses (sandbox and test mode). Leave off in builds you ship. */
  allowTestLicenses?: boolean;
  /** Sent as `app_version` for the analytics page. */
  appVersion?: string;
  storage?: ClavemStorage;
  /** Replaces the built-in fingerprint: the same text on the same machine, every time. */
  fingerprint?: string | (() => string | Promise<string>);
  /** The salt of the built-in fingerprint; `clavem:<productId>` when not set. */
  fingerprintSalt?: string;
  /** The device's name on the device page. */
  deviceName?: string | (() => string | Promise<string>);
  /** A fetch to use instead of the global one, such as Electron's `net.fetch`. */
  fetch?: typeof fetch;
  /** `https://clavem.io` when not set. Plain http only for localhost, 127.0.0.1 and [::1]. */
  apiBase?: string;
  /** Check again once a day while the app runs, after the first `check()`. On by default. */
  autoCheck?: boolean;
  /** Send `os`, `os_version` and `app_version`. On by default. */
  sendDeviceInfo?: boolean;
  /** Milliseconds since the epoch, for tests. */
  now?: () => number;
}

/** What `activate(key)` came to. */
export type ActivateResult =
  | { outcome: 'activated'; state: LicenseState }
  | { outcome: 'limit_reached'; used: number; limit: number; message: string }
  | { outcome: 'seats_full'; seats: number | null; inUse: number | null; message: string }
  | { outcome: 'refused'; reason: Reason; message: string }
  | { outcome: 'no_answer'; retryAfter: number | null };

/** What `startTrial()` came to. */
export type TrialResult =
  | { outcome: 'started' | 'resumed' | 'ended'; state: LicenseState }
  | { outcome: 'email_required' | 'email_invalid' | 'email_used' | 'unavailable'; message: string }
  | { outcome: 'no_answer'; retryAfter: number | null };

/** What `borrow(hours)` came to. */
export type BorrowResult =
  | { outcome: 'borrowed'; until: Date }
  | { outcome: 'refused'; code: string | null; message: string }
  | { outcome: 'no_answer' };
