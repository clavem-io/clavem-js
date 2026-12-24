import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClavemClient } from '../src/client';
import type { Platform } from '../src/client';
import { memoryStorage } from '../src/storage';
import type { ClavemOptions, TrialResult } from '../src/types';
import { FakeServer } from './fake-server';
import type { Reply } from './fake-server';
import { ACTIVATE, TRIAL_START, acceptAll, body, claimsOf, later, platform, seed, stored, withToken } from './harness';
import { answers, fixtures } from './load-fixtures';

const { key, productId, publicKey, tokens, instanceId, fingerprint } = fixtures;
const HOUR = 3_600_000;
const BUY_URL = 'https://example.com/buy';

let server: FakeServer;
/** Milliseconds since the epoch, as the client sees them: 14 December 2026, 12:00 UTC unless a test moves it. */
let clock: number;
const clients: ClavemClient[] = [];

beforeEach(() => {
  server = new FakeServer();
  clock = fixtures.now * 1000;
});

afterEach(() => {
  for (const c of clients.splice(0)) c.close();
  vi.restoreAllMocks();
});

function client(options: Partial<ClavemOptions> = {}, over: Partial<Platform> = {}): ClavemClient {
  const c = new ClavemClient({ productId, publicKey, fetch: server.fetch, now: () => clock, autoCheck: false, ...options }, platform(over));
  clients.push(c);
  return c;
}

/** One trial start against `reply`, on a storage of its own. */
async function start(reply: Reply, options: Partial<ClavemOptions> = {}, over: Partial<Platform> = {}) {
  server = new FakeServer().on(TRIAL_START, reply);
  const storage = memoryStorage();
  const c = client({ storage, ...options }, over);
  const result: TrialResult = await c.startTrial();
  return { c, storage, result };
}

describe('startTrial', () => {
  it('starts a trial, stores it like a license, and the same UTC day answers from its token', async () => {
    server.on(TRIAL_START, answers.trial_started!);
    const storage = memoryStorage();
    const c = client({ storage });
    const result = await c.startTrial();
    expect(result).toMatchObject({ outcome: 'started', state: { licensed: true, reason: 'licensed', source: 'server', offline: false } });
    expect(result.outcome === 'started' && result.state.license).toMatchObject({ key, instanceId, trial: { buyUrl: BUY_URL, daysLeft: 14 } });
    expect(c.state).toMatchObject({ licensed: true, reason: 'licensed' });
    expect(server.requests[0]!.body).toEqual({ product_id: 75, fingerprint, instance_name: "Ada's MacBook Pro", os: 'macos', os_version: '15.2' });
    expect(await stored(storage)).toMatchObject({
      key,
      instanceId,
      token: tokens.trial,
      maxIat: fixtures.now,
      details: { trial: { endsAt: '2026-12-28T12:00:00.000Z', daysLeft: 14, buyUrl: BUY_URL } },
    });

    // Later the same UTC day: from the token, without a request, the buy link from the stored answer.
    clock += 6 * HOUR;
    const state = await c.check();
    expect(state).toMatchObject({ licensed: true, reason: 'licensed', source: 'token' });
    expect(state.license!.trial!.buyUrl).toBe(body('trial_started').license_key.trial.buy_url);
    // The next launch too.
    server.network = false;
    expect((await client({ storage }).check()).license!.trial!.buyUrl).toBe(BUY_URL);
    expect(server.paths).toEqual([TRIAL_START]);
  });

  it('sends product_id, fingerprint and instance_name, and the email only when one is given', async () => {
    server.on(TRIAL_START, answers.trial_email_used!);
    const quiet = client({ sendDeviceInfo: false });
    await quiet.startTrial();
    await quiet.startTrial({ email: '' });
    await quiet.startTrial({ email: '  ada@example.com ' });
    await client({ appVersion: '2.1.0' }).startTrial({ email: 'ada@example.com' });
    expect(server.requests.map((r) => r.body)).toEqual([
      { product_id: 75, fingerprint, instance_name: "Ada's MacBook Pro" },
      { product_id: 75, fingerprint, instance_name: "Ada's MacBook Pro" },
      { product_id: 75, fingerprint, instance_name: "Ada's MacBook Pro", email: 'ada@example.com' },
      { product_id: 75, fingerprint, instance_name: "Ada's MacBook Pro", email: 'ada@example.com', app_version: '2.1.0', os: 'macos', os_version: '15.2' },
    ]);
    await expect(quiet.startTrial({ email: 42 as unknown as string })).rejects.toThrow(TypeError);
    expect(server.requests).toHaveLength(4);
  });

  it('maps every trial answer of the behavior table', async () => {
    // 200 with activated: true: this device's running trial, back again.
    const resumed = await start(answers.trial_resumed!);
    expect(resumed.result).toMatchObject({ outcome: 'resumed', state: { licensed: true, reason: 'licensed', source: 'server' } });
    expect(await stored(resumed.storage)).toMatchObject({ key, instanceId, token: tokens.trial });

    // 200 with activated: false: the trial ended. Stored, so the key is kept; the state says why.
    const ended = await start(answers.trial_ended!);
    expect(ended.result).toMatchObject({
      outcome: 'ended',
      state: { licensed: false, reason: 'expired', message: 'This license key has expired.', source: 'server', offline: false },
    });
    expect(ended.result.outcome === 'ended' && ended.result.state.license).toMatchObject({ key, status: 'expired' });
    expect(ended.c.state.reason).toBe('expired');
    expect(await stored(ended.storage)).toEqual({
      v: 1,
      key,
      token: tokens.expired,
      maxIat: fixtures.now,
      details: { trial: { endsAt: '2026-12-12T12:00:00.000Z', daysLeft: 0, buyUrl: BUY_URL } },
    });
    // The stored key activates at the next check, and the server says the same; the refusal token and its details stay.
    server.on(ACTIVATE, answers.activate_expired!);
    expect(await ended.c.check()).toMatchObject({ licensed: false, reason: 'expired', source: 'server', license: { key, trial: { buyUrl: BUY_URL } } });
    expect(server.paths).toEqual([TRIAL_START, ACTIVATE]);
    expect(await stored(ended.storage)).toEqual({
      v: 1,
      key,
      token: tokens.expired,
      maxIat: fixtures.now,
      details: { trial: { endsAt: '2026-12-12T12:00:00.000Z', daysLeft: 0, buyUrl: BUY_URL } },
    });

    // A floating trial that ended has no token (a floating license is only signed with a seat): ended all the same.
    const seatless = await start(withToken('trial_ended', null));
    expect(seatless.result).toMatchObject({ outcome: 'ended', state: { licensed: false, reason: 'expired', source: 'server', license: null } });
    expect(await stored(seatless.storage)).toEqual({ v: 1, key, details: { trial: { endsAt: '2026-12-12T12:00:00.000Z', daysLeft: 0, buyUrl: BUY_URL } } });

    // The refusals, each with the server's words.
    const refusals: [Reply, TrialResult][] = [
      [answers.trial_email_required!, { outcome: 'email_required', message: body('trial_email_required').error }],
      [{ status: 400, body: { activated: false, error: 'email: Invalid email address' } }, { outcome: 'email_invalid', message: 'email: Invalid email address' }],
      [answers.trial_email_used!, { outcome: 'email_used', message: body('trial_email_used').error }],
      [{ status: 402, body: { activated: false, error: 'New trials of this product are paused. Try again later.' } }, { outcome: 'unavailable', message: 'New trials of this product are paused. Try again later.' }],
      [{ status: 403, body: { activated: false, code: 'plan_limit', error: 'Free trials of this app are unavailable right now. Try again later.' } }, { outcome: 'unavailable', message: 'Free trials of this app are unavailable right now. Try again later.' }],
      [answers.trial_unavailable!, { outcome: 'unavailable', message: body('trial_unavailable').error }],
      [answers.trial_limit!, { outcome: 'unavailable', message: body('trial_limit').error }],
      // A 400 that is not about the email: the trial cannot start as asked.
      [{ status: 400, body: { activated: false, error: 'fingerprint is required' } }, { outcome: 'unavailable', message: 'fingerprint is required' }],
    ];
    for (const [reply, expected] of refusals) {
      const { c, storage, result } = await start(reply);
      expect(result).toEqual(expected);
      expect(await stored(storage)).toEqual({});
      expect(c.state.reason).toBe('none');
    }

    // No verdict: a rate limit (not the trial cap), a 5xx, no network.
    expect((await start(answers.rate_limited!)).result).toEqual({ outcome: 'no_answer', retryAfter: 60 });
    expect((await start({ status: 500, body: { activated: false, error: 'The license service is temporarily unavailable.' } })).result).toEqual({
      outcome: 'no_answer',
      retryAfter: null,
    });
    expect((await start('no_network')).result).toEqual({ outcome: 'no_answer', retryAfter: null });
  });

  it('after a trial ended, a new client on the same storage shows expired with the buy link and the end date', async () => {
    server.on(TRIAL_START, answers.trial_ended!).on(ACTIVATE, answers.activate_expired!);
    const storage = memoryStorage();
    expect((await client({ storage }).startTrial()).outcome).toBe('ended');

    // The next launch: the stored key activates and the server refuses it, while the stored token still describes the
    // license, with the buy link from the last answer.
    const relaunched = await client({ storage }).check();
    expect(relaunched).toMatchObject({ licensed: false, reason: 'expired', source: 'server' });
    expect(relaunched.license).toMatchObject({ key, status: 'expired', trial: { buyUrl: body('trial_ended').license_key.trial.buy_url } });
    expect(relaunched.license!.expiresAt).toEqual(new Date(claimsOf('expired').exp * 1000));
    expect(server.paths).toEqual([TRIAL_START, ACTIVATE]);

    // The restart after that, without a network: the same, from the stored token.
    server.network = false;
    const offline = await client({ storage }).check();
    expect(offline).toMatchObject({ licensed: false, reason: 'expired', source: 'token', offline: true });
    expect(offline.license).toMatchObject({ key, trial: { buyUrl: BUY_URL } });
    expect(offline.license!.expiresAt).toEqual(new Date(claimsOf('expired').exp * 1000));
  });

  it('refuses a test trial in a build that does not allow test licenses, and a token that does not verify', async () => {
    const test = withToken('trial_started', tokens.test!);
    const refused = await start(test);
    expect(refused.result).toEqual({ outcome: 'unavailable', message: 'This is a test license and cannot be used in this build.' });
    expect(await stored(refused.storage)).toEqual({});
    expect((await start(test, { allowTestLicenses: true })).result).toMatchObject({ outcome: 'started', state: { licensed: true } });

    // An answer whose token does not verify with the configured public key is no verdict, and warns once.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const other = await start(answers.trial_started!, { publicKey: fixtures.otherPublicKey });
    expect(other.result).toEqual({ outcome: 'no_answer', retryAfter: null });
    expect(await stored(other.storage)).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).not.toContain(key);
  });

  it('never replaces a working license that is not a trial: unavailable, nothing asked', async () => {
    const unavailable = { outcome: 'unavailable', message: 'A license is already active on this device.' };
    const storage = memoryStorage();
    await seed(storage, { key, instanceId, token: tokens.active, maxIat: fixtures.now });
    server.on(TRIAL_START, answers.trial_started!);
    const c = client({ storage });
    expect(await c.startTrial()).toEqual(unavailable); // before any check(): the stored token says it works
    expect((await c.check()).licensed).toBe(true);
    expect(await c.startTrial({ email: 'ada@example.com' })).toEqual(unavailable); // after it: the state says so
    expect(server.requests).toHaveLength(0);
    expect(await stored(storage)).toEqual({ v: 1, key, instanceId, token: tokens.active, maxIat: fixtures.now });
    expect(c.state).toMatchObject({ licensed: true, reason: 'licensed' });

    // A running trial is no such license: startTrial() gets it back.
    server = new FakeServer().on(TRIAL_START, withToken('trial_resumed', later('trial', 60)));
    const running = memoryStorage();
    await seed(running, { key, instanceId, token: tokens.trial, maxIat: fixtures.now });
    clock += 60_000;
    expect((await client({ storage: running }, { ed25519: acceptAll }).startTrial()).outcome).toBe('resumed');
    expect(server.requests).toHaveLength(1);

    // Nor is a license that no longer works: a trial may replace an expired one.
    server = new FakeServer().on(TRIAL_START, withToken('trial_started', later('trial', 60)));
    const lapsed = memoryStorage();
    await seed(lapsed, { key, instanceId, token: tokens.expired, maxIat: fixtures.now });
    expect((await client({ storage: lapsed }, { ed25519: acceptAll }).startTrial()).outcome).toBe('started');
    expect(await stored(lapsed)).toMatchObject({ token: later('trial', 60) });
  });

  it('replaces a stored record that holds no working license, and a replayed answer is no verdict', async () => {
    const storage = memoryStorage();
    await seed(storage, { key: 'ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ', instanceId: 'old-instance', token: tokens.yesterday, maxIat: fixtures.now - 86_400 });
    server.on(TRIAL_START, answers.trial_started!);
    const c = client({ storage }, { ed25519: acceptAll });
    expect((await c.startTrial()).outcome).toBe('started');
    expect(await stored(storage)).toEqual({
      v: 1,
      key,
      instanceId,
      token: tokens.trial,
      maxIat: fixtures.now,
      details: { trial: { endsAt: '2026-12-28T12:00:00.000Z', daysLeft: 14, buyUrl: BUY_URL } },
    });
    // The same answer again (its token is not newer than the stored one): nothing changes.
    server.on(TRIAL_START, answers.trial_started!);
    expect(await c.startTrial()).toEqual({ outcome: 'no_answer', retryAfter: null });
    expect(await stored(storage)).toMatchObject({ token: tokens.trial, maxIat: fixtures.now });
    // A newer one: resumed, stored.
    server.on(TRIAL_START, withToken('trial_resumed', later('trial', 60)));
    clock += 60_000;
    expect((await c.startTrial()).outcome).toBe('resumed');
    expect(await stored(storage)).toMatchObject({ token: later('trial', 60), maxIat: fixtures.now + 60 });
  });

  it('asks nothing after close(), and a trial granted after close() is discarded', async () => {
    server.on(TRIAL_START, answers.trial_started!);
    server.delayMs = 20;
    const storage = memoryStorage();
    const c = client({ storage });
    const pending = c.startTrial();
    await server.waitForRequests(1);
    c.close();
    expect(await pending).toEqual({ outcome: 'no_answer', retryAfter: null });
    expect(await stored(storage)).toEqual({});
    expect(c.state.reason).toBe('none');
    expect(await c.startTrial()).toEqual({ outcome: 'no_answer', retryAfter: null });
    expect(server.requests).toHaveLength(1);

    // A trial that ended is a refusal: it counts even when it comes in after close().
    server = new FakeServer().on(TRIAL_START, answers.trial_ended!);
    server.delayMs = 20;
    const endedStorage = memoryStorage();
    const d = client({ storage: endedStorage });
    const ended = d.startTrial();
    await server.waitForRequests(1);
    d.close();
    expect(await ended).toMatchObject({ outcome: 'ended', state: { reason: 'expired' } });
    expect(await stored(endedStorage)).toMatchObject({ key, token: tokens.expired });
  });
});
