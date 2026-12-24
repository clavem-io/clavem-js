import type { ApiResult } from './api.js';
import { CODE_REASONS, isObject, text } from './answers.js';
import type { Loose } from './answers.js';
import { normalizeLicenseKey } from './key.js';
import type { Claims } from './token.js';
import type { Reason, TrialResult } from './types.js';

/** Trials: what the answer of `POST /v1/trials/start` comes to. Pure: the client checks the token and stores the trial. */

/** The answers that end a trial start without a license: each with the server's words, or these. */
type Refusal = Extract<TrialResult, { message: string }>;
type NoAnswer = Extract<TrialResult, { outcome: 'no_answer' }>;

/** `unavailable` without a request: a working license that is not a trial is never replaced by one. */
export const LICENSE_ACTIVE = 'A license is already active on this device.';

const MESSAGES: Record<Refusal['outcome'], string> = {
  email_required: 'Enter your email address to start the free trial.',
  email_invalid: 'This email address is not valid.',
  email_used: 'A trial was already started with this email address.',
  unavailable: 'A free trial is not available right now.',
};

/** What a trial start's answer means, before its token is checked. */
export type TrialAnswer =
  /** 201 (started) or 200 (this device's running trial, resumed) with `activated: true`: stored like an activation. */
  | { kind: 'granted'; outcome: 'started' | 'resumed'; body: Loose }
  /** 200 with `activated: false`: this device's trial, ended (or disabled). */
  | { kind: 'ended'; body: Loose }
  | { kind: 'result'; result: Refusal | NoAnswer };

const refusal = (outcome: Refusal['outcome'], message: string | null): TrialAnswer => ({ kind: 'result', result: { outcome, message: message ?? MESSAGES[outcome] } });
const noAnswer = (retryAfter: number | null): TrialAnswer => ({ kind: 'result', result: { outcome: 'no_answer', retryAfter } });

export function classifyTrial(answer: ApiResult): TrialAnswer {
  if (answer.kind === 'no_answer') return noAnswer(answer.retryAfter);
  const { status, body } = answer;
  const message = text(body.error);
  if ((status === 200 || status === 201) && body.activated === true) return { kind: 'granted', outcome: status === 201 ? 'started' : 'resumed', body };
  if (status === 200 && body.activated === false) return { kind: 'ended', body };
  if (status === 422) return refusal('email_required', message);
  if (status === 400 && message !== null && /e-?mail/i.test(message)) return refusal('email_invalid', message);
  if (status === 409) return refusal('email_used', message);
  // The running-trials cap is a refusal; any other 429 is a rate limit, which clears.
  if (status === 429) return body.code === 'trial_limit' ? refusal('unavailable', message) : noAnswer(answer.retryAfter);
  // 402 (paused), 403 (plan limit), 404 (trials off), and any other refusal: no trial can start as asked.
  if (status >= 400 && status < 500) return refusal('unavailable', message);
  return noAnswer(answer.retryAfter);
}

/** The trial's license key from the answer, as the server reads it; null when there is none. */
export function trialKeyFrom(body: Loose): string | null {
  const key = isObject(body.license_key) ? text(body.license_key.key) : null;
  const normalized = key === null ? '' : normalizeLicenseKey(key);
  return normalized === '' ? null : normalized;
}

/** Why a trial ended: the refusal's code, else `disabled` when the token (or without one, the answer) says so, else `expired`. */
export function endedReason(body: Loose, tokenStatus?: Claims['status']): Reason {
  const coded = CODE_REASONS.get(body.code);
  if (coded) return coded;
  const status = tokenStatus ?? (isObject(body.license_key) ? body.license_key.status : undefined);
  return status === 'disabled' ? 'disabled' : 'expired';
}
