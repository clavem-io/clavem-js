import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClavemClient } from '../src/client';
import type { Platform } from '../src/client';
import { memoryStorage } from '../src/storage';
import type { ClavemOptions, ClavemStorage } from '../src/types';
import { FakeServer } from './fake-server';
import type { Reply } from './fake-server';
import { ACTIVATE, ADDON_CHECKOUT, BORROW, DEACTIVATE, HEARTBEAT, acceptAll, body, craft, later, platform, seed, stored, withToken } from './harness';
import { answers, fixtures } from './load-fixtures';

const { key, productId, publicKey, tokens, instanceId, fingerprint } = fixtures;
const SECOND = 1000;
const HOUR = 3_600_000;
/** heartbeat_ok's `heartbeat_seconds`, in milliseconds. */
const BEAT = 300 * SECOND;
/** 14 December 2026, 12:00 UTC: when the fixture tokens were issued. */
const T0 = fixtures.now * 1000;
/** borrow_ok's `borrowed_until`: 8 hours after T0. */
const BORROWED_UNTIL = '2026-12-14T20:00:00.000Z';

let server: FakeServer;
const clients: ClavemClient[] = [];

beforeEach(() => {
  server = new FakeServer();
  // Date moves with the timers: the client reads Date.now.
  vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  for (const c of clients.splice(0)) c.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function client(options: Partial<ClavemOptions> = {}, over: Partial<Platform> = {}): ClavemClient {
  const c = new ClavemClient({ productId, publicKey, fetch: server.fetch, autoCheck: false, ...options }, platform({ ed25519: acceptAll, ...over }));
  clients.push(c);
  return c;
}

/** A floating seat taken: activate_ok with heartbeat_ok's seat, license and token (the fixtures record no floating activation). */
function seatTaken(token = tokens.floating!, seat: Record<string, unknown> = {}): Reply {
  const beat = body('heartbeat_ok');
  return { status: 200, body: { ...body('activate_ok'), license_key: beat.license_key, seat: { ...beat.seat, ...seat }, token } };
}

/** heartbeat_ok as the server answers it `seconds` after T0: a token issued then, whose lease ends 15 minutes later. */
const renewed = (seconds: number, seat: Record<string, unknown> = {}): Reply => {
  const reply = withToken('heartbeat_ok', later('floating', seconds)) as { status: number; body: Record<string, any> };
  return { status: reply.status, body: { ...reply.body, seat: { ...reply.body.seat, ...seat } } };
};

/** The record of a floating seat taken at T0. */
const seatRecord = () => ({ key, instanceId, token: tokens.floating, maxIat: fixtures.now, heartbeatSeconds: 300 });

/** Lets the answers already given be read and acted on: fetch bodies are read on the event loop, which the fake timers leave alone. */
async function drain(): Promise<void> {
  for (let i = 0; i < 25; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Moves the clock on by `ms`, runs the timers due, and lets what they started finish. */
async function wait(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await drain();
}

/** A client that takes a floating seat at T0 with the first ACTIVATE reply. */
async function seated(storage: ClavemStorage = memoryStorage(), options: Partial<ClavemOptions> = {}): Promise<ClavemClient> {
  const c = client({ storage, ...options });
  expect(await c.activate(key)).toMatchObject({ outcome: 'activated', state: { licensed: true, license: { type: 'floating' } } });
  return c;
}

const beats = () => server.to(HEARTBEAT).length;

describe('floating seats', () => {
  it('sends a heartbeat every heartbeat_seconds of the last answer, from one timer that never keeps the process alive', async () => {
    const timeouts = vi.spyOn(globalThis, 'setTimeout');
    server.on(ACTIVATE, seatTaken()).on(HEARTBEAT, renewed(300), renewed(600, { heartbeat_seconds: 120 }), renewed(720));
    const storage = memoryStorage();
    const c = await seated(storage);
    expect(await stored(storage)).toMatchObject({ key, instanceId, token: tokens.floating, heartbeatSeconds: 300 });
    const armed = timeouts.mock.calls.findIndex(([, ms]) => ms === BEAT);
    expect(armed).toBeGreaterThanOrEqual(0);
    expect((timeouts.mock.results[armed]!.value as { hasRef(): boolean }).hasRef()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    await wait(BEAT - 1);
    expect(beats()).toBe(0);
    await wait(1);
    expect(beats()).toBe(1);
    expect(server.to(HEARTBEAT)[0]!.body).toEqual({ license_key: key, product_id: 75, instance_id: instanceId });
    expect(c.state).toMatchObject({ licensed: true, reason: 'licensed', source: 'server', offline: false });
    expect(c.state.license!.refreshBy).toEqual(new Date((fixtures.now + 1200) * 1000));
    expect(await stored(storage)).toMatchObject({ token: later('floating', 300), maxIat: fixtures.now + 300, heartbeatSeconds: 300 });
    expect(vi.getTimerCount()).toBe(1);

    // The second answer asks for one every 120 seconds from then on.
    await wait(BEAT);
    expect(beats()).toBe(2);
    expect(await stored(storage)).toMatchObject({ token: later('floating', 600), heartbeatSeconds: 120 });
    await wait(120 * SECOND - 1);
    expect(beats()).toBe(2);
    await wait(1);
    expect(beats()).toBe(3);
    expect(vi.getTimerCount()).toBe(1);
    expect(server.paths.filter((path) => path !== HEARTBEAT)).toEqual([ACTIVATE]);
  });

  it('takes a seat again when the heartbeat finds none, and says seats_full when none is free', async () => {
    server
      .on(ACTIVATE, seatTaken(), seatTaken(later('floating', 300)), answers.activate_seats_full!)
      .on(HEARTBEAT, answers.heartbeat_instance_not_found!);
    const storage = memoryStorage();
    const c = await seated(storage);

    await wait(BEAT);
    expect(server.paths).toEqual([ACTIVATE, HEARTBEAT, ACTIVATE]);
    expect(server.to(ACTIVATE)[1]!.body).toMatchObject({ license_key: key, product_id: 75, fingerprint, instance_name: "Ada's MacBook Pro" });
    expect(c.state).toMatchObject({ licensed: true, source: 'server' });
    expect(await stored(storage)).toMatchObject({ key, instanceId, token: later('floating', 300), maxIat: fixtures.now + 300 });
    expect(vi.getTimerCount()).toBe(1);

    await wait(BEAT);
    expect(server.paths).toEqual([ACTIVATE, HEARTBEAT, ACTIVATE, HEARTBEAT, ACTIVATE]);
    expect(c.state).toMatchObject({ licensed: false, reason: 'seats_full', source: 'server', message: body('activate_seats_full').error });
    expect(c.state.license).toMatchObject({ key, type: 'floating' }); // from the seat's token
    // The key stays (the next check tries again); no seat, so no heartbeat.
    expect(await stored(storage)).toEqual({ v: 1, key, maxIat: fixtures.now + 300 });
    expect(vi.getTimerCount()).toBe(0);
    await wait(10 * BEAT);
    expect(server.requests).toHaveLength(5);
  });

  it('keeps the seat without an answer until the lease ends, then lease_ended; a heartbeat that gets through takes it back', async () => {
    server.on(ACTIVATE, seatTaken()).on(HEARTBEAT, renewed(1200));
    const storage = memoryStorage();
    const c = await seated(storage);
    server.network = false;

    await wait(BEAT);
    expect(beats()).toBe(1);
    expect(c.state).toMatchObject({ licensed: true, reason: 'licensed', offline: true });
    await wait(BEAT);
    expect(beats()).toBe(2);
    expect(c.state).toMatchObject({ licensed: true, offline: true });
    // The third missed heartbeat comes when the lease ends (lease_exp): the seat is over.
    await wait(BEAT);
    expect(beats()).toBe(3);
    expect(c.state).toMatchObject({ licensed: false, reason: 'lease_ended', offline: true });
    expect(await stored(storage)).toMatchObject({ key, instanceId, token: tokens.floating });
    expect(vi.getTimerCount()).toBe(1);

    // The network comes back: the next heartbeat takes the seat back.
    server.network = true;
    await wait(BEAT);
    expect(beats()).toBe(4);
    expect(c.state).toMatchObject({ licensed: true, reason: 'licensed', source: 'server', offline: false });
    expect(await stored(storage)).toMatchObject({ token: later('floating', 1200) });
  });

  it('never waits past the end of the lease for the next heartbeat', async () => {
    // A heartbeat every 400 seconds and a lease of 900: misses at 400 and 800, then one at 900, when the lease ends.
    server.on(ACTIVATE, seatTaken(tokens.floating, { heartbeat_seconds: 400 }));
    const c = await seated();
    server.network = false;
    await wait(400 * SECOND);
    await wait(400 * SECOND);
    expect(beats()).toBe(2);
    expect(c.state).toMatchObject({ licensed: true, offline: true });
    await wait(100 * SECOND - 1);
    expect(beats()).toBe(2);
    await wait(1);
    expect(beats()).toBe(3);
    expect(c.state).toMatchObject({ licensed: false, reason: 'lease_ended', offline: true });
  });

  it('counts a heartbeat answer only with a newer token, and maps its refusals', async () => {
    // The fixture token again is not newer than the stored one, so it is no verdict: the stored seat decides.
    server.on(ACTIVATE, seatTaken()).on(HEARTBEAT, answers.heartbeat_ok!);
    const storage = memoryStorage();
    const c = await seated(storage);
    await wait(BEAT);
    expect(beats()).toBe(1);
    expect(c.state).toMatchObject({ licensed: true, offline: true });
    expect(await stored(storage)).toMatchObject({ token: tokens.floating, maxIat: fixtures.now });
    c.close();

    // A license that stopped working: its reason, the seat forgotten, the key kept, no heartbeat after it.
    const cases: [Reply, string, Record<string, unknown>][] = [
      [{ status: 400, body: { renewed: false, error: 'This license key has been disabled.', license_key: { status: 'disabled' } } }, 'disabled', { v: 1, key, maxIat: fixtures.now }],
      [{ status: 400, body: { renewed: false, code: 'sandbox_full', error: 'The sandbox is full.', license_key: { status: 'active' } } }, 'sandbox_full', { v: 1, key, maxIat: fixtures.now }],
      [{ status: 409, body: { renewed: false, code: 'seats_full', error: 'All seats are in use.', seats: 5, seats_in_use: 5 } }, 'seats_full', { v: 1, key, maxIat: fixtures.now }],
      // An unknown key: everything is forgotten.
      [{ status: 404, body: { renewed: false, error: 'license_key not found.' } }, 'not_found', {}],
    ];
    for (const [reply, reason, record] of cases) {
      server = new FakeServer().on(ACTIVATE, seatTaken()).on(HEARTBEAT, reply);
      const own = memoryStorage();
      const d = await seated(own);
      await wait(BEAT);
      expect(d.state).toMatchObject({ licensed: false, reason, source: 'server', message: (reply as { body: { error: string } }).body.error });
      // the seat's token shows its license, unless the key is unknown and forgotten.
      if (reason === 'not_found') expect(d.state.license).toBeNull();
      else expect(d.state.license).toMatchObject({ key, type: 'floating', instanceId });
      expect(await stored(own)).toEqual(record);
      expect(vi.getTimerCount()).toBe(0);
      await wait(10 * BEAT);
      expect(beats()).toBe(1);
      d.close();
    }
  });

  it('at launch: a running lease sends a heartbeat at once, an ended one takes a seat', async () => {
    // The lease runs: a heartbeat at once, then one every heartbeat_seconds.
    const storage = memoryStorage();
    await seed(storage, seatRecord());
    vi.setSystemTime(T0 + 60 * SECOND);
    server.on(HEARTBEAT, renewed(60), renewed(360));
    const c = client({ storage });
    expect(await c.check()).toMatchObject({ licensed: true, reason: 'licensed', source: 'server' });
    expect(server.paths).toEqual([HEARTBEAT]);
    expect(server.requests[0]!.body).toEqual({ license_key: key, product_id: 75, instance_id: instanceId });
    expect(vi.getTimerCount()).toBe(1);
    // The next check() answers from the token while the timer keeps the seat.
    expect(await c.check()).toMatchObject({ licensed: true, source: 'token' });
    expect(server.paths).toEqual([HEARTBEAT]);
    await wait(BEAT);
    expect(server.paths).toEqual([HEARTBEAT, HEARTBEAT]);
    c.close();

    // The lease ended: the stored key takes a seat.
    server = new FakeServer().on(ACTIVATE, seatTaken(later('floating', 960)));
    const ended = memoryStorage();
    await seed(ended, seatRecord());
    vi.setSystemTime(T0 + 960 * SECOND);
    const d = client({ storage: ended });
    expect(await d.check()).toMatchObject({ licensed: true, reason: 'licensed', source: 'server' });
    expect(server.paths).toEqual([ACTIVATE]);
    expect(server.requests[0]!.body).toMatchObject({ license_key: key, product_id: 75, fingerprint, instance_name: "Ada's MacBook Pro" });
    expect(await stored(ended)).toMatchObject({ token: later('floating', 960) });
    expect(vi.getTimerCount()).toBe(1);
    d.close();

    // The lease ended and there is no network: lease_ended from the stored seat, kept, and the heartbeats keep trying.
    server = new FakeServer().on(HEARTBEAT, renewed(1260));
    server.network = false;
    const offline = memoryStorage();
    await seed(offline, seatRecord());
    const e = client({ storage: offline });
    expect(await e.check()).toMatchObject({ licensed: false, reason: 'lease_ended', offline: true });
    expect(server.paths).toEqual([ACTIVATE]);
    expect(await stored(offline)).toEqual({ v: 1, ...seatRecord() });
    expect(vi.getTimerCount()).toBe(1);
    server.network = true;
    await wait(BEAT);
    expect(server.paths).toEqual([ACTIVATE, HEARTBEAT]);
    expect(e.state).toMatchObject({ licensed: true, source: 'server' });
  });

  it('a check() while the heartbeat timer keeps the seat answers from the token; only launch, the timer and force ask', async () => {
    server.on(ACTIVATE, seatTaken(), seatTaken(later('floating', 970))).on(HEARTBEAT, renewed(60), 'no_network');
    const storage = memoryStorage();
    const c = await seated(storage);

    // Three checks within the lease (an app that checks on every window focus): no request.
    for (let i = 0; i < 3; i++) {
      await wait(20 * SECOND);
      expect(await c.check()).toMatchObject({ licensed: true, reason: 'licensed', source: 'token', offline: false });
    }
    expect(server.paths).toEqual([ACTIVATE]);
    expect(vi.getTimerCount()).toBe(1);

    // "Check again" still asks.
    expect(await c.check({ force: true })).toMatchObject({ licensed: true, source: 'server' });
    expect(server.paths).toEqual([ACTIVATE, HEARTBEAT]);

    // The timer's heartbeats go unanswered from now on: they still go out on time, and a check() in between keeps the
    // offline flag the last heartbeat set, without a request.
    await wait(BEAT);
    expect(server.paths).toEqual([ACTIVATE, HEARTBEAT, HEARTBEAT]);
    expect(c.state).toMatchObject({ licensed: true, offline: true });
    await wait(SECOND);
    expect(await c.check()).toMatchObject({ licensed: true, source: 'token', offline: true });
    expect(server.requests).toHaveLength(3);

    // After the lease end without a renewed heartbeat, check() acts as before: the stored key takes a seat.
    await wait(BEAT - SECOND);
    await wait(BEAT);
    expect(c.state).toMatchObject({ licensed: false, reason: 'lease_ended' });
    await wait(10 * SECOND);
    expect(await c.check()).toMatchObject({ licensed: true, source: 'server' });
    expect(server.paths).toEqual([ACTIVATE, HEARTBEAT, HEARTBEAT, HEARTBEAT, HEARTBEAT, ACTIVATE]);
  });

  it('a refused borrow writes nothing and changes nothing: a test token in a build that refuses them', async () => {
    server.on(ACTIVATE, seatTaken()).on(BORROW, withToken('borrow_ok', craft('borrowed', { iat: fixtures.now + 60, test: true })));
    const storage = memoryStorage();
    const c = await seated(storage);
    const before = await stored(storage);
    await wait(60 * SECOND);
    expect(await c.borrow(8)).toEqual({ outcome: 'refused', code: null, message: 'This is a test license and cannot be used in this build.' });
    expect(await stored(storage)).toEqual(before);
    expect(c.state).toMatchObject({ licensed: true, reason: 'licensed' });
    expect(vi.getTimerCount()).toBe(1);
  });

  it('borrow(8) keeps the seat for offline work: no heartbeat until borrowed_until', async () => {
    const borrowedToken = craft('borrowed', { iat: fixtures.now + 60 });
    server
      .on(ACTIVATE, seatTaken())
      .on(BORROW, withToken('borrow_ok', borrowedToken))
      .on(HEARTBEAT, renewed(8 * 3600));
    const storage = memoryStorage();
    const c = await seated(storage);
    await wait(60 * SECOND);
    expect(await c.borrow(8)).toEqual({ outcome: 'borrowed', until: new Date(BORROWED_UNTIL) });
    expect(server.to(BORROW)[0]!.body).toEqual({ license_key: key, product_id: 75, instance_id: instanceId, hours: 8 });
    expect(c.state).toMatchObject({ licensed: true, source: 'server' });
    expect(c.state.license!.refreshBy).toEqual(new Date(BORROWED_UNTIL));
    expect(await stored(storage)).toMatchObject({ key, instanceId, token: borrowedToken, maxIat: fixtures.now + 60, borrowedUntil: BORROWED_UNTIL });
    expect(vi.getTimerCount()).toBe(1);

    // The app quits and starts again offline during the borrow: licensed from the token, nothing asked.
    c.close();
    server.network = false;
    const relaunched = client({ storage });
    expect(await relaunched.check()).toMatchObject({ licensed: true, reason: 'licensed', source: 'token' });
    expect(server.paths).toEqual([ACTIVATE, BORROW]);

    // No heartbeat until the borrow ends; then the heartbeats go on.
    server.network = true;
    await wait(Date.parse(BORROWED_UNTIL) - Date.now() - 1);
    expect(beats()).toBe(0);
    await wait(1);
    expect(beats()).toBe(1);
    expect(relaunched.state).toMatchObject({ licensed: true, source: 'server' });
    expect(await stored(storage)).not.toHaveProperty('borrowedUntil');
  });

  it('a borrow longer than a timer can wait still sends no heartbeat before it ends', async () => {
    // 30 days, more than setTimeout can wait at once.
    const until = new Date(T0 + 720 * HOUR).toISOString();
    const token = craft('borrowed', { iat: fixtures.now + 1, refresh_by: fixtures.now + 720 * 3600, lease_exp: fixtures.now + 720 * 3600 });
    const reply = withToken('borrow_ok', token) as { status: number; body: Record<string, any> };
    server
      .on(ACTIVATE, seatTaken())
      .on(BORROW, { status: 200, body: { ...reply.body, seat: { ...reply.body.seat, borrowed_until: until, lease_expires_at: until } } })
      .on(HEARTBEAT, renewed(720 * 3600));
    const c = await seated();
    expect(await c.borrow(720)).toEqual({ outcome: 'borrowed', until: new Date(until) });
    // The timer wakes once a day, sees the borrow still running and waits again, asking nothing.
    for (let day = 1; day < 30; day++) await wait(24 * HOUR);
    expect(beats()).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
    await wait(24 * HOUR - 1);
    expect(beats()).toBe(0);
    await wait(1);
    expect(beats()).toBe(1);
  });

  it('borrow refusals change nothing', async () => {
    server.on(ACTIVATE, seatTaken()).on(BORROW, answers.borrow_disabled!, 'no_network');
    const storage = memoryStorage();
    const c = await seated(storage);
    const before = await stored(storage);
    expect(await c.borrow(8)).toEqual({ outcome: 'refused', code: 'borrow_disabled', message: body('borrow_disabled').error });
    expect(await c.borrow(8)).toEqual({ outcome: 'no_answer' });
    expect(await stored(storage)).toEqual(before);
    expect(c.state).toMatchObject({ licensed: true });
    await expect(c.borrow(0)).rejects.toThrow(TypeError);
    await expect(c.borrow(1.5)).rejects.toThrow(TypeError);
    // The heartbeats go on as before.
    server.on(HEARTBEAT, renewed(300));
    await wait(BEAT);
    expect(beats()).toBe(1);

    // Nothing stored: nothing to borrow, nothing asked.
    const empty = client();
    expect(await empty.borrow(8)).toMatchObject({ outcome: 'refused', code: null });
    expect(server.to(BORROW)).toHaveLength(2);
  });

  it('release() while a heartbeat is in flight: its late answer stores nothing, no heartbeat follows, the key stays', async () => {
    const storage = memoryStorage();
    const writes: string[] = [];
    const watched: ClavemStorage = {
      get: (name) => storage.get(name),
      set: (name, value) => {
        writes.push(value);
        return storage.set(name, value);
      },
      delete: (name) => storage.delete(name),
    };
    server
      .on(ACTIVATE, seatTaken(), seatTaken(later('floating', 900)))
      .on(HEARTBEAT, renewed(300))
      .on(DEACTIVATE, answers.deactivate_ok!);
    const c = await seated(watched);
    server.delayMs = 1_000;
    await vi.advanceTimersByTimeAsync(BEAT); // the heartbeat goes out and waits for its answer
    await server.waitForRequests(2);
    expect(server.paths).toEqual([ACTIVATE, HEARTBEAT]);

    const released = c.release();
    await wait(1_000); // the heartbeat's answer comes in
    await wait(1_000); // then the release's
    expect(await released).toBe(true);
    expect(server.paths).toEqual([ACTIVATE, HEARTBEAT, DEACTIVATE]);
    expect(server.to(DEACTIVATE)[0]!.body).toEqual({ license_key: key, product_id: 75, instance_id: instanceId });
    expect(writes.some((value) => value.includes(later('floating', 300)))).toBe(false);
    expect(await stored(storage)).toEqual({ v: 1, key, maxIat: fixtures.now });
    expect(c.state).toMatchObject({ licensed: false, reason: 'lease_ended', license: { key, type: 'floating' } });
    expect(vi.getTimerCount()).toBe(0);
    await wait(10 * BEAT);
    expect(beats()).toBe(1);

    // The next check takes a seat again with the kept key.
    server.delayMs = 0;
    expect(await c.check()).toMatchObject({ licensed: true, source: 'server' });
    expect(server.paths).toEqual([ACTIVATE, HEARTBEAT, DEACTIVATE, ACTIVATE]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('release() while a heartbeat that finds no seat is in flight takes no second seat', async () => {
    server.on(ACTIVATE, seatTaken()).on(HEARTBEAT, answers.heartbeat_instance_not_found!).on(DEACTIVATE, answers.deactivate_not_found!);
    const storage = memoryStorage();
    const c = await seated(storage);
    server.delayMs = 1_000;
    await vi.advanceTimersByTimeAsync(BEAT);
    await server.waitForRequests(2);
    const released = c.release();
    await wait(1_000);
    await wait(1_000);
    expect(await released).toBe(true); // a 404: the seat was gone already
    expect(server.paths).toEqual([ACTIVATE, HEARTBEAT, DEACTIVATE]);
    expect(await stored(storage)).toEqual({ v: 1, key, maxIat: fixtures.now });
    await wait(10 * BEAT);
    expect(server.requests).toHaveLength(3);
  });

  it('release() without an answer changes nothing and the heartbeats go on; with no floating seat it asks nothing', async () => {
    server.on(ACTIVATE, seatTaken()).on(DEACTIVATE, 'no_network').on(HEARTBEAT, renewed(300));
    const storage = memoryStorage();
    const c = await seated(storage);
    const before = await stored(storage);
    expect(await c.release()).toBe(false);
    expect(await stored(storage)).toEqual(before);
    expect(c.state).toMatchObject({ licensed: true });
    expect(vi.getTimerCount()).toBe(1);
    await wait(BEAT);
    expect(beats()).toBe(1);
    c.close();

    // A device license holds no floating seat: release() gives nothing back and keeps the activation.
    server = new FakeServer().on(ACTIVATE, answers.activate_ok!);
    const device = memoryStorage();
    const d = client({ storage: device });
    expect((await d.activate(key)).outcome).toBe('activated');
    expect(vi.getTimerCount()).toBe(0);
    expect(await d.release()).toBe(true);
    expect(server.paths).toEqual([ACTIVATE]);
    expect(await stored(device)).toMatchObject({ key, instanceId, token: tokens.active });
    expect(await client().release()).toBe(true);
  });

  it('deactivate() of a floating seat frees it and stops the heartbeats', async () => {
    server.on(ACTIVATE, seatTaken()).on(DEACTIVATE, answers.deactivate_ok!);
    const storage = memoryStorage();
    const c = await seated(storage);
    expect(await c.deactivate()).toBe(true);
    expect(await stored(storage)).toEqual({});
    expect(c.state.reason).toBe('none');
    expect(vi.getTimerCount()).toBe(0);
    await wait(10 * BEAT);
    expect(beats()).toBe(0);
  });

  it('after close(): no heartbeat and nothing new asked; a late grant is discarded, a late refusal or release is written', async () => {
    server.on(ACTIVATE, seatTaken());
    const c = await seated();
    c.close();
    expect(vi.getTimerCount()).toBe(0);
    await wait(10 * BEAT);
    expect(await c.startTrial()).toEqual({ outcome: 'no_answer', retryAfter: null });
    expect(await c.release()).toBe(false);
    expect(await c.borrow(8)).toEqual({ outcome: 'no_answer' });
    expect(await c.addonCheckoutUrl('themes')).toBeNull();
    expect(server.paths).toEqual([ACTIVATE]);

    // A heartbeat in flight when close() comes: its renewal is discarded.
    server = new FakeServer().on(ACTIVATE, seatTaken()).on(HEARTBEAT, renewed(300));
    const kept = memoryStorage();
    const d = await seated(kept);
    server.delayMs = 1_000;
    await vi.advanceTimersByTimeAsync(BEAT);
    await server.waitForRequests(2);
    d.close();
    await wait(1_000);
    expect(await stored(kept)).toMatchObject({ token: tokens.floating, maxIat: fixtures.now });
    expect(d.state).toMatchObject({ licensed: true, offline: false });
    await wait(10 * BEAT);
    expect(beats()).toBe(1);

    // Its refusal is written: the seat is forgotten, the key kept.
    server = new FakeServer()
      .on(ACTIVATE, seatTaken())
      .on(HEARTBEAT, { status: 400, body: { renewed: false, error: 'This license key has been disabled.', license_key: { status: 'disabled' } } });
    const refused = memoryStorage();
    const e = await seated(refused);
    server.delayMs = 1_000;
    await vi.advanceTimersByTimeAsync(BEAT);
    await server.waitForRequests(2);
    e.close();
    await wait(1_000);
    expect(e.state).toMatchObject({ licensed: false, reason: 'disabled' });
    expect(await stored(refused)).toEqual({ v: 1, key, maxIat: fixtures.now });

    // A seat the heartbeat finds gone after close(): nothing new is asked, and the dead seat is forgotten.
    server = new FakeServer().on(ACTIVATE, seatTaken()).on(HEARTBEAT, answers.heartbeat_instance_not_found!);
    const gone = memoryStorage();
    const f = await seated(gone);
    server.delayMs = 1_000;
    await vi.advanceTimersByTimeAsync(BEAT);
    await server.waitForRequests(2);
    f.close();
    await wait(1_000);
    expect(server.paths).toEqual([ACTIVATE, HEARTBEAT]);
    expect(f.state).toMatchObject({ licensed: false, reason: 'lease_ended', license: { key, type: 'floating' } });
    expect(await stored(gone)).toEqual({ v: 1, key, maxIat: fixtures.now });

    // A release the server confirms after close() is written and resolves true.
    server = new FakeServer().on(ACTIVATE, seatTaken()).on(DEACTIVATE, answers.deactivate_ok!);
    const freed = memoryStorage();
    const g = await seated(freed);
    server.delayMs = 1_000;
    const released = g.release();
    await server.waitForRequests(2);
    g.close();
    await wait(1_000);
    expect(await released).toBe(true);
    expect(await stored(freed)).toEqual({ v: 1, key, maxIat: fixtures.now });
  });
});

describe('addonCheckoutUrl', () => {
  it("returns the checkout address for the stored key's license, and null for anything else", async () => {
    server
      .on(ACTIVATE, answers.activate_ok!)
      .on(
        ADDON_CHECKOUT,
        answers.addon_checkout_ok!,
        { status: 409, body: { error: 'Only the person who manages this license can buy add-ons for it.', code: 'addon_owner_only' } },
        { status: 200, body: { url: 'javascript:alert(1)' } },
        'no_network',
      );
    const c = client();
    expect(await c.addonCheckoutUrl('themes')).toBeNull(); // nothing stored: nothing asked
    expect(server.requests).toHaveLength(0);
    expect((await c.activate(key)).outcome).toBe('activated');

    expect(await c.addonCheckoutUrl('themes')).toBe(body('addon_checkout_ok').url);
    expect(server.to(ADDON_CHECKOUT)[0]!.body).toEqual({ license_key: key, product_id: 75, addon: 'themes' });
    expect(await c.addonCheckoutUrl('themes')).toBeNull(); // 409
    expect(await c.addonCheckoutUrl('themes')).toBeNull(); // not an https address
    expect(await c.addonCheckoutUrl('themes')).toBeNull(); // no network
    expect(await c.addonCheckoutUrl('  ')).toBeNull();
    expect(server.to(ADDON_CHECKOUT)).toHaveLength(4);
    await expect(c.addonCheckoutUrl(7 as unknown as string)).rejects.toThrow(TypeError);
    expect(c.state).toMatchObject({ licensed: true });
  });
});
