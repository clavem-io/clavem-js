// Runs without vitest, so it works on Node 18 and 20: loads both builds and checks one fixture token.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fixtures = JSON.parse(readFileSync(new URL('../test/fixtures/tokens.json', import.meta.url), 'utf8'));

const esm = await import('../dist/esm/node.js');
const cjs = require('../dist/cjs/node.js');
const { keyHash } = await import('../dist/esm/key.js');
const { verifyToken } = await import('../dist/esm/token.js');
assert.equal(typeof esm.Clavem, 'function');
assert.equal(typeof cjs.Clavem, 'function');

for (const [name, mod] of [['esm', esm], ['cjs', cjs]]) {
  const claims = await verifyToken(fixtures.tokens.active, fixtures.publicKey, mod.nodeEd25519);
  assert.ok(claims, `${name}: the fixture token verifies through node:crypto`);
  assert.equal(await verifyToken(fixtures.tokens.tampered, fixtures.publicKey, mod.nodeEd25519), null, `${name}: tampered token is refused`);
  assert.equal(await keyHash(fixtures.key, mod.nodeSha256), claims.kh, `${name}: keyHash matches kh`);
}
console.log(`smoke ok on Node ${process.versions.node}`);
