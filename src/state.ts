import { openableUrl } from './answers.js';
import type { Claims } from './token.js';
import type { LicenseInfo, LicenseState, Reason, StoredDetails } from './types.js';

export const NONE_STATE: LicenseState = {
  licensed: false,
  reason: 'none',
  message: null,
  source: 'none',
  offline: false,
  license: null,
};

export interface TokenStateInput {
  claims: Claims | null;
  key: string;
  keyHash: string;
  productId: number;
  /** This device's fingerprint; null when it is not known, which skips comparing it (a working token without `fp` still fails). */
  fingerprint: string | null;
  /** The activation the token must name (the stored instance id); null or absent skips comparing it. */
  instanceId?: string | null;
  allowTestLicenses: boolean;
  nowSeconds: number;
  /** The highest `iat` this SDK ever verified. A clock below it was moved back. */
  maxIat: number;
  /** The highest clock reading seen when a token was judged here; a clock more than an hour below it was set back. */
  maxClock?: number;
  details?: StoredDetails;
}

export interface TokenStateResult {
  state: LicenseState;
  /** False when one of the first five checks failed: the token counts as no token. */
  usable: boolean;
  /** The token is not this device's: it names another device or activation, or works without naming them. Copied data. */
  copied: boolean;
  /** The token was issued on today's UTC day. */
  fresh: boolean;
}

const DAY = 86400;
/** How far behind the highest clock reading seen the clock may be before it counts as set back. */
export const CLOCK_SLACK = 3600;

const MESSAGES: Partial<Record<Reason, string>> = {
  expired: 'This license has expired.',
  disabled: 'This license has been disabled.',
  stale: 'This license could not be checked online in time.',
  lease_ended: 'This floating seat ended. Reconnect to take a seat again.',
  test_license: 'This is a test license and cannot be used in this build.',
  sandbox_full: 'The sandbox holds its maximum number of licenses.',
  // Reasons only a server answer gives; used when the answer carries no words of its own.
  not_found: 'This license key was not found.',
  device_removed: 'This device was removed from the license.',
  limit_reached: 'This license is in use on as many devices as it allows.',
  revoked: 'This key was removed from the license.',
  suspended: 'This seat is suspended.',
  seats_full: 'Every seat of this license is in use.',
};

/** The SDK's own words for a reason, for when the server gave none. Null for `licensed` and `none`. */
export function defaultMessage(reason: Reason): string | null {
  return MESSAGES[reason] ?? null;
}

function stateOf(reason: Reason, license: LicenseInfo | null): LicenseState {
  return {
    licensed: reason === 'licensed',
    reason,
    message: MESSAGES[reason] ?? null,
    source: 'token',
    offline: false,
    license,
  };
}

function infoFrom(claims: Claims, key: string, nowSeconds: number, details?: StoredDetails): LicenseInfo {
  let trial: LicenseInfo['trial'] = null;
  // A trial by the token's claim, or by the last answer when the token leaves the claim out (display only, as all details are).
  if (claims.trial || details?.trial) {
    const endsAtSeconds = claims.exp ?? null;
    trial = {
      endsAt: endsAtSeconds !== null ? new Date(endsAtSeconds * 1000) : details?.trial?.endsAt ? new Date(details.trial.endsAt) : null,
      daysLeft: endsAtSeconds !== null ? Math.max(0, Math.ceil((endsAtSeconds - nowSeconds) / DAY)) : (details?.trial?.daysLeft ?? null),
      // Not part of the signed token, so only an address that is safe to open is passed on.
      buyUrl: openableUrl(details?.trial?.buyUrl),
    };
  }
  return {
    key,
    email: claims.email ?? null,
    status: claims.status,
    type: claims.lt ?? 'devices',
    plan: claims.plan ?? null,
    entitlements: claims.ent ?? {},
    expiresAt: claims.exp !== undefined ? new Date(claims.exp * 1000) : null,
    updatesUntil: claims.uu !== undefined ? new Date(claims.uu * 1000) : null,
    refreshBy: new Date(claims.refresh_by * 1000),
    test: claims.test === true,
    trial,
    instanceId: claims.iid ?? null,
    seats: details?.seats ?? null,
    metadata: details?.metadata ?? null,
  };
}

/**
 * The state a stored, already signature-checked token gives, without a network. Checks run in the order of the
 * behavior table: version, product, key, device, test, validity, expiry, clock, refresh_by.
 */
export function stateFromToken(input: TokenStateInput): TokenStateResult {
  const { claims, nowSeconds } = input;
  const unusable: TokenStateResult = { state: NONE_STATE, usable: false, copied: false, fresh: false };
  if (!claims || claims.v !== 1 || claims.pid !== input.productId || claims.kh !== input.keyHash) return unusable;

  const fresh = Math.floor(claims.iat / DAY) === Math.floor(nowSeconds / DAY);
  // Device binding fails closed: a working token must name this device and this activation. Only a refusal
  // (valid false) may leave them out, as the server signs those for removed or suspended people.
  const instanceId = input.instanceId ?? null;
  const otherDevice = claims.fp === undefined ? claims.valid : input.fingerprint !== null && claims.fp !== input.fingerprint;
  const otherActivation = claims.iid === undefined ? claims.valid : instanceId !== null && claims.iid !== instanceId;
  if (otherDevice || otherActivation) return { state: NONE_STATE, usable: true, copied: true, fresh };

  const license = infoFrom(claims, input.key, nowSeconds, input.details);
  const result = (reason: Reason): TokenStateResult => ({ state: stateOf(reason, license), usable: true, copied: false, fresh });

  if (claims.test && !input.allowTestLicenses) return result('test_license');
  if (!claims.valid) {
    // The server signs valid:false with an active or inactive status only for a sandbox license beyond its cap.
    if (claims.status === 'disabled') return result('disabled');
    return result(claims.status === 'expired' ? 'expired' : 'sandbox_full');
  }
  if (claims.exp !== undefined && claims.exp <= nowSeconds) return result('expired');
  if (nowSeconds < input.maxIat) return result('stale');
  // A clock set back inside the offline window must not restart it. An hour of slack covers a time zone or a small correction.
  if (input.maxClock && nowSeconds < input.maxClock - CLOCK_SLACK) return result('stale');
  if (claims.refresh_by <= nowSeconds) return result(claims.lt === 'floating' ? 'lease_ended' : 'stale');
  return result('licensed');
}
