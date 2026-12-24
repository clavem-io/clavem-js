import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClavemClient } from '../src/client';
import type { Platform } from '../src/client';
import { Clavem } from '../src/index';
import { memoryStorage } from '../src/storage';
import { decodeBase64Url } from '../src/token';
import type { ActivateResult, ClavemOptions, ClavemStorage, LicenseState } from '../src/types';
import { FakeServer } from './fake-server';
import type { Reply } from './fake-server';
import { answers, fixtures } from './load-fixtures';

const { key, productId, publicKey, tokens, instanceId, fingerprint } = fixtures;
const RECORD = 'clavem-75';
const HOUR = 3_600_000;
const DAY = 86_400;
const ACTIVATE = '/v1/licenses/activate';
const VALIDATE = '/v1/licenses/validate';
const DEACTIVATE = '/v1/licenses/deactivate';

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
  // In this order: a spy on a faked setTimeout is restored before the real timers come back.
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function platform(over: Partial<Platform> = {}): Platform {
  return {
    storage: memoryStorage(),
    fingerprint: async () => fingerprint,
    deviceName: async () => "Ada's MacBook Pro",
    deviceInfo: () => ({ os: 'macos', os_version: '15.2' }),
    userAgent: 'clavem-js/1.0.0',
    ...over,
  };
}

function client(options: Partial<ClavemOptions> = {}, over: Partial<Platform> = {}): ClavemClient {
  const c = new ClavemClient({ productId, publicKey, fetch: server.fetch, now: () => clock, autoCheck: false, ...options }, platform(over));
  clients.push(c);
  return c;
}

async function seed(storage: ClavemStorage, record: Record<string, unknown>): Promise<void> {
  await storage.set(RECORD, JSON.stringify({ v: 1, ...record }));
}

async function stored(storage: ClavemStorage): Promise<Record<string, any>> {
  const raw = await storage.get(RECORD);
  return raw ? JSON.parse(raw) : {};
}

/** A record of this device's activation, its token issued at `iat`. */
const activation = (token = tokens.active!, maxIat = fixtures.now) => ({ key, instanceId, token, maxIat });

function claimsOf(name: string): Record<string, any> {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(tokens[name]!.split('.')[1]!)));
}

/** A fixture token with other claims (a claim set to undefined is left out). Only a client whose Ed25519 check accepts everything takes it. */
function craft(name: string, patch: Record<string, unknown>): string {
  const [prefix, , signature] = tokens[name]!.split('.');
  return `${prefix}.${Buffer.from(JSON.stringify({ ...claimsOf(name), ...patch })).toString('base64url')}.${signature}`;
}
const acceptAll = async () => true;

/** A fixture token as the server's next answer would carry it, issued `seconds` later. Needs `acceptAll`. */
function later(name: string, seconds: number): string {
  const c = claimsOf(name);
  return craft(name, { iat: c.iat + seconds, refresh_by: c.refresh_by + seconds });
}

/** An answer of the fixtures with another token in it. */
const withToken = (name: string, token: string): Reply => ({ status: answers[name]!.status, body: { ...body(name), token } });

const body = (name: string) => answers[name]!.body as Record<string, any>;

describe('check', () => {
  it('makes no request when nothing is stored', async () => {
    const c = client();
    expect(c.state.reason).toBe('none');
    const state = await c.check();
    expect(state).toEqual({ licensed: false, reason: 'none', message: null, source: 'none', offline: false, license: null });
    expect(server.requests).toHaveLength(0);
    expect(c.keptKey).toBeNull();
  });

  it('answers from the token without a network on the same UTC day', async () => {
    server.on(ACTIVATE, answers.activate_ok!);
    const storage = memoryStorage();
    expect((await client({ storage }).activate(key)).outcome).toBe('activated');

    server.network = false;
    clock += 11 * HOUR; // 23:00 UTC, the same day
    const state = await client({ storage }).check(); // the next launch
    expect(state).toMatchObject({ licensed: true, reason: 'licensed', source: 'token', offline: false });
    expect(state.license).toMatchObject({ key, instanceId, type: 'devices', email: 'ada@example.com', metadata: { team: 'Design' } });
    expect(server.paths).toEqual([ACTIVATE]);
  });

  it('asks the server on the next UTC day', async () => {
    const storage = memoryStorage();
    await seed(storage, activation(tokens.yesterday, fixtures.now - DAY)); // Clavem last answered yesterday
    server.on(VALIDATE, answers.validate_valid!, withToken('validate_valid', later('active', 60)));
    const c = client({ storage, appVersion: '2.1.0' }, { ed25519: acceptAll });
    const state = await c.check();
    expect(server.paths).toEqual([VALIDATE]);
    expect(server.requests[0]!.body).toEqual({
      license_key: key,
      product_id: 75,
      instance_id: instanceId,
      app_version: '2.1.0',
      os: 'macos',
      os_version: '15.2',
    });
    expect(state).toMatchObject({ licensed: true, reason: 'licensed', source: 'server', offline: false });

    // The same day again: from the token. With force: from the server, whose next answer is a newer token.
    expect((await c.check()).source).toBe('token');
    expect(server.requests).toHaveLength(1);
    expect(await c.check({ force: true })).toMatchObject({ source: 'server', offline: false });
    expect(server.requests).toHaveLength(2);
  });

  it('maps every validate answer of the behavior table', async () => {
    async function validate(reply: Reply, options: Partial<ClavemOptions> = {}) {
      server = new FakeServer().on(VALIDATE, reply);
      const storage = memoryStorage();
      await seed(storage, activation(tokens.yesterday, fixtures.now - DAY));
      const c = client({ storage, ...options });
      const state = await c.check();
      expect(server.paths).toEqual([VALIDATE]);
      return { state, record: await stored(storage), c };
    }

    const valid = await validate(answers.validate_valid!);
    expect(valid.state).toMatchObject({ licensed: true, reason: 'licensed', source: 'server', offline: false, message: null });
    expect(valid.record).toMatchObject({ key, instanceId, token: tokens.active, maxIat: fixtures.now, details: { metadata: { team: 'Design' } } });

    for (const [name, reason, token] of [
      ['validate_expired', 'expired', tokens.expired],
      ['validate_disabled', 'disabled', tokens.disabled],
      ['validate_sandbox_full', 'sandbox_full', tokens.test],
      ['validate_revoked', 'revoked', tokens.disabled],
    ] as const) {
      const { state, record, c } = await validate(answers[name]!);
      expect(state, name).toMatchObject({ licensed: false, reason, source: 'server', offline: false, message: body(name).error });
      expect(record, name).toMatchObject({ key, instanceId, token });
      expect(c.keptKey, name).toBeNull();
    }
    expect((await validate(answers.validate_expired!)).state.license).toMatchObject({ status: 'expired', key });

    const suspended = await validate({
      status: 200,
      body: { ...body('validate_revoked'), code: 'seat_suspended', error: 'Your seat is suspended.' },
    });
    expect(suspended.state).toMatchObject({ reason: 'suspended', message: 'Your seat is suspended.', licensed: false });

    // A test token while test licenses are not allowed.
    const testToken = { status: 200, body: { ...body('validate_valid'), token: tokens.test } };
    expect((await validate(testToken)).state).toMatchObject({ licensed: false, reason: 'test_license', source: 'server' });
    expect((await validate(testToken, { allowTestLicenses: true })).state).toMatchObject({ licensed: true, reason: 'licensed' });

    // The license exists, this device's activation does not: a device license answers without a code.
    const removed = await validate(answers.validate_instance_not_found!);
    expect(removed.state).toMatchObject({ licensed: false, reason: 'device_removed', source: 'server', license: null });
    expect(removed.c.keptKey).toBe(key);
    expect(removed.record).toEqual({ v: 1, keptKey: key, maxIat: fixtures.now - DAY });
    expect(await removed.c.check()).toMatchObject({ reason: 'device_removed', licensed: false });
    expect(server.requests).toHaveLength(1); // no activation of its own, now or later

    // Floating and named licenses answer with the code and may leave out the license.
    const withCode = await validate({ status: 404, body: { valid: false, code: 'instance_not_found', error: 'instance_id not found.' } });
    expect(withCode.state.reason).toBe('device_removed');
    expect(withCode.c.keptKey).toBe(key);

    const unknown = await validate(answers.validate_not_found!);
    expect(unknown.state).toMatchObject({ licensed: false, reason: 'not_found', source: 'server', message: 'license_key not found.' });
    expect(unknown.record).toEqual({});
    expect(unknown.c.keptKey).toBeNull();
    expect(await unknown.c.check()).toMatchObject({ reason: 'none' });
    expect(server.requests).toHaveLength(1);

    // No verdict: the stored token decides, offline.
    for (const reply of [
      answers.rate_limited!,
      { status: 500, body: { error: 'Internal error' } },
      { status: 404, text: '<html>Sign in to the hotel network</html>' },
      { status: 200, text: '<html>Sign in to the hotel network</html>' },
      { status: 400, body: { valid: false, error: 'license_key: Too long' } },
      'no_network' as const,
    ]) {
      const { state, record } = await validate(reply);
      expect(state, JSON.stringify(reply)).toMatchObject({ licensed: true, reason: 'licensed', source: 'token', offline: true });
      expect(record).toEqual({ v: 1, ...activation(tokens.yesterday, fixtures.now - DAY) });
    }
  });

  it('keeps the license of a refusal token: disabled from validate still shows the plan, on the next launch too', async () => {
    const storage = memoryStorage();
    await seed(storage, activation(tokens.plan));
    // The server signs a disabled license's plan as well; the recorded token comes from a license without one.
    const disabledWithPlan = craft('disabled', { plan: 'pro', iat: fixtures.now + 60, refresh_by: claimsOf('disabled').refresh_by + 60 });
    server.on(VALIDATE, withToken('validate_disabled', disabledWithPlan));
    const c = client({ storage }, { ed25519: acceptAll });
    expect((await c.check()).license).toMatchObject({ plan: 'pro' });
    const disabled = await c.check({ force: true });
    expect(disabled).toMatchObject({ licensed: false, reason: 'disabled', source: 'server', message: body('validate_disabled').error });
    expect(disabled.license).toMatchObject({ key, plan: 'pro', status: 'disabled', instanceId });
    expect(c.has('export')).toBe(false); // a license that does not work unlocks nothing, whatever it shows

    // The next launch without a network reads the stored refusal token: the same license.
    server.network = false;
    const offline = await client({ storage }, { ed25519: acceptAll }).check();
    expect(offline).toMatchObject({ licensed: false, reason: 'disabled', source: 'token', offline: true });
    expect(offline.license).toMatchObject({ key, plan: 'pro', status: 'disabled' });

    // The recorded answer as it is: its token carries no plan, and the license is there all the same.
    server = new FakeServer().on(VALIDATE, answers.validate_disabled!);
    const recorded = memoryStorage();
    await seed(recorded, activation(tokens.yesterday, fixtures.now - DAY));
    const state = await client({ storage: recorded }).check();
    expect(state).toMatchObject({ licensed: false, reason: 'disabled', license: { key, status: 'disabled', plan: null } });
  });

  it('falls back to the stored token without a network, and says stale after refresh_by', async () => {
    const storage = memoryStorage();
    await seed(storage, activation());
    server.network = false;
    clock += 2 * 24 * HOUR;
    const c = client({ storage }, { ed25519: acceptAll });
    expect(await c.check()).toMatchObject({ licensed: true, reason: 'licensed', source: 'token', offline: true });

    clock = (fixtures.now + 14 * DAY) * 1000; // the token's refresh_by
    const stale = await c.check();
    expect(stale).toMatchObject({ licensed: false, reason: 'stale', source: 'token', offline: true });
    expect(stale.message).toMatch(/checked online/);
    expect(server.paths).toEqual([VALIDATE, VALIDATE]);

    // A token that does not check out counts as none: stale, without a license.
    const broken = memoryStorage();
    await seed(broken, activation(tokens.tampered));
    expect(await client({ storage: broken }).check()).toMatchObject({ licensed: false, reason: 'stale', source: 'none', offline: true, license: null });

    // A clock set far ahead (40 days on, while the server says 25) never locks out a customer whose server answer
    // is good: the answer is judged at its own iat, though this clock is past its refresh_by.
    server.network = true;
    server.on(VALIDATE, withToken('validate_valid', later('active', 25 * DAY)));
    clock = (fixtures.now + 40 * DAY) * 1000;
    expect(await c.check()).toMatchObject({ licensed: true, reason: 'licensed', source: 'server', offline: false });
    expect((await stored(storage)).maxIat).toBe(fixtures.now + 25 * DAY);
  });

  it('retries a 503 once after Retry-After and never a 429', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    /** Starts a check on a new UTC day; the pending check is wrapped so that awaiting `start` does not wait for it. */
    const start = async (...replies: Reply[]) => {
      server = new FakeServer().on(VALIDATE, ...replies);
      const storage = memoryStorage();
      await seed(storage, activation(tokens.yesterday, fixtures.now - DAY));
      return { pending: client({ storage }).check() };
    };

    const retried = (await start(answers.unavailable!, answers.validate_valid!)).pending;
    await server.waitForRequests(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(server.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await server.waitForRequests(2);
    expect(await retried).toMatchObject({ licensed: true, source: 'server' });

    // Twice unavailable: one retry, then the stored token decides.
    const twice = (await start(answers.unavailable!)).pending;
    await server.waitForRequests(1);
    await vi.advanceTimersByTimeAsync(5_000);
    await server.waitForRequests(2);
    expect(await twice).toMatchObject({ licensed: true, source: 'token', offline: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.requests).toHaveLength(2);

    // A Retry-After longer than 10 seconds is not waited for.
    const long = (await start({ status: 503, headers: { 'Retry-After': '30' }, body: body('unavailable') })).pending;
    expect(await long).toMatchObject({ licensed: true, offline: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.requests).toHaveLength(1);

    // A 429 is never retried.
    const limited = (await start(answers.rate_limited!, answers.validate_valid!)).pending;
    expect(await limited).toMatchObject({ licensed: true, source: 'token', offline: true });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(server.requests).toHaveLength(1);
  });

  it('shares one request between calls made at the same time', async () => {
    const storage = memoryStorage();
    await seed(storage, activation(tokens.yesterday, fixtures.now - DAY));
    server.on(VALIDATE, answers.validate_valid!, withToken('validate_valid', later('active', 60)));
    server.delayMs = 20;
    const c = client({ storage }, { ed25519: acceptAll });
    const first = c.check();
    const second = c.check();
    await server.waitForRequests(1);
    const third = c.check(); // while the request is on its way
    const states = await Promise.all([first, second, third]);
    expect(server.requests).toHaveLength(1);
    expect(states[0]).toMatchObject({ licensed: true, source: 'server' });
    expect(states[1]).toBe(states[0]);
    expect(states[2]).toBe(states[0]);

    // A forced check asked for while a plain one runs gets its own request once that one is done.
    const plain = c.check();
    const forced = c.check({ force: true });
    const alsoForced = c.check({ force: true });
    expect((await plain).source).toBe('token');
    expect((await forced).source).toBe('server');
    expect(await alsoForced).toBe(await forced);
    expect(server.requests).toHaveLength(2);
  });

  it('a check asked for after deactivate() or activate() runs after them', async () => {
    const storage = memoryStorage();
    await seed(storage, activation(tokens.yesterday, fixtures.now - DAY));
    server.on(VALIDATE, answers.validate_valid!).on(DEACTIVATE, answers.deactivate_ok!);
    server.delayMs = 20;
    const c = client({ storage });
    const first = c.check();
    await server.waitForRequests(1); // in flight
    const freed = c.deactivate();
    const after = c.check(); // must not join the check from before the deactivation
    expect(await first).toMatchObject({ licensed: true, source: 'server' });
    expect(await freed).toBe(true);
    expect(await after).toMatchObject({ licensed: false, reason: 'none' });
    expect(server.paths).toEqual([VALIDATE, DEACTIVATE]);

    // The same after activate().
    server = new FakeServer().on(VALIDATE, answers.validate_instance_not_found!).on(ACTIVATE, answers.activate_ok!);
    server.delayMs = 20;
    const removed = memoryStorage();
    await seed(removed, activation(tokens.yesterday, fixtures.now - DAY));
    const d = client({ storage: removed });
    const before = d.check();
    await server.waitForRequests(1);
    const activated = d.activate(key);
    const afterwards = d.check();
    expect((await before).reason).toBe('device_removed');
    expect((await activated).outcome).toBe('activated');
    expect(await afterwards).toMatchObject({ licensed: true, source: 'token' });
    expect(server.paths).toEqual([VALIDATE, ACTIVATE]);
  });

  it('a 503 retry wait keeps the awaited check alive until it retries, and close() cancels it without committing anything', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timeouts = vi.spyOn(globalThis, 'setTimeout');
    const record = activation(tokens.yesterday, fixtures.now - DAY);

    // Without close(): the wait holds a reference (somebody awaits the check), the retry happens, the check settles.
    const open = memoryStorage();
    await seed(open, record);
    server.on(VALIDATE, answers.unavailable!, answers.validate_valid!);
    const settled = client({ storage: open }).check();
    await server.waitForRequests(1);
    await vi.advanceTimersByTimeAsync(0); // the 503 is read and its 5 second wait is set
    const wait = timeouts.mock.calls.findIndex(([, ms]) => ms === 5_000);
    expect(wait).toBeGreaterThanOrEqual(0);
    expect((timeouts.mock.results[wait]!.value as { hasRef(): boolean }).hasRef()).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    await server.waitForRequests(2);
    expect(await settled).toMatchObject({ licensed: true, source: 'server' });

    // With close() during the wait: it ends at once, no retry, nothing committed.
    server = new FakeServer().on(VALIDATE, answers.unavailable!, answers.validate_valid!);
    const storage = memoryStorage();
    await seed(storage, record);
    const c = client({ storage });
    const pending = c.check();
    await server.waitForRequests(1);
    await vi.advanceTimersByTimeAsync(0);
    c.close();
    expect(await pending).toMatchObject({ reason: 'none', source: 'none' }); // at once, the state from before
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.requests).toHaveLength(1); // no retry after close()
    expect(c.state.reason).toBe('none');
    expect(await stored(storage)).toEqual({ v: 1, ...record });

    // A grant that comes in after close() is discarded: state and record stay as they were.
    server = new FakeServer().on(VALIDATE, answers.validate_valid!);
    server.delayMs = 1_000;
    const other = memoryStorage();
    await seed(other, record);
    const d = client({ storage: other });
    const late = d.check();
    await server.waitForRequests(1);
    d.close();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await late).toMatchObject({ reason: 'none' });
    expect(d.state.reason).toBe('none');
    expect(await stored(other)).toEqual({ v: 1, ...record });

    // After close() nothing is asked.
    expect(await d.check({ force: true })).toBe(d.state);
    expect(await d.activate(key)).toEqual({ outcome: 'no_answer', retryAfter: null });
    expect(await d.deactivate()).toBe(false);
    expect(server.requests).toHaveLength(1);
  });

  it('a refusal or a confirmed deactivation always counts and is written, even after close(); a late grant does not', async () => {
    // A listener that closes the client while a refusal is committed: the refusal is still written.
    const storage = memoryStorage();
    await seed(storage, activation(tokens.yesterday, fixtures.now - DAY));
    server.on(VALIDATE, answers.validate_revoked!);
    const c = client({ storage });
    c.onChange((s) => {
      if (!s.licensed) c.close();
    });
    expect(await c.check()).toMatchObject({ licensed: false, reason: 'revoked' });
    expect(await stored(storage)).toMatchObject({ key, instanceId, token: tokens.disabled });
    server.network = false;
    expect((await client({ storage }).check()).licensed).toBe(false); // the next launch reads the refusal

    // The same while a deactivation is committed: the record is forgotten.
    server = new FakeServer().on(ACTIVATE, answers.activate_ok!).on(DEACTIVATE, answers.deactivate_ok!);
    const freed = memoryStorage();
    const d = client({ storage: freed });
    expect((await d.activate(key)).outcome).toBe('activated');
    d.onChange((s) => {
      if (!s.licensed) d.close();
    });
    expect(await d.deactivate()).toBe(true);
    expect(await stored(freed)).toEqual({});

    // A deactivation the server confirms after close() erases the stored activation and resolves true.
    server = new FakeServer().on(DEACTIVATE, answers.deactivate_ok!);
    server.delayMs = 20;
    const confirmed = memoryStorage();
    await seed(confirmed, activation());
    const e = client({ storage: confirmed });
    const pending = e.deactivate();
    await server.waitForRequests(1);
    e.close();
    expect(await pending).toBe(true);
    expect(await stored(confirmed)).toEqual({});
    expect(e.state.reason).toBe('none');

    // A refusal that comes in after close() is committed and written too.
    server = new FakeServer().on(VALIDATE, answers.validate_expired!);
    server.delayMs = 20;
    const refused = memoryStorage();
    await seed(refused, activation(tokens.yesterday, fixtures.now - DAY));
    const f = client({ storage: refused });
    const refusal = f.check();
    await server.waitForRequests(1);
    f.close();
    expect(await refusal).toMatchObject({ licensed: false, reason: 'expired' });
    expect(await stored(refused)).toMatchObject({ token: tokens.expired });

    // A grant that comes in after close() is still discarded.
    server = new FakeServer().on(VALIDATE, answers.validate_valid!);
    server.delayMs = 20;
    const granted = memoryStorage();
    await seed(granted, activation(tokens.yesterday, fixtures.now - DAY));
    const g = client({ storage: granted });
    const grant = g.check();
    await server.waitForRequests(1);
    g.close();
    expect(await grant).toMatchObject({ reason: 'none', licensed: false });
    expect(await stored(granted)).toEqual({ v: 1, ...activation(tokens.yesterday, fixtures.now - DAY) });
  });

  it('sends no request after close(), not even the first one of an operation that was under way before it', async () => {
    // A storage whose read waits until the test lets it go: each operation is past its own closed check, loading,
    // when close() comes.
    const gated = async (record: Record<string, unknown> | null) => {
      const inner = memoryStorage();
      if (record) await seed(inner, record);
      let reading!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => (reading = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const storage: ClavemStorage = {
        get: async (name) => {
          reading();
          await gate;
          return inner.get(name);
        },
        set: (name, value) => inner.set(name, value),
        delete: (name) => inner.delete(name),
      };
      return { storage, inner, started, release };
    };
    server.on(ACTIVATE, answers.activate_ok!).on(DEACTIVATE, answers.deactivate_ok!).on(VALIDATE, answers.validate_valid!);

    const a = await gated(null);
    const c = client({ storage: a.storage });
    const activated = c.activate(key);
    await a.started;
    c.close();
    a.release();
    expect(await activated).toEqual({ outcome: 'no_answer', retryAfter: null });

    const d = await gated(activation());
    const e = client({ storage: d.storage });
    const deactivated = e.deactivate();
    await d.started;
    e.close();
    d.release();
    expect(await deactivated).toBe(false);
    expect(await stored(d.inner)).toEqual({ v: 1, ...activation() }); // nothing changed

    const f = await gated(activation(tokens.yesterday, fixtures.now - DAY));
    const g = client({ storage: f.storage });
    const checked = g.check();
    await f.started;
    g.close();
    f.release();
    expect((await checked).licensed).toBe(false);

    expect(server.requests).toHaveLength(0);
  });

  it('does not restart the offline period when the clock is set back, and forgives honest corrections', async () => {
    const storage = memoryStorage();
    await seed(storage, activation());
    server.network = false;
    const at = (days: number, extraMs = 0) => ((clock = (fixtures.now + days * DAY) * 1000 + extraMs), clock);
    const c = client({ storage }, { ed25519: acceptAll });
    at(13);
    expect(await c.check()).toMatchObject({ licensed: true, reason: 'licensed', offline: true });
    at(15);
    expect(await c.check()).toMatchObject({ licensed: false, reason: 'stale', offline: true });
    // The clock goes back inside the window: the 14 days do not start again, not even for a fresh client.
    at(2);
    expect(await c.check()).toMatchObject({ licensed: false, reason: 'stale', offline: true });
    expect(await client({ storage }, { ed25519: acceptAll }).check()).toMatchObject({ licensed: false, reason: 'stale', offline: true });

    // A fresh answer of the server resets it: the same clock is good again.
    server.network = true;
    server.on(VALIDATE, withToken('validate_valid', later('active', 25 * DAY)));
    at(30);
    expect(await client({ storage }, { ed25519: acceptAll }).check({ force: true })).toMatchObject({ licensed: true, source: 'server' });
    server.network = false;
    at(29);
    expect(await client({ storage }, { ed25519: acceptAll }).check()).toMatchObject({ licensed: true, offline: true });
  });

  it('a time zone change or a small correction of the clock does not lock a buyer out', async () => {
    const storage = memoryStorage();
    await seed(storage, activation());
    server.network = false;
    const c = client({ storage }, { ed25519: acceptAll });
    clock += 5 * 24 * HOUR;
    expect(await c.check()).toMatchObject({ licensed: true, offline: true });
    clock -= 50 * 60_000; // 50 minutes back
    expect(await c.check()).toMatchObject({ licensed: true, offline: true });
    clock -= 30 * 60_000; // more than an hour below the highest reading in all
    expect(await c.check()).toMatchObject({ licensed: false, reason: 'stale', offline: true });
  });

  it('a clock that was ahead once heals with the next answer of the server', async () => {
    const storage = memoryStorage();
    await seed(storage, activation());
    server.network = false;
    clock += 10 * 24 * 3600_000;
    expect(await client({ storage }, { ed25519: acceptAll }).check()).toMatchObject({ licensed: true, offline: true });
    clock -= 8 * 24 * 3600_000; // the owner corrects a wrong clock
    expect(await client({ storage }, { ed25519: acceptAll }).check()).toMatchObject({ licensed: false, reason: 'stale', offline: true });
    server.network = true;
    server.on(VALIDATE, withToken('validate_valid', later('active', DAY)));
    expect(await client({ storage }, { ed25519: acceptAll }).check()).toMatchObject({ licensed: true, source: 'server' });
  });

  it('treats a moved-back clock as stale', async () => {
    const storage = memoryStorage();
    await seed(storage, activation());
    server.network = false;
    clock -= HOUR; // 11:00 the same UTC day, before the token was issued
    const c = client({ storage }, { ed25519: acceptAll });
    expect(await c.check()).toMatchObject({ licensed: false, reason: 'stale', offline: true });
    expect(server.paths).toEqual([VALIDATE]); // the server was asked

    // The highest iat ever verified counts, even above the stored token's own.
    const ahead = memoryStorage();
    await seed(ahead, activation(tokens.active, fixtures.now + 2 * 3600));
    clock = fixtures.now * 1000 + HOUR;
    expect(await client({ storage: ahead }).check()).toMatchObject({ reason: 'stale', offline: true });

    // A record without one still counts the token's own iat.
    const bare = memoryStorage();
    await seed(bare, { key, instanceId, token: tokens.active });
    clock = fixtures.now * 1000 - HOUR;
    expect(await client({ storage: bare }).check()).toMatchObject({ reason: 'stale', offline: true });

    // The server's next good answer unlocks, whatever the clock says.
    server.network = true;
    server.on(VALIDATE, withToken('validate_valid', later('active', 60)));
    expect(await c.check()).toMatchObject({ licensed: true, reason: 'licensed', source: 'server' });
  });

  it('treats a replayed answer as no verdict', async () => {
    const storage = memoryStorage();
    await seed(storage, activation()); // the last good answer, issued at fixtures.now
    server.on(VALIDATE, answers.validate_valid!); // that same answer again, as a proxy would replay it
    clock += 24 * HOUR;
    const c = client({ storage }, { ed25519: acceptAll });
    expect(await c.check()).toMatchObject({ licensed: true, reason: 'licensed', source: 'token', offline: true });
    expect(await stored(storage)).toEqual({ v: 1, ...activation() });

    // An older answer, or an older refusal, is no verdict either.
    for (const reply of [withToken('validate_valid', tokens.yesterday!), withToken('validate_disabled', later('disabled', -60))]) {
      server.on(VALIDATE, reply);
      expect(await c.check()).toMatchObject({ licensed: true, source: 'token', offline: true });
      expect(await stored(storage)).toEqual({ v: 1, ...activation() });
    }

    // Past the stored token's refresh_by a replayed valid answer keeps nothing unlocked.
    server.on(VALIDATE, answers.validate_valid!);
    clock = (fixtures.now + 14 * DAY) * 1000 + 1000;
    expect(await c.check()).toMatchObject({ licensed: false, reason: 'stale', source: 'token', offline: true });

    // A replayed activation answer is no answer.
    server.on(ACTIVATE, answers.activate_ok!);
    expect(await c.activate(key)).toEqual({ outcome: 'no_answer', retryAfter: null });
    expect(await stored(storage)).toEqual({ v: 1, ...activation() });

    // A newer token is a verdict, judged at its own iat.
    server.on(VALIDATE, withToken('validate_valid', later('active', 15 * DAY)));
    expect(await c.check()).toMatchObject({ licensed: true, source: 'server', offline: false });
    expect(await stored(storage)).toMatchObject({ token: later('active', 15 * DAY), maxIat: fixtures.now + 15 * DAY });
    expect(server.paths.filter((p) => p === VALIDATE)).toHaveLength(5);
  });

  it('never unlocks with a working token that leaves out this device or names another activation', async () => {
    const noFingerprint = craft('active', { fp: undefined });
    const noInstance = craft('active', { iid: undefined });
    const otherActivation = craft('active', { iid: 'other-instance' });

    // Offline, from the stored token: copied data, so it activates with the stored key.
    for (const token of [noFingerprint, noInstance, otherActivation]) {
      server = new FakeServer().on(ACTIVATE, answers.activate_ok!);
      const storage = memoryStorage();
      await seed(storage, { key, instanceId, token, maxIat: fixtures.now - DAY });
      expect(await client({ storage }, { ed25519: acceptAll }).check()).toMatchObject({ licensed: true, source: 'server' });
      expect(server.paths).toEqual([ACTIVATE]);
      expect(await stored(storage)).toMatchObject({ key, instanceId, token: tokens.active, maxIat: fixtures.now });
    }

    // From the server: the same.
    for (const token of [noFingerprint, noInstance, otherActivation]) {
      server = new FakeServer().on(VALIDATE, withToken('validate_valid', token)).on(ACTIVATE, answers.activate_ok!);
      const storage = memoryStorage();
      await seed(storage, activation(tokens.yesterday, fixtures.now - DAY));
      expect(await client({ storage }, { ed25519: acceptAll }).check()).toMatchObject({ licensed: true, source: 'server' });
      expect(server.paths).toEqual([VALIDATE, ACTIVATE]);
    }

    // Without a network the copied token unlocks nothing; its instance and token go, the key stays.
    server = new FakeServer();
    server.network = false;
    const offline = memoryStorage();
    await seed(offline, { key, instanceId, token: noFingerprint, maxIat: fixtures.now });
    expect(await client({ storage: offline }, { ed25519: acceptAll }).check()).toMatchObject({ licensed: false, reason: 'stale', offline: true });
    expect(await stored(offline)).toEqual({ v: 1, key, maxIat: fixtures.now });

    // An activation whose token leaves out the device, or names another activation than the answer, is no answer.
    for (const token of [noFingerprint, otherActivation]) {
      server = new FakeServer().on(ACTIVATE, withToken('activate_ok', token));
      const storage = memoryStorage();
      expect(await client({ storage }, { ed25519: acceptAll }).activate(key)).toEqual({ outcome: 'no_answer', retryAfter: null });
      expect(await stored(storage)).toEqual({});
    }

    // A refusal may leave both out (the server signs those for removed or suspended people): it still gives its reason.
    const refusal = craft('disabled', { fp: undefined, iid: undefined });
    server = new FakeServer().on(VALIDATE, withToken('validate_disabled', refusal));
    const refused = memoryStorage();
    await seed(refused, activation(tokens.yesterday, fixtures.now - DAY));
    const r = client({ storage: refused }, { ed25519: acceptAll });
    expect(await r.check()).toMatchObject({ licensed: false, reason: 'disabled', source: 'server' });
    expect(await stored(refused)).toMatchObject({ key, instanceId, token: refusal });
    server.network = false;
    expect(await r.check()).toMatchObject({ licensed: false, reason: 'disabled', source: 'token', offline: true });
  });

  it('activates on its own when a key is stored without an activation', async () => {
    const storage = memoryStorage();
    await seed(storage, { key }); // a new Mac: the key came with the backup, the activation did not
    server.on(ACTIVATE, answers.activate_ok!);
    const c = client({ storage });
    const state = await c.check();
    expect(server.paths).toEqual([ACTIVATE]);
    expect(server.requests[0]!.body).toMatchObject({ license_key: key, product_id: 75, fingerprint, instance_name: "Ada's MacBook Pro" });
    expect(state).toMatchObject({ licensed: true, reason: 'licensed', source: 'server' });
    expect(await stored(storage)).toMatchObject({ key, instanceId, token: tokens.active });

    async function newMac(reply: Reply) {
      server = new FakeServer().on(ACTIVATE, reply);
      const s = memoryStorage();
      await seed(s, { key });
      const mac = client({ storage: s });
      return { state: await mac.check(), record: await stored(s), mac };
    }

    // Every device in use: limit_reached, the key stays, the next check tries again.
    const full = await newMac(answers.activate_limit!);
    expect(full.state).toMatchObject({ licensed: false, reason: 'limit_reached', source: 'server', message: body('activate_limit').error });
    expect(full.state.license).toBeNull(); // no token, no license
    expect(full.record).toEqual({ v: 1, key });
    await full.mac.check();
    expect(server.paths).toEqual([ACTIVATE, ACTIVATE]);

    expect((await newMac(answers.activate_seats_full!)).state).toMatchObject({ reason: 'seats_full', licensed: false });
    const expired = await newMac(answers.activate_expired!);
    expect(expired.state).toMatchObject({ reason: 'expired', licensed: false });
    expect(expired.record).toEqual({ v: 1, key });
    expect(expired.state.license).toBeNull();
    const testKey = await newMac(answers.activate_test!);
    expect(testKey.state).toMatchObject({ reason: 'test_license', licensed: false });
    // the answer's test token checked out, so its license shows; it is not stored.
    expect(testKey.state.license).toMatchObject({ key, test: true, instanceId });
    expect(testKey.record).toEqual({ v: 1, key });

    // Only an unknown key is forgotten.
    const unknown = await newMac(answers.activate_not_found!);
    expect(unknown.state).toMatchObject({ reason: 'not_found', licensed: false });
    expect(unknown.record).toEqual({});

    // An answer the SDK does not know (a firewall's 403 in JSON) says nothing about the key: it stays.
    const blocked = await newMac({ status: 403, body: { title: 'Access denied', status: 403 } });
    expect(blocked.state).toMatchObject({ licensed: false, reason: 'stale', offline: true, source: 'none' });
    expect(blocked.record).toEqual({ v: 1, key });

    const offline = await newMac('no_network');
    expect(offline.state).toMatchObject({ licensed: false, reason: 'stale', offline: true, source: 'none', license: null });
    expect(offline.record).toEqual({ v: 1, key });
  });

  it('activates again when the token was copied from another device', async () => {
    const storage = memoryStorage();
    // The other device's token, issued the day before this device activates.
    const otherDevice = craft('yesterday', { fp: 'e'.repeat(64), iid: 'other-instance' });
    await seed(storage, { key, instanceId: 'other-instance', token: otherDevice, maxIat: fixtures.now - DAY });
    server.on(ACTIVATE, answers.activate_ok!);
    const c = client({ storage }, { ed25519: acceptAll });
    const state = await c.check();
    expect(server.paths).toEqual([ACTIVATE]);
    expect(server.requests[0]!.body.fingerprint).toBe(fingerprint);
    expect(state).toMatchObject({ licensed: true, source: 'server' });
    expect(await stored(storage)).toMatchObject({ key, instanceId, token: tokens.active });

    // Without a network the copied token is never trusted; instance and token are gone, the key stays.
    server = new FakeServer();
    server.network = false;
    const copied = memoryStorage();
    await seed(copied, { key, instanceId: 'other-instance', token: otherDevice, maxIat: fixtures.now - DAY });
    expect(await client({ storage: copied }, { ed25519: acceptAll }).check()).toMatchObject({ licensed: false, reason: 'stale', offline: true });
    expect(await stored(copied)).toEqual({ v: 1, key, maxIat: fixtures.now - DAY });

    // Copied without its token: the server's answer names the other device, so this one activates.
    server = new FakeServer()
      .on(VALIDATE, { status: 200, body: { ...body('validate_valid'), token: otherDevice } })
      .on(ACTIVATE, answers.activate_ok!);
    const noToken = memoryStorage();
    await seed(noToken, { key, instanceId: 'other-instance' });
    expect(await client({ storage: noToken }, { ed25519: acceptAll }).check()).toMatchObject({ licensed: true, source: 'server' });
    expect(server.paths).toEqual([VALIDATE, ACTIVATE]);
    expect(await stored(noToken)).toMatchObject({ key, instanceId, token: tokens.active });
  });

  it('notifies listeners only when the state changes', async () => {
    server.on(ACTIVATE, answers.activate_ok!);
    server.on(
      VALIDATE,
      withToken('validate_expired', later('expired', 60)),
      withToken('validate_expired', later('expired', 120)), // the same verdict; only refreshBy moved
      withToken('validate_valid', later('active', 180)),
    );
    const c = client({}, { ed25519: acceptAll });
    const seen: LicenseState[] = [];
    const stop = c.onChange((s) => seen.push(s));

    await c.check(); // none, as before
    expect(seen).toHaveLength(0);
    await c.activate(key);
    expect(seen.map((s) => s.reason)).toEqual(['licensed']);
    await c.check(); // licensed again, from the token
    await c.check();
    expect(seen).toHaveLength(1);
    await c.check({ force: true });
    expect(seen.map((s) => s.reason)).toEqual(['licensed', 'expired']);
    expect(seen[1]).toBe(c.state);
    await c.check({ force: true });
    expect(c.state.license!.refreshBy.getTime()).toBe((claimsOf('expired').refresh_by + 120) * 1000);
    expect(seen).toHaveLength(2);

    stop();
    await c.check({ force: true });
    expect(c.state.reason).toBe('licensed');
    expect(seen).toHaveLength(2);

    const late: string[] = [];
    c.onChange((s) => late.push(s.reason));
    c.close();
    const requests = server.requests.length;
    expect((await c.check({ force: true })).reason).toBe('licensed'); // closed: nothing asked, nothing committed
    expect(server.requests).toHaveLength(requests);
    expect(late).toEqual([]);
  });

  it('checks again once a day with a timer that does not keep the process alive', async () => {
    vi.useFakeTimers({ now: fixtures.now * 1000, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const timeouts = vi.spyOn(globalThis, 'setTimeout');
    const storage = memoryStorage();
    await seed(storage, activation());
    server.on(VALIDATE, withToken('validate_expired', later('expired', DAY)), withToken('validate_valid', later('active', 2 * DAY)));
    const c = client({ storage, autoCheck: true, now: undefined }, { ed25519: acceptAll }); // Date.now, moved by the fake timers
    expect((await c.check()).source).toBe('token');
    await vi.advanceTimersByTimeAsync(0);
    expect(server.requests).toHaveLength(0);

    const daily = timeouts.mock.calls.findIndex(([, ms]) => (ms ?? 0) >= 12 * HOUR);
    expect(daily).toBeGreaterThanOrEqual(0);
    const delay = timeouts.mock.calls[daily]![1]!;
    expect(delay).toBeGreaterThanOrEqual(12 * HOUR); // not before the next UTC midnight
    expect(delay).toBeLessThan(15 * HOUR); // and at most 3 hours after it
    expect((timeouts.mock.results[daily]!.value as { hasRef(): boolean }).hasRef()).toBe(false);

    await vi.advanceTimersByTimeAsync(12 * HOUR - 1);
    expect(server.requests).toHaveLength(0);
    const changed = new Promise<LicenseState>((resolve) => c.onChange(resolve));
    await vi.advanceTimersByTimeAsync(3 * HOUR + 1);
    await server.waitForRequests(1);
    expect(server.paths).toEqual([VALIDATE]);
    expect((await changed).reason).toBe('expired');

    // The day after, again.
    await vi.advanceTimersByTimeAsync(27 * HOUR);
    await server.waitForRequests(2);
    expect(server.requests).toHaveLength(2);

    // close() stops it.
    c.close();
    await vi.advanceTimersByTimeAsync(72 * HOUR);
    expect(server.requests).toHaveLength(2);
  });
});

describe('activate', () => {
  it('activates, stores and answers licensed', async () => {
    server.on(ACTIVATE, answers.activate_ok!);
    const storage = memoryStorage();
    const c = client({ storage, appVersion: '2.1.0' });
    const result = await c.activate(key);
    expect(result.outcome).toBe('activated');
    const state = (result as Extract<ActivateResult, { outcome: 'activated' }>).state;
    expect(state).toMatchObject({ licensed: true, reason: 'licensed', source: 'server', offline: false, message: null });
    expect(state.license).toMatchObject({ key, instanceId, status: 'active', type: 'devices', metadata: { team: 'Design' }, test: false });
    expect(c.state).toBe(state);

    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    expect(request!.url).toBe('https://clavem.io/v1/licenses/activate');
    expect(request!.body).toEqual({
      license_key: key,
      product_id: 75,
      instance_name: "Ada's MacBook Pro",
      fingerprint,
      app_version: '2.1.0',
      os: 'macos',
      os_version: '15.2',
    });
    expect(request!.body.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(request!.headers['content-type']).toBe('application/json');
    expect(request!.headers['user-agent']).toBe('clavem-js/1.0.0');
    expect(request!.signal).toBeInstanceOf(AbortSignal);

    const record = await stored(storage);
    expect(record).toMatchObject({ v: 1, key, instanceId, token: tokens.active, maxIat: fixtures.now });
    expect(record.details).toEqual({ metadata: { team: 'Design' } });
  });

  it('sends the key as the server reads it, and no device details when asked not to', async () => {
    server.on(ACTIVATE, answers.activate_ok!);
    const storage = memoryStorage();
    const c = client({ storage, sendDeviceInfo: false, appVersion: '2.1.0', apiBase: 'http://localhost:4321/' }, { userAgent: undefined });
    const typed = ` ${key.toLowerCase()} `;
    expect((await c.activate(typed)).outcome).toBe('activated');
    const [request] = server.requests;
    expect(request!.url).toBe('http://localhost:4321/v1/licenses/activate');
    expect(request!.body).toEqual({ license_key: key, product_id: 75, instance_name: "Ada's MacBook Pro", fingerprint });
    expect(request!.headers['user-agent']).toBeUndefined();
    expect((await stored(storage)).key).toBe(key);

    // Nothing typed: no request.
    expect(await c.activate('   ')).toMatchObject({ outcome: 'refused', reason: 'not_found' });
    expect(server.requests).toHaveLength(1);
  });

  it('maps every activate answer of the behavior table', async () => {
    async function activate(reply: Reply, options: Partial<ClavemOptions> = {}) {
      server = new FakeServer().on(ACTIVATE, reply);
      const storage = memoryStorage();
      const c = client({ storage, ...options });
      const result = await c.activate(key);
      return { result, record: await stored(storage), c };
    }

    // The fixtures were recorded with three of three devices in use.
    for (const name of ['activate_limit', 'activate_limit_old_server']) {
      const { result, record, c } = await activate(answers[name]!);
      expect(result, name).toEqual({ outcome: 'limit_reached', used: 3, limit: 3, message: 'This license key has reached the activation limit.' });
      expect(record).toEqual({});
      expect(c.state.reason).toBe('none');
    }
    expect((await activate(answers.activate_seats_full!)).result).toEqual({
      outcome: 'seats_full',
      seats: 5,
      inUse: 5,
      message: body('activate_seats_full').error,
    });
    expect((await activate(answers.activate_expired!)).result).toEqual({ outcome: 'refused', reason: 'expired', message: 'This license key has expired.' });
    expect((await activate(answers.activate_disabled!)).result).toEqual({
      outcome: 'refused',
      reason: 'disabled',
      message: 'This license key has been disabled.',
    });
    expect((await activate(answers.activate_not_found!)).result).toEqual({ outcome: 'refused', reason: 'not_found', message: 'license_key not found.' });

    const test = await activate(answers.activate_test!);
    expect(test.result).toMatchObject({ outcome: 'refused', reason: 'test_license' });
    expect((test.result as { message: string }).message).toMatch(/test license/);
    expect(test.record).toEqual({});
    expect(test.c.state.reason).toBe('none');
    const allowed = await activate(answers.activate_test!, { allowTestLicenses: true });
    expect(allowed.result.outcome).toBe('activated');
    expect((allowed.result as Extract<ActivateResult, { outcome: 'activated' }>).state.license!.test).toBe(true);
    expect(allowed.record).toMatchObject({ key, token: tokens.test });

    expect((await activate(answers.rate_limited!)).result).toEqual({ outcome: 'no_answer', retryAfter: 60 });

    // Named seats and the sandbox refuse with a code.
    for (const [code, reason] of [
      ['sandbox_full', 'sandbox_full'],
      ['assignment_revoked', 'revoked'],
      ['seat_suspended', 'suspended'],
    ] as const) {
      const { result } = await activate({ status: 400, body: { activated: false, code, error: `Refused: ${code}.` } });
      expect(result).toEqual({ outcome: 'refused', reason, message: `Refused: ${code}.` });
    }
    // Any other 4xx.
    expect((await activate({ status: 400, body: { activated: false, code: 'fingerprint_required', error: 'fingerprint is required.' } })).result).toEqual({
      outcome: 'refused',
      reason: 'not_found',
      message: 'fingerprint is required.',
    });
    // No verdict. Only the tampered token makes its client warn (once; muted here, counted).
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const reply of [
      'no_network' as const,
      { status: 500, body: { error: 'Internal error' } },
      { status: 503, body: { error: 'Unavailable' } },
      { status: 200, text: '<html>Sign in to the hotel network</html>' },
      { status: 404, text: '<html>Not here</html>' },
      { status: 200, body: { ...body('activate_ok'), token: tokens.tampered } },
    ]) {
      const { result, record } = await activate(reply);
      expect(result, JSON.stringify(reply)).toEqual({ outcome: 'no_answer', retryAfter: null });
      expect(record).toEqual({});
    }
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('warns once when the token in an answer does not verify with the configured public key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    server.on(ACTIVATE, answers.activate_ok!);
    const storage = memoryStorage();
    const c = client({ storage, publicKey: fixtures.otherPublicKey });

    expect(await c.activate(key)).toEqual({ outcome: 'no_answer', retryAfter: null });
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]![0]);
    // Both likely causes: a publicKey of another product, or a runtime without Ed25519 in Web Crypto.
    expect(message).toBe(
      "Clavem: the license token in the server's answer could not be verified. Check that publicKey and productId belong to the same product (a sandbox product has its own), and that this runtime supports Ed25519 or a platform ed25519 function is passed.",
    );
    for (const secret of [key, tokens.active!, fixtures.otherPublicKey, publicKey]) expect(message).not.toContain(secret);

    // Once per client, not per call.
    expect(await c.activate(key)).toEqual({ outcome: 'no_answer', retryAfter: null });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(server.paths).toEqual([ACTIVATE, ACTIVATE]);
    expect(await stored(storage)).toEqual({});
    expect(c.state.reason).toBe('none');

    // Each client warns once on its own, from a check's answer too; the stored license is left as it was.
    const kept = memoryStorage();
    await seed(kept, activation());
    server.on(VALIDATE, answers.validate_valid!);
    clock += 24 * HOUR;
    expect(await client({ storage: kept, publicKey: fixtures.otherPublicKey }).check()).toMatchObject({ licensed: false, reason: 'stale', offline: true });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(await stored(kept)).toEqual({ v: 1, ...activation() });

    warn.mockRestore();
    expect(vi.isMockFunction(console.warn)).toBe(false);
  });

  it("fails closed when the app's own fingerprint yields nothing usable, and asks it again next time", async () => {
    server.on(ACTIVATE, answers.activate_ok!);
    const storage = memoryStorage();
    let value: unknown = '';
    const c = client({ storage, fingerprint: () => value as string });
    for (const nothing of ['', '   ', undefined, null, 42, 'x'.repeat(201)]) {
      value = nothing;
      await expect(c.activate(key), String(nothing)).rejects.toThrow(/the fingerprint option/);
    }
    expect(server.requests).toHaveLength(0);
    expect(await stored(storage)).toEqual({}); // no install id either: nothing falls back to it
    value = fingerprint;
    expect((await c.activate(key)).outcome).toBe('activated');
    expect(server.requests[0]!.body.fingerprint).toBe(fingerprint);

    // A function that throws rejects the same way, and is asked again on the next call.
    let ready = false;
    const flaky = client({
      fingerprint: async () => {
        if (!ready) throw new Error('machine id not ready');
        return fingerprint;
      },
    });
    await expect(flaky.activate(key)).rejects.toThrow(/the fingerprint option/);
    expect(server.requests).toHaveLength(1);
    ready = true;
    expect((await flaky.activate(key)).outcome).toBe('activated');

    // check() fails closed too when a stored token has to be compared with this device.
    const kept = memoryStorage();
    await seed(kept, activation());
    await expect(client({ storage: kept, fingerprint: () => '' }).check()).rejects.toThrow(/the fingerprint option/);
    expect(await stored(kept)).toEqual({ v: 1, ...activation() });
  });

  it("falls back to the install id only when the platform's own fingerprint yields nothing", async () => {
    server.on(ACTIVATE, answers.activate_ok!);
    const storage = memoryStorage();
    // The fixture token names fixtures.fingerprint, not this install id's: copied, so no answer.
    expect(await client({ storage }, { fingerprint: async () => '' }).activate(key)).toEqual({ outcome: 'no_answer', retryAfter: null });
    const { installId } = await stored(storage);
    expect(installId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(server.requests[0]!.body.fingerprint).toBe(createHash('sha256').update(`clavem:75:${installId}`).digest('hex'));
  });

  it('replaces whatever was stored', async () => {
    const storage = memoryStorage();
    await seed(storage, { keptKey: 'AAAAA-BBBBB-CCCCC-DDDDD-EEEEE', borrowedUntil: '2026-12-14T20:00:00.000Z' });
    server.on(ACTIVATE, answers.activate_ok!);
    const c = client({ storage });
    await c.check();
    expect(c.keptKey).toBe('AAAAA-BBBBB-CCCCC-DDDDD-EEEEE');
    await c.activate(key);
    expect(c.keptKey).toBeNull();
    expect(await stored(storage)).toEqual({ v: 1, key, instanceId, token: tokens.active, maxIat: fixtures.now, details: { metadata: { team: 'Design' } } });
  });
});

describe('deactivate', () => {
  it('deactivates: frees the seat and forgets, keeps everything without an answer', async () => {
    server.on(ACTIVATE, answers.activate_ok!);
    server.on(DEACTIVATE, answers.deactivate_ok!);
    const storage = memoryStorage();
    const c = client({ storage });
    await c.activate(key);
    const before = await stored(storage);

    server.network = false;
    expect(await c.deactivate()).toBe(false);
    expect(await stored(storage)).toEqual(before);
    expect(c.state.licensed).toBe(true);

    server.network = true;
    expect(await c.deactivate()).toBe(true);
    expect(server.to(DEACTIVATE).at(-1)!.body).toEqual({ license_key: key, product_id: 75, instance_id: instanceId });
    expect(await stored(storage)).toEqual({});
    expect(c.state).toMatchObject({ licensed: false, reason: 'none', source: 'none' });
    expect(c.keptKey).toBeNull();

    // A 404: the seat was free already.
    server = new FakeServer().on(DEACTIVATE, answers.deactivate_not_found!);
    const gone = memoryStorage();
    await seed(gone, activation());
    expect(await client({ storage: gone }).deactivate()).toBe(true);
    expect(await stored(gone)).toEqual({});

    // A 429 or a 5xx is no answer.
    for (const reply of [answers.rate_limited!, { status: 500, body: {} }]) {
      server = new FakeServer().on(DEACTIVATE, reply);
      const kept = memoryStorage();
      await seed(kept, activation());
      expect(await client({ storage: kept }).deactivate()).toBe(false);
      expect(await stored(kept)).toEqual({ v: 1, ...activation() });
    }

    // A key that never got its activation: nothing to free on the server.
    server = new FakeServer();
    const keyOnly = memoryStorage();
    await seed(keyOnly, { key });
    expect(await client({ storage: keyOnly }).deactivate()).toBe(true);
    expect(await stored(keyOnly)).toEqual({});
    expect(server.requests).toHaveLength(0);

    // A device that was removed: the kept key is forgotten too, without a request.
    const removed = memoryStorage();
    await seed(removed, { keptKey: key });
    const r = client({ storage: removed });
    await r.check();
    expect(r.keptKey).toBe(key);
    expect(await r.deactivate()).toBe(true);
    expect(r.keptKey).toBeNull();
    expect(await stored(removed)).toEqual({});
    expect(server.requests).toHaveLength(0);
  });
});

describe('entitlements', () => {
  it('has() and entitlement() read what a working license unlocks', async () => {
    const storage = memoryStorage();
    await seed(storage, activation(tokens.plan));
    const c = client({ storage }, { ed25519: acceptAll });
    expect(c.has('export')).toBe(false); // nothing checked yet
    await c.check();
    expect(c.state.license!.plan).toBe('pro');
    expect(c.has('export')).toBe(true);
    expect(c.entitlement('max_documents')).toBe(1000);
    expect(c.has('max_documents')).toBe(true);
    expect(c.entitlement('themes')).toEqual(['dark', 'sepia']);
    expect(c.has('themes')).toBe(true);
    expect(c.has('sync')).toBe(false);
    expect(c.entitlement('sync')).toBeUndefined();
    expect(c.has('constructor')).toBe(false);
    expect(c.entitlement('toString')).toBeUndefined();

    server.on(VALIDATE, withToken('validate_expired', later('expired', 60)));
    await c.check({ force: true });
    expect(c.state.reason).toBe('expired');
    expect(c.has('export')).toBe(false);
    expect(c.entitlement('max_documents')).toBeUndefined();
  });
});

describe('constructor', () => {
  it('refuses a malformed product id or public key in the constructor', () => {
    const make = (options: Record<string, unknown>) => () => client(options as Partial<ClavemOptions>);
    expect(make({ productId: '75' })).toThrow(TypeError);
    expect(make({ productId: 0 })).toThrow(TypeError);
    expect(make({ productId: 1.5 })).toThrow(TypeError);
    expect(make({ productId: -3 })).toThrow(TypeError);
    expect(make({ publicKey: 'abc' })).toThrow(TypeError);
    expect(make({ publicKey: Buffer.alloc(33).toString('base64url') })).toThrow(TypeError);
    expect(make({ publicKey: publicKey.slice(0, 42) + '!' })).toThrow(TypeError);
    expect(make({ publicKey: 42 })).toThrow(TypeError);
    expect(make({ apiBase: 'http://clavem.io' })).toThrow(TypeError);
    expect(make({ apiBase: 'ftp://localhost' })).toThrow(TypeError);
    expect(make({ apiBase: 'not a url' })).toThrow(TypeError);
    expect(make({ apiBase: 'http://localhost:4321' })).not.toThrow();
    expect(make({ apiBase: 'http://127.0.0.1:8787' })).not.toThrow();
    expect(make({ apiBase: 'http://[::1]:4321' })).not.toThrow();
    expect(make({ apiBase: 'https://licenses.example.com/clavem' })).not.toThrow();
    expect(make({ publicKey: ` ${publicKey}\n` })).not.toThrow();
  });
});

describe('Clavem, the neutral entry', () => {
  it('keeps an install id in its record and makes its fingerprint from it', async () => {
    server.on(ACTIVATE, answers.activate_ok!);
    const storage = memoryStorage();
    const options = { productId, publicKey, storage, fetch: server.fetch, now: () => clock, autoCheck: false };
    const first = new Clavem(options);
    clients.push(first);
    // The fixture token names fixtures.fingerprint, not this install id's: copied data, so no answer, nothing stored.
    expect(await first.activate(key)).toEqual({ outcome: 'no_answer', retryAfter: null });
    const { installId } = await stored(storage);
    expect(installId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const expected = createHash('sha256').update(`clavem:75:${installId}`).digest('hex');
    const [request] = server.requests;
    expect(request!.body.fingerprint).toBe(expected);
    expect(request!.body.instance_name).toBe('Browser');
    expect(request!.headers['user-agent']).toBe('clavem-js/1.0.0'); // Node lets it be set; a browser would not

    // The next launch on the same storage is the same device.
    const second = new Clavem(options);
    clients.push(second);
    expect(await second.activate(key)).toEqual({ outcome: 'no_answer', retryAfter: null });
    expect(server.requests[1]!.body.fingerprint).toBe(expected);

    // With the salt the guide code shipped.
    const salted = new Clavem({ ...options, fingerprintSalt: 'inkwell' });
    clients.push(salted);
    expect(await salted.activate(key)).toEqual({ outcome: 'no_answer', retryAfter: null });
    expect(server.requests[2]!.body.fingerprint).toBe(createHash('sha256').update(`inkwell:${installId}`).digest('hex'));
    expect(await stored(storage)).toEqual({ v: 1, installId });

    // An app's own fingerprint replaces the built-in one.
    const own = new Clavem({ productId, publicKey, storage: memoryStorage(), fetch: server.fetch, now: () => clock, autoCheck: false, fingerprint });
    clients.push(own);
    expect((await own.activate(key)).outcome).toBe('activated');
    expect(server.requests[3]!.body.fingerprint).toBe(fingerprint);
    expect(own.state.licensed).toBe(true);
  });

  it('stores an activation whose token names its install-id fingerprint, and the next launch is the same device', async () => {
    const installId = '1b4e28ba-2fa1-41d2-883f-0016d3cca427';
    const deviceFingerprint = createHash('sha256').update(`clavem:75:${installId}`).digest('hex');
    const token = craft('active', { fp: deviceFingerprint });
    server.on(ACTIVATE, withToken('activate_ok', token));
    // The neutral entry verifies through Web Crypto: accept every signature there, as acceptAll does for ClavemClient.
    vi.spyOn(crypto.subtle, 'verify').mockImplementation(async () => true);
    const storage = memoryStorage();
    await seed(storage, { installId });
    const options = { productId, publicKey, storage, fetch: server.fetch, now: () => clock, autoCheck: false };

    const c = new Clavem(options);
    clients.push(c);
    expect(await c.activate(key)).toMatchObject({ outcome: 'activated', state: { licensed: true, source: 'server' } });
    expect(server.requests[0]!.body.fingerprint).toBe(deviceFingerprint);
    expect(await stored(storage)).toEqual({ v: 1, key, instanceId, token, maxIat: fixtures.now, details: { metadata: { team: 'Design' } }, installId });

    const next = new Clavem(options);
    clients.push(next);
    expect(await next.check()).toMatchObject({ licensed: true, source: 'token' });
    expect(server.requests).toHaveLength(1);
  });

  it('warns once when the runtime has no localStorage and is no browser: the record would live in memory only', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const options = { productId, publicKey, fetch: server.fetch, now: () => clock, autoCheck: false };
    // Node, as Bun: the neutral entry finds no localStorage and keeps the record in memory.
    const c = new Clavem(options);
    clients.push(c);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]![0]);
    expect(message).toContain('@clavem-io/sdk/node');
    expect(message).toContain('memory');
    expect(message).not.toContain(publicKey);
    expect(message).not.toContain(key);

    // With a storage of its own there is nothing to warn about.
    clients.push(new Clavem({ ...options, storage: memoryStorage() }));
    expect(warn).toHaveBeenCalledTimes(1);

    // A browser or webview without localStorage falls back to memory without a warning: the page decides there.
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh)' });
    vi.stubGlobal('localStorage', undefined);
    try {
      clients.push(new Clavem(options));
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
