import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClavemClient } from '../src/client';
import type { Platform } from '../src/client';
import { Clavem } from '../src/index';
import { decodeRecord, encodeRecord, localStorageStorage, memoryStorage } from '../src/storage';
import type { ClavemStorage } from '../src/types';
import { FakeServer } from './fake-server';
import { answers, fixtures } from './load-fixtures';

const RECORD = 'clavem-75';
const ACTIVATE = '/v1/licenses/activate';
const VALIDATE = '/v1/licenses/validate';
const HOUR = 3_600_000;
const DAY = 86_400;
const { key, productId, publicKey, fingerprint, instanceId, tokens } = fixtures;
const clients: ClavemClient[] = [];

afterEach(() => {
  for (const c of clients.splice(0)) c.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function client(storage: ClavemStorage, server: FakeServer, over: Partial<Platform> = {}, now = () => fixtures.now * 1000): ClavemClient {
  const c = new ClavemClient(
    { productId, publicKey, storage, fetch: server.fetch, now, autoCheck: false },
    { storage, fingerprint: async () => fingerprint, deviceName: async () => 'Test Mac', deviceInfo: () => ({}), ...over },
  );
  clients.push(c);
  return c;
}

/** A Storage-shaped stand-in for a browser's localStorage. */
function localStorageStub() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (name: string) => items.get(name) ?? null,
    setItem: (name: string, value: string) => void items.set(name, String(value)),
    removeItem: (name: string) => void items.delete(name),
  };
}

describe('the record', () => {
  it('reads cut-off JSON, another version and a non-object as nothing stored', () => {
    const full = encodeRecord({ v: 1, key, instanceId, token: tokens.active, maxIat: fixtures.now, installId: 'install-1' });
    expect(decodeRecord(full)).toEqual({ v: 1, key, instanceId, token: tokens.active, maxIat: fixtures.now, installId: 'install-1' });
    expect(decodeRecord(full.slice(0, -20))).toEqual({ v: 1 });
    expect(decodeRecord('{"v":9}')).toEqual({ v: 1 });
    // Another version keeps only the install id, so the device stays the same device.
    expect(decodeRecord(JSON.stringify({ v: 9, key, installId: 'install-1' }))).toEqual({ v: 1, installId: 'install-1' });
    for (const raw of ['[1,2]', '42', 'null', '"text"', 'true', '', '{', null]) expect(decodeRecord(raw), String(raw)).toEqual({ v: 1 });
    expect(decodeRecord(42 as unknown as string)).toEqual({ v: 1 });
  });

  it('drops each field it cannot read and keeps the others', () => {
    const raw = JSON.stringify({
      v: 1,
      key: 7,
      instanceId: '',
      token: ['sgt1'],
      maxIat: 'soon',
      heartbeatSeconds: -5,
      borrowedUntil: 3,
      keptKey: key,
      installId: 'install-1',
      details: {
        trial: { endsAt: '2026-12-28T12:00:00.000Z', daysLeft: 14, buyUrl: 7 },
        seats: { total: 5, inUse: 'two', assigned: null },
        metadata: { team: 'Design', size: 3 },
      },
    });
    expect(decodeRecord(raw)).toEqual({
      v: 1,
      keptKey: key,
      installId: 'install-1',
      details: {
        trial: { endsAt: '2026-12-28T12:00:00.000Z', daysLeft: 14, buyUrl: null },
        seats: { total: 5, inUse: null, assigned: null },
        metadata: { team: 'Design' },
      },
    });
    expect(decodeRecord(JSON.stringify({ v: 1, heartbeatSeconds: 300, borrowedUntil: '2026-12-14T20:00:00.000Z' }))).toEqual({
      v: 1,
      heartbeatSeconds: 300,
      borrowedUntil: '2026-12-14T20:00:00.000Z',
    });
  });

  it('a half-written record is nothing stored, never a crash, and a later activation overwrites it', async () => {
    const server = new FakeServer().on(ACTIVATE, answers.activate_ok!);
    const full = encodeRecord({ v: 1, key, instanceId, token: tokens.active, maxIat: fixtures.now });
    for (const raw of [full.slice(0, 30), '{"v":9,"key":"ABCDE"}', '[]', 'undefined']) {
      const storage = memoryStorage();
      await storage.set(RECORD, raw);
      const c = client(storage, server);
      expect(await c.check(), raw).toMatchObject({ licensed: false, reason: 'none' });
      expect((await c.activate(key)).outcome).toBe('activated');
      expect(JSON.parse((await storage.get(RECORD))!)).toMatchObject({ v: 1, key, instanceId, token: tokens.active });
    }
    expect(server.paths).toEqual([ACTIVATE, ACTIVATE, ACTIVATE, ACTIVATE]);

    // The install id of another version's record survives the activation.
    const other = memoryStorage();
    await other.set(RECORD, JSON.stringify({ v: 9, installId: 'install-1' }));
    await client(other, server).activate(key);
    expect(JSON.parse((await other.get(RECORD))!).installId).toBe('install-1');
  });

  it('works with a storage that answers with promises', async () => {
    const inner = memoryStorage();
    const storage: ClavemStorage = {
      get: async (name) => inner.get(name),
      set: async (name, value) => inner.set(name, value),
      delete: async (name) => inner.delete(name),
    };
    const server = new FakeServer().on(ACTIVATE, answers.activate_ok!);
    expect((await client(storage, server).activate(key)).outcome).toBe('activated');
    expect((await client(storage, server).check()).source).toBe('token');
  });
});

describe('localStorageStorage', () => {
  it('keeps each value under its prefix', async () => {
    const stub = localStorageStub();
    vi.stubGlobal('localStorage', stub);
    const storage = localStorageStorage('inkwell.');
    expect(await storage.get(RECORD)).toBeNull();
    await storage.set(RECORD, '{"v":1}');
    expect([...stub.items]).toEqual([['inkwell.clavem-75', '{"v":1}']]);
    expect(await storage.get(RECORD)).toBe('{"v":1}');
    await storage.delete(RECORD);
    expect(stub.items.size).toBe(0);

    await localStorageStorage().set(RECORD, 'x');
    expect(stub.items.get(RECORD)).toBe('x');
  });

  it('is what the neutral Clavem uses in a browser, with its platform as the device name', async () => {
    const stub = localStorageStub();
    vi.stubGlobal('localStorage', stub);
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh)', userAgentData: { platform: 'macOS' } });
    const server = new FakeServer().on(ACTIVATE, answers.activate_ok!);
    const c = new Clavem({ productId, publicKey, fetch: server.fetch, now: () => fixtures.now * 1000, autoCheck: false, fingerprint });
    clients.push(c);
    expect((await c.activate(key)).outcome).toBe('activated');
    expect(JSON.parse(stub.items.get(RECORD)!)).toMatchObject({ v: 1, key, instanceId });
    const [request] = server.requests;
    expect(request!.body.instance_name).toBe('macOS');
    // A browser refuses a User-Agent header, so none is set there.
    expect(request!.headers['user-agent']).toBeUndefined();
  });
});

describe('a storage that fails to write', () => {
  it('rejects the activation only after the server answered, and the next activation gets the seat back', async () => {
    const inner = memoryStorage();
    let failing = true;
    const storage: ClavemStorage = {
      get: (name) => inner.get(name),
      set: (name, value) => {
        if (failing) throw new Error('disk full');
        inner.set(name, value);
      },
      delete: (name) => inner.delete(name),
    };
    const server = new FakeServer().on(ACTIVATE, answers.activate_ok!);
    const c = client(storage, server);
    await expect(c.activate(key)).rejects.toThrow('disk full');
    expect(server.paths).toEqual([ACTIVATE]); // the server had answered
    expect(c.state.reason).toBe('none');
    expect(await inner.get(RECORD)).toBeNull();

    failing = false;
    const again = await c.activate(key);
    expect(again.outcome).toBe('activated');
    expect(server.paths).toEqual([ACTIVATE, ACTIVATE]);
    // The same fingerprint both times: the server hands this device its seat back instead of taking a second one.
    expect(server.requests[1]!.body.fingerprint).toBe(server.requests[0]!.body.fingerprint);
    expect(JSON.parse((await inner.get(RECORD))!)).toMatchObject({ key, instanceId });
  });

  it("keeps the server's refusal when the record cannot be written, and reports that once", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const [name, reason] of [
      ['validate_expired', 'expired'],
      ['validate_revoked', 'revoked'],
      ['validate_instance_not_found', 'device_removed'],
      ['validate_not_found', 'not_found'],
    ] as const) {
      const inner = memoryStorage();
      await inner.set(RECORD, encodeRecord({ v: 1, key, instanceId, token: tokens.yesterday, maxIat: fixtures.now - DAY }));
      const readOnly: ClavemStorage = {
        get: (name) => inner.get(name),
        set: () => {
          throw new Error('read-only');
        },
        delete: () => {
          throw new Error('read-only');
        },
      };
      const server = new FakeServer().on(VALIDATE, answers[name]!);
      // On the stored token's own UTC day it unlocks without a request; then the server refuses.
      const c = client(readOnly, server, {}, () => (fixtures.now - DAY) * 1000 + HOUR);
      expect(await c.check()).toMatchObject({ licensed: true, source: 'token' });
      expect(await c.check({ force: true }), name).toMatchObject({ licensed: false, reason, source: 'server' });
      expect(c.state).toMatchObject({ licensed: false, reason });
      expect(c.keptKey).toBe(reason === 'device_removed' ? key : null);

      // Later checks in this session keep the refusal: the older stored record never brings the license back.
      expect((await c.check()).licensed).toBe(false);
      expect((await c.check({ force: true })).licensed).toBe(false);
      expect(JSON.parse((await inner.get(RECORD))!).token).toBe(tokens.yesterday);
    }
    expect(warn).toHaveBeenCalledTimes(4); // once for each client
    for (const [message] of warn.mock.calls) {
      expect(String(message)).toMatch(/could not be written/);
      expect(String(message)).not.toContain(key);
    }
  });
});
