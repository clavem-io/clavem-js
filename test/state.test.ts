import { beforeAll, describe, expect, it } from 'vitest';
import { keyHash } from '../src/key';
import { NONE_STATE, stateFromToken } from '../src/state';
import { verifyToken } from '../src/token';
import type { Claims } from '../src/token';
import { fixtures } from './load-fixtures';

const { now, key, fingerprint, productId, publicKey } = fixtures;
let kh = '';
const claims: Record<string, Claims> = {};

beforeAll(async () => {
  kh = await keyHash(key);
  for (const [name, token] of Object.entries(fixtures.tokens)) {
    const c = await verifyToken(token, publicKey);
    if (c) claims[name] = c;
  }
});

function derive(name: string, over: Record<string, unknown> = {}) {
  return stateFromToken({
    claims: claims[name]!,
    key,
    keyHash: kh,
    productId,
    fingerprint,
    allowTestLicenses: false,
    nowSeconds: now,
    maxIat: 0,
    ...over,
  });
}

describe('stateFromToken', () => {
  it('active: licensed, fresh, from the token', () => {
    const r = derive('active');
    expect(r.state.licensed).toBe(true);
    expect(r.state.reason).toBe('licensed');
    expect(r.state.source).toBe('token');
    expect(r.state.offline).toBe(false);
    expect(r.usable).toBe(true);
    expect(r.copied).toBe(false);
    expect(r.fresh).toBe(true);
    expect(r.state.license!.type).toBe('devices');
    expect(r.state.license!.email).toBe('ada@example.com');
    expect(r.state.license!.instanceId).toBe(fixtures.instanceId);
  });

  it('yesterday: licensed, not fresh', () => {
    const r = derive('yesterday');
    expect(r.state.licensed).toBe(true);
    expect(r.fresh).toBe(false);
  });

  it('expired and disabled', () => {
    expect(derive('expired').state.reason).toBe('expired');
    expect(derive('expired').state.licensed).toBe(false);
    expect(derive('disabled').state.reason).toBe('disabled');
    expect(derive('disabled').usable).toBe(true);
  });

  it('a test token is test_license unless allowed', () => {
    const refused = derive('test');
    expect(refused.state.licensed).toBe(false);
    expect(refused.state.reason).toBe('test_license');
    const allowed = derive('test', { allowTestLicenses: true });
    expect(allowed.state.licensed).toBe(true);
    expect(allowed.state.license!.test).toBe(true);
  });

  it('stale when refresh_by has passed', () => {
    const r = derive('stale');
    expect(r.state.reason).toBe('stale');
    expect(r.state.licensed).toBe(false);
    expect(r.usable).toBe(true);
  });

  it('floating past its lease is lease_ended; within it is licensed', () => {
    expect(derive('floating').state.licensed).toBe(true);
    expect(derive('floating').state.license!.type).toBe('floating');
    const ended = derive('floating', { nowSeconds: now + 901 });
    expect(ended.state.reason).toBe('lease_ended');
    expect(ended.state.licensed).toBe(false);
  });

  it('named token gives type named', () => {
    expect(derive('named').state.license!.type).toBe('named');
  });

  it('a token of another product, another version or another key is not usable', () => {
    expect(derive('otherProduct').usable).toBe(false);
    expect(derive('badVersion').usable).toBe(false);
    expect(derive('active', { keyHash: '0000000000000000' }).usable).toBe(false);
    const none = derive('active', { claims: null });
    expect(none.usable).toBe(false);
    expect(none.state).toEqual(NONE_STATE);
  });

  it('a different fingerprint means copied data', () => {
    const r = derive('active', { fingerprint: 'f'.repeat(64) });
    expect(r.copied).toBe(true);
    expect(r.usable).toBe(true);
    expect(r.state.licensed).toBe(false);
  });

  it('no fingerprint known skips the device check', () => {
    expect(derive('active', { fingerprint: null }).copied).toBe(false);
  });

  it('a working token must name this device and this activation; a refusal may leave them out', () => {
    const { instanceId } = fixtures;
    expect(derive('active', { instanceId })).toMatchObject({ copied: false, usable: true, state: { licensed: true } });
    for (const over of [
      { claims: { ...claims.active!, fp: undefined } },
      { claims: { ...claims.active!, fp: undefined }, fingerprint: null },
      { claims: { ...claims.active!, iid: undefined }, instanceId },
      { claims: { ...claims.active!, iid: undefined } },
      { instanceId: 'other-instance' },
    ]) {
      const r = derive('active', over);
      expect(r, JSON.stringify(over)).toMatchObject({ copied: true, usable: true, state: { licensed: false } });
    }
    const refusal = derive('disabled', { claims: { ...claims.disabled!, fp: undefined, iid: undefined }, instanceId });
    expect(refusal).toMatchObject({ copied: false, usable: true, state: { licensed: false, reason: 'disabled' } });
    // A refusal that names another device is still copied data.
    expect(derive('disabled', { fingerprint: 'f'.repeat(64) }).copied).toBe(true);
  });

  it('a clock moved back below the highest verified iat is stale', () => {
    const r = derive('active', { maxIat: now + 3600 });
    expect(r.state.reason).toBe('stale');
    expect(r.state.licensed).toBe(false);
    expect(r.usable).toBe(true);
  });

  it('an exp in the past is expired', () => {
    expect(derive('active', { nowSeconds: now + 100 * 86400 }).state.reason).toBe('stale');
    expect(derive('trial', { nowSeconds: now + 30 * 86400 }).state.reason).toBe('expired');
  });

  it('plan and entitlements', () => {
    const l = derive('plan').state.license!;
    expect(l.plan).toBe('pro');
    expect(l.entitlements.export).toBe(true);
    expect(l.entitlements.themes).toEqual(['dark', 'sepia']);
    expect(l.entitlements.max_documents).toBe(1000);
    expect(derive('active').state.license!.entitlements).toEqual({});
    expect(derive('active').state.license!.plan).toBeNull();
  });

  it('trial', () => {
    const l = derive('trial').state.license!;
    expect(l.trial).not.toBeNull();
    expect(l.expiresAt!.getTime()).toBe(claims.trial!.exp! * 1000);
    expect(l.trial!.endsAt!.getTime()).toBe(claims.trial!.exp! * 1000);
    expect(l.trial!.daysLeft).toBe(14);
    expect(derive('active').state.license!.trial).toBeNull();
  });

  it('keeps stored details the token does not carry', () => {
    const r = derive('active', {
      details: { seats: { total: 5, inUse: 2, assigned: null }, metadata: { team: 'Design' } },
    });
    expect(r.state.license!.seats).toEqual({ total: 5, inUse: 2, assigned: null });
    expect(r.state.license!.metadata).toEqual({ team: 'Design' });
    expect(derive('active').state.license!.seats).toBeNull();
    const t = derive('trial', { details: { trial: { endsAt: null, daysLeft: 3, buyUrl: 'https://x.test/buy' } } });
    expect(t.state.license!.trial!.buyUrl).toBe('https://x.test/buy');
    // The buy link is not in the signed token: an address an app must not open never reaches it.
    for (const buyUrl of ['http://x.test/buy', 'javascript:alert(1)', 'file:///etc/passwd', 'x-app://run', 'buy', '']) {
      expect(derive('trial', { details: { trial: { endsAt: null, daysLeft: 3, buyUrl } } }).state.license!.trial, buyUrl).toMatchObject({ buyUrl: null });
    }
    // A trial the last answer describes while the token leaves the claim out: shown from the details, its end from the token's exp.
    const ended = derive('expired', { details: { trial: { endsAt: '2026-12-12T12:00:00.000Z', daysLeft: 0, buyUrl: 'https://x.test/buy' } } });
    expect(ended.state.reason).toBe('expired');
    expect(ended.state.license!.trial).toEqual({ endsAt: new Date(claims.expired!.exp! * 1000), daysLeft: 0, buyUrl: 'https://x.test/buy' });
    expect(derive('expired').state.license!.trial).toBeNull();
  });

  it('dates', () => {
    const l = derive('active').state.license!;
    expect(l.updatesUntil!.getTime()).toBe(claims.active!.uu! * 1000);
    expect(l.refreshBy.getTime()).toBe(claims.active!.refresh_by * 1000);
    expect(l.expiresAt).toBeNull();
  });

  it('valid:false on an active or inactive status is sandbox_full, on expired or disabled it keeps its reason', () => {
    for (const status of ['active', 'inactive'] as const) {
      const r = derive('active', { claims: { ...claims.active!, valid: false, status } });
      expect(r.state.reason).toBe('sandbox_full');
      expect(r.state.licensed).toBe(false);
    }
    expect(derive('active', { claims: { ...claims.active!, valid: false, status: 'expired' } }).state.reason).toBe('expired');
    expect(derive('active', { claims: { ...claims.active!, valid: false, status: 'disabled' } }).state.reason).toBe('disabled');
  });
});
