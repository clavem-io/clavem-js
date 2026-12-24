import type { ApiResult } from './api.js';
import { isObject, refusalReason, text } from './answers.js';
import type { Loose } from './answers.js';
import type { StoredRecord } from './storage.js';
import { decodeBase64Url, TOKEN_PREFIX } from './token.js';
import type { BorrowResult, Reason } from './types.js';

/**
 * Floating seats: when the next heartbeat is due, what a heartbeat's or a borrow's answer means. Pure: the client
 * sends the requests, checks the tokens and keeps the one timer.
 */

/** How often a floating seat sends a heartbeat when no answer named an interval. */
export const DEFAULT_HEARTBEAT_SECONDS = 300;
/** Never more often than this, so an interval of almost nothing cannot turn into a loop. */
const MIN_INTERVAL_MS = 10_000;
/** A timer waits at most a day (setTimeout cannot wait 25 days); one that wakes during a long borrow waits again. */
export const MAX_WAIT_MS = 86_400_000;

/** The floating seat a record holds. */
export interface Seat {
  /** The end of the lease or borrow (the token's `refresh_by`), in milliseconds since the epoch. */
  leaseEndsAt: number;
  /** The end of a borrow, in milliseconds since the epoch; null when the seat is not borrowed. */
  borrowedUntil: number | null;
  /** The wait between heartbeats, from the last answer. */
  intervalMs: number;
}

/** A stored token's claims, read without checking its signature. */
function claimsOf(token: string): Loose | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null;
    const claims: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[1]!)));
    return isObject(claims) ? claims : null;
  } catch {
    return null;
  }
}

/**
 * The floating seat the record holds: a key, an instance and a token with `lt: "floating"`; null for anything else.
 * The token's signature is not checked again: the record only holds tokens that were verified before they were
 * stored, and what this decides (when the next heartbeat goes out, whether release() has a seat to give back) never
 * unlocks anything.
 */
export function seatOf(record: StoredRecord): Seat | null {
  if (!record.key || !record.instanceId || !record.token) return null;
  const claims = claimsOf(record.token);
  if (claims?.lt !== 'floating' || typeof claims.refresh_by !== 'number' || !Number.isFinite(claims.refresh_by)) return null;
  const borrowed = record.borrowedUntil ? Date.parse(record.borrowedUntil) : Number.NaN;
  const seconds = record.heartbeatSeconds ?? DEFAULT_HEARTBEAT_SECONDS;
  return {
    leaseEndsAt: claims.refresh_by * 1000,
    borrowedUntil: Number.isFinite(borrowed) ? borrowed : null,
    intervalMs: Math.min(Math.max(seconds * 1000, MIN_INTERVAL_MS), MAX_WAIT_MS),
  };
}

/** True while the seat is borrowed: no heartbeat until the borrow ends. */
export function isBorrowed(seat: Seat, nowMs: number): boolean {
  return seat.borrowedUntil !== null && seat.borrowedUntil > nowMs;
}

/**
 * Milliseconds until the next heartbeat: when a borrow ends; otherwise after the interval, but never after a lease
 * that still runs ends, so a connection that stays lost turns into `lease_ended` right when the lease ends.
 */
export function nextHeartbeatIn(seat: Seat, nowMs: number): number {
  let wait: number;
  if (isBorrowed(seat, nowMs)) wait = seat.borrowedUntil! - nowMs;
  else {
    const untilLeaseEnds = seat.leaseEndsAt - nowMs;
    wait = untilLeaseEnds > 0 ? Math.min(seat.intervalMs, untilLeaseEnds) : seat.intervalMs;
  }
  return Math.min(wait, MAX_WAIT_MS);
}

/**
 * The heartbeat schedule of one client: at most one timer, which never keeps a Node process alive, and the
 * bookkeeping that lets release() and deactivate() stop the heartbeats. `beat` runs when the timer is due.
 */
export class HeartbeatSchedule {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private releases = 0;
  private turn = 0;

  constructor(private readonly beat: () => void) {}

  /** Moves on when a release begins: a heartbeat sent before then counts for nothing when its answer comes. */
  get epoch(): number {
    return this.turn;
  }

  /** A release or a deactivation is under way: meanwhile no heartbeat is sent and no timer is set. */
  get releasing(): boolean {
    return this.releases > 0;
  }

  /** The timer is set: this client keeps its seat with heartbeats. */
  get armed(): boolean {
    return this.timer !== null;
  }

  /** Sets the timer for the next heartbeat of `seat`; none for no seat or while releasing. `reset` starts the wait over, else a timer already set stays. */
  arm(seat: Seat | null, nowMs: number, reset: boolean): void {
    if (!seat || this.releasing) {
      this.stop();
      return;
    }
    if (!reset && this.timer !== null) return;
    this.stop();
    const timer = setTimeout(() => {
      this.timer = null;
      this.beat();
    }, nextHeartbeatIn(seat, nowMs));
    (timer as unknown as { unref?: () => void }).unref?.();
    this.timer = timer;
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** A release begins: the timer stops, and the answer of a heartbeat that is out will store nothing. */
  beginRelease(): void {
    this.turn++;
    this.releases++;
    this.stop();
  }

  endRelease(): void {
    this.releases--;
  }
}

/** What a heartbeat's answer means, before its token is checked. */
export type HeartbeatAnswer =
  /** 200 `renewed: true`: its token decides. */
  | { kind: 'renewed'; body: Loose }
  /** The license exists and holds no seat for this instance (given back, ended with its lease): take a seat again. */
  | { kind: 'seat_lost' }
  /**
   * A verdict that leaves no seat: every seat is taken (the lease ran out meanwhile), or the license does not work
   * now; the key stays. With `forgetKey` the key is unknown (or of another product), and everything is forgotten.
   */
  | { kind: 'refused'; reason: Reason; message: string | null; forgetKey: boolean }
  /** No verdict: no network, a timeout, a 429 or 5xx, or a body that is not the API's. */
  | { kind: 'no_answer' };

export function classifyHeartbeat(answer: ApiResult): HeartbeatAnswer {
  if (answer.kind === 'no_answer' || answer.status === 429) return { kind: 'no_answer' };
  const { status, body } = answer;
  const message = text(body.error);
  if (status === 200) return body.renewed === true ? { kind: 'renewed', body } : { kind: 'no_answer' };
  if (status === 404) {
    // As validate's 404: with the license or the code, the license exists and this seat does not.
    if (isObject(body.license_key) || body.code === 'instance_not_found') return { kind: 'seat_lost' };
    return { kind: 'refused', reason: 'not_found', message, forgetKey: true };
  }
  if (status === 409 && body.code === 'seats_full') return { kind: 'refused', reason: 'seats_full', message, forgetKey: false };
  const reason = status === 400 ? refusalReason(body) : null;
  if (reason) return { kind: 'refused', reason, message, forgetKey: false };
  // Any other refusal (a license that is no longer floating, say): the seat was not renewed, so take one again.
  if (status >= 400 && status < 500) return { kind: 'seat_lost' };
  return { kind: 'no_answer' };
}

/** What a borrow's answer means: 200 `borrowed: true` goes on to its token; anything else is the result as it is. */
export function classifyBorrow(answer: ApiResult): { kind: 'borrowed'; body: Loose } | { kind: 'result'; result: Exclude<BorrowResult, { outcome: 'borrowed' }> } {
  if (answer.kind === 'no_answer' || answer.status === 429) return { kind: 'result', result: { outcome: 'no_answer' } };
  const { status, body } = answer;
  if (status === 200 && body.borrowed === true) return { kind: 'borrowed', body };
  if (status >= 400 && status < 500) {
    return { kind: 'result', result: { outcome: 'refused', code: text(body.code), message: text(body.error) ?? 'This seat could not be borrowed.' } };
  }
  return { kind: 'result', result: { outcome: 'no_answer' } };
}

/** A borrow's end as the answer's seat gives it (ISO 8601), when it is a date; undefined when the seat is not borrowed. */
export function borrowedUntilFrom(body: Loose): string | undefined {
  const until = isObject(body.seat) ? body.seat.borrowed_until : undefined;
  return typeof until === 'string' && Number.isFinite(Date.parse(until)) ? until : undefined;
}
