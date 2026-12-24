import { stringEntries } from './storage.js';
import type { Reason, StoredDetails } from './types.js';

/** Reading the License API's answers: small pure helpers that the client and its flows (trials, floating seats) share. */

/** An answer's body, or a part of it, before anything in it is trusted. */
export type Loose = Record<string, unknown>;

export const isObject = (value: unknown): value is Loose => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Non-empty text, else null. */
export const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value : null);
export const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
export const numberOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** This machine's own names: the only ones plain http is accepted for (a local test server). */
export const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** An address an app can open for its user, such as a checkout or a buy link: https, or plain http on this machine. Null for anything else. */
export function openableUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)) ? value : null;
  } catch {
    return null;
  }
}

/** A refusal's code and the reason it gives. */
export const CODE_REASONS = new Map<unknown, Reason>([
  ['sandbox_full', 'sandbox_full'],
  ['assignment_revoked', 'revoked'],
  ['seat_suspended', 'suspended'],
]);

/** The reason of a 400 that refuses a license: its code, else the license's status when that is expired or disabled; null otherwise. */
export function refusalReason(body: Loose): Reason | null {
  const coded = CODE_REASONS.get(body.code);
  if (coded) return coded;
  const status = isObject(body.license_key) ? body.license_key.status : undefined;
  return status === 'expired' || status === 'disabled' ? status : null;
}

/** What an answer says that the token does not carry: trial, seat counts, metadata. For display only. */
export function detailsFrom(body: Loose): StoredDetails | undefined {
  const license = body.license_key;
  if (!isObject(license)) return undefined;
  const details: StoredDetails = {};
  const { trial, metadata } = license;
  if (isObject(trial)) {
    details.trial = { endsAt: textOrNull(trial.ends_at), daysLeft: numberOrNull(trial.days_left), buyUrl: textOrNull(trial.buy_url) };
  }
  if ('seats' in license) {
    details.seats = { total: numberOrNull(license.seats), inUse: numberOrNull(license.seats_in_use), assigned: numberOrNull(license.seats_assigned) };
  }
  if (isObject(metadata)) details.metadata = stringEntries(metadata);
  return Object.keys(details).length > 0 ? details : undefined;
}

/** A floating seat's heartbeat interval from an answer. */
export function heartbeatSecondsFrom(body: Loose): number | undefined {
  const seconds = isObject(body.seat) ? body.seat.heartbeat_seconds : undefined;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}
