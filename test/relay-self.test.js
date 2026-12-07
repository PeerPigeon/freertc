// A Worker deployed without `npm run deploy` (the Deploy to Cloudflare button running plain
// `wrangler deploy`) has a database but no RELAY_IDENTITY_SECRET and maybe no migrations: it
// makes its own key and tables on first use, and federates.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ADDED_COLUMNS, SCHEMA, ensureRelaySelf, identitySecretOf } from '../src/relay-self.js';
import { isKademliaEnabled, relayNodeIdOf } from '../src/relay-overlay.js';
import { ownNodeId } from '../src/relay-owner.js';
import { decodeRelayIdentitySecret } from '../src/relay-identity.js';

const sqlite = await import('node:sqlite').catch(() => null);
const MIGRATIONS = ['0001_initial.sql', '0002_kademlia_overlay.sql', '0003_announcement_role.sql', '0004_announcement_local_only.sql'];

/** A D1 on SQLite (numbered parameters bound in order), with no migration applied unless asked. */
function d1(raw) {
  return {
    raw,
    prepare(sql) {
      const statement = raw.prepare(sql.replace(/\?\d+/g, '?'));
      const order = [...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1]) - 1);
      const bound = (values) => order.length ? order.map((i) => values[i]) : values;
      const make = (values) => ({
        async run() { const r = statement.run(...bound(values)); return { success: true, meta: { changes: Number(r.changes) } }; },
        async first() { return statement.get(...bound(values)) ?? null; },
        async all() { return { results: statement.all(...bound(values)) }; },
      });
      return { ...make([]), bind: (...values) => make(values) };
    },
  };
}

function shape(raw) {
  const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'psp_%' AND name != 'psp_relay_self' ORDER BY name").all();
  return Object.fromEntries(tables.map(({ name }) => [name, raw.prepare(`PRAGMA table_info(${name})`).all().map((c) => `${c.name}:${c.type}:${c.notnull}:${c.pk}`).sort()]));
}
function indexes(raw) {
  return raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name").all().map((r) => r.name);
}

test('the runtime schema is the migrations\' schema', { skip: !sqlite }, async () => {
  const migrated = new sqlite.DatabaseSync(':memory:');
  for (const file of MIGRATIONS) migrated.exec(readFileSync(fileURLToPath(new URL(`../migrations/${file}`, import.meta.url)), 'utf8'));
  const fresh = new sqlite.DatabaseSync(':memory:');
  await ensureRelaySelf({ DB: d1(fresh) });
  assert.deepEqual(shape(fresh), shape(migrated));
  assert.deepEqual(indexes(fresh), indexes(migrated));
  assert.ok(SCHEMA.length > 0 && ADDED_COLUMNS.length === 2);
});

test('a relay with a database and no key makes one, keeps it, and federates', { skip: !sqlite }, async () => {
  const raw = new sqlite.DatabaseSync(':memory:');
  const env = { DB: d1(raw) };
  assert.equal(isKademliaEnabled(env), false);
  await ensureRelaySelf(env);
  assert.equal(isKademliaEnabled(env), true);
  const nodeId = await relayNodeIdOf(env);
  assert.match(nodeId, /^[0-9a-f]{64}$/);
  assert.equal(await ownNodeId(env), nodeId);
  decodeRelayIdentitySecret(identitySecretOf(env));

  // Another isolate (a new env, the same database) reads the same key.
  const again = { DB: d1(raw) };
  await ensureRelaySelf(again);
  assert.equal(await relayNodeIdOf(again), nodeId);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM psp_relay_self').get().n, 1);
});

test('isolates starting together agree on one key', { skip: !sqlite }, async () => {
  const raw = new sqlite.DatabaseSync(':memory:');
  const envs = Array.from({ length: 4 }, () => ({ DB: d1(raw) }));
  await Promise.all(envs.map((env) => ensureRelaySelf(env)));
  const ids = new Set(await Promise.all(envs.map((env) => relayNodeIdOf(env))));
  assert.equal(ids.size, 1);
});

test('a relay deployed with migrations 0001-0003 only gets the later columns', { skip: !sqlite }, async () => {
  const raw = new sqlite.DatabaseSync(':memory:');
  for (const file of MIGRATIONS.slice(0, 3)) raw.exec(readFileSync(fileURLToPath(new URL(`../migrations/${file}`, import.meta.url)), 'utf8'));
  await ensureRelaySelf({ DB: d1(raw) });
  const columns = raw.prepare('PRAGMA table_info(psp_announcements)').all().map((c) => c.name);
  assert.ok(columns.includes('local_only'));
});

test('a relay given a key never touches its database for one', async () => {
  let asked = 0;
  const DB = { prepare() { asked += 1; throw new Error('not expected'); } };
  await ensureRelaySelf({ DB, RELAY_IDENTITY_SECRET: '{"v":1,"pub":"a","priv":"b"}' });
  await ensureRelaySelf({ DB, RELAY_SIGNING_PUBLIC_KEY: 'a', RELAY_SIGNING_PRIVATE_KEY: 'b' });
  await ensureRelaySelf({});
  assert.equal(asked, 0);
});
