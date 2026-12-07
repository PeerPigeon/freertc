// A relay's own signing key, when its operator gave it none.
//
// A relay federates only with a signing identity (relay-overlay.js). `npm run
// deploy` makes one and stores it as the RELAY_IDENTITY_SECRET secret, but the
// Cloudflare "Deploy to Cloudflare" button may not run that script (its deploy
// command can be plain `wrangler deploy`), and then neither the secret nor the
// D1 migrations are there: the relay answered, listed only itself and joined
// no other relay.
//
// So a Worker with a D1 database and no configured identity makes its own key
// the first time it runs and keeps it in its database (one row: the relay's
// key, nothing about any peer or person), and makes the tables the migrations
// would have made. A relay given a key (the secret, or the key pair) never
// touches any of this.
import { generateRandomPair } from 'unsea';
import { decodeRelayIdentitySecret, encodeRelayIdentitySecret } from './relay-identity.js';

/** The tables and columns of migrations/0001 to 0004 (test/relay-self.test.js holds them to the files). */
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS psp_announcements (network TEXT NOT NULL, peer_id TEXT NOT NULL, session_id TEXT, expires_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, PRIMARY KEY (network, peer_id))`,
  `CREATE INDEX IF NOT EXISTS idx_announcements_network_expires ON psp_announcements (network, expires_at_ms)`,
  `CREATE TABLE IF NOT EXISTS psp_relay (id INTEGER PRIMARY KEY AUTOINCREMENT, network TEXT NOT NULL, to_peer_id TEXT NOT NULL, type TEXT NOT NULL, session_id TEXT, message_json TEXT NOT NULL, expires_at_ms INTEGER NOT NULL, created_at_ms INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_relay_lookup ON psp_relay (network, to_peer_id, created_at_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_relay_lookup_ordered ON psp_relay (network, to_peer_id, created_at_ms, id)`,
  `CREATE INDEX IF NOT EXISTS idx_relay_expires ON psp_relay (expires_at_ms)`,
  `CREATE TABLE IF NOT EXISTS psp_relays (url TEXT PRIMARY KEY, name TEXT, registered_at_ms INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_relays_last_seen ON psp_relays (last_seen_ms)`,
  `CREATE TABLE IF NOT EXISTS psp_kad_nodes (node_id TEXT PRIMARY KEY, bucket_index INTEGER NOT NULL, url TEXT NOT NULL, record_json TEXT NOT NULL, expires_at_ms INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_kad_nodes_bucket_seen ON psp_kad_nodes (bucket_index, last_seen_ms DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_kad_nodes_expires ON psp_kad_nodes (expires_at_ms)`,
  `CREATE TABLE IF NOT EXISTS psp_kad_records (routing_key TEXT NOT NULL, owner_node_id TEXT NOT NULL, kind TEXT NOT NULL, sequence INTEGER NOT NULL, record_json TEXT NOT NULL, expires_at_ms INTEGER NOT NULL, PRIMARY KEY (routing_key, owner_node_id, kind))`,
  `CREATE INDEX IF NOT EXISTS idx_kad_records_lookup ON psp_kad_records (routing_key, expires_at_ms, sequence DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_kad_records_expires ON psp_kad_records (expires_at_ms)`,
];
/** Columns later migrations added to a table 0001 made ([table, column, type]). */
export const ADDED_COLUMNS = [
  ['psp_announcements', 'role', 'TEXT'],
  ['psp_announcements', 'local_only', 'INTEGER'],
];
/** Raised when SCHEMA or ADDED_COLUMNS change, so a relay that made the old ones adds the new. */
export const SCHEMA_VERSION = 4;

const SELF_TABLE = `CREATE TABLE IF NOT EXISTS psp_relay_self (id INTEGER PRIMARY KEY CHECK (id = 1), secret TEXT, schema_version INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL)`;

/** Whether the operator gave this relay its key. */
export function hasConfiguredIdentity(env) {
  return Boolean(env?.RELAY_IDENTITY_SECRET || (env?.RELAY_SIGNING_PUBLIC_KEY && env?.RELAY_SIGNING_PRIVATE_KEY));
}

// What this isolate already knows, by env (the object Workers hands every request) and by its database.
const byEnv = new WeakMap();
const byDb = new WeakMap();

/** The key this relay made for itself (an identity secret), once ensureRelaySelf has run; else null. */
export function selfIdentitySecret(env) {
  if (!env || typeof env !== 'object') return null;
  const known = byEnv.get(env) ?? (env.DB && typeof env.DB === 'object' ? byDb.get(env.DB) : undefined);
  return typeof known === 'string' ? known : null;
}

async function readSelf(db) {
  try {
    return await db.prepare('SELECT secret, schema_version FROM psp_relay_self WHERE id = 1').first();
  } catch {
    return null; // no table yet
  }
}

async function columnsOf(db, table) {
  const { results } = await db.prepare(`PRAGMA table_info(${table})`).all();
  return new Set((results ?? []).map((row) => row.name));
}

async function makeSchema(db) {
  for (const sql of SCHEMA) await db.prepare(sql).run();
  for (const [table, column, type] of ADDED_COLUMNS) {
    if ((await columnsOf(db, table)).has(column)) continue;
    try {
      await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
    } catch (error) {
      // Another isolate added it a moment ago.
      if (!(await columnsOf(db, table)).has(column)) throw error;
    }
  }
}

async function makeSelf(db, now) {
  await db.prepare(SELF_TABLE).run();
  await makeSchema(db);
  const pair = await generateRandomPair();
  const secret = encodeRelayIdentitySecret(pair.pub, pair.priv);
  // Whichever isolate writes first wins; every isolate then reads that one key.
  await db.prepare('INSERT OR IGNORE INTO psp_relay_self (id, secret, schema_version, created_at_ms) VALUES (1, ?1, ?2, ?3)')
    .bind(secret, SCHEMA_VERSION, now).run();
  await db.prepare('UPDATE psp_relay_self SET secret = ?1 WHERE id = 1 AND secret IS NULL').bind(secret).run();
  await db.prepare('UPDATE psp_relay_self SET schema_version = ?1 WHERE id = 1 AND schema_version < ?1').bind(SCHEMA_VERSION).run();
  return readSelf(db);
}

async function loadSelf(env, now) {
  const db = env.DB;
  let row = await readSelf(db);
  if (!row?.secret || Number(row.schema_version ?? 0) < SCHEMA_VERSION) row = await makeSelf(db, now);
  const secret = row?.secret ?? null;
  if (!secret) return null;
  decodeRelayIdentitySecret(secret); // a stored key that can't be read is an error, not a new key
  return secret;
}

/**
 * Before anything reads the relay's identity: a relay with a database and no configured key reads its own
 * (making it, and the tables, the first time). Once per isolate; a relay given a key returns at once.
 */
export async function ensureRelaySelf(env, now = Date.now()) {
  if (!env || typeof env !== 'object' || !env.DB || hasConfiguredIdentity(env)) return;
  if (selfIdentitySecret(env)) return;
  const pending = byEnv.get(env) ?? (typeof env.DB === 'object' ? byDb.get(env.DB) : undefined);
  if (pending) { await pending; return; }
  const loading = loadSelf(env, now).then(
    (secret) => {
      if (secret) { byEnv.set(env, secret); if (typeof env.DB === 'object') byDb.set(env.DB, secret); }
      else { byEnv.delete(env); if (typeof env.DB === 'object') byDb.delete(env.DB); }
      return secret;
    },
    (error) => {
      // Tried again on the next request.
      byEnv.delete(env);
      if (typeof env.DB === 'object') byDb.delete(env.DB);
      console.error(`[SELF] relay identity: ${error?.stack || error}`);
      return null;
    },
  );
  byEnv.set(env, loading);
  if (typeof env.DB === 'object') byDb.set(env.DB, loading);
  await loading;
}

/** The identity secret this relay signs with: the configured one, else its own (after ensureRelaySelf). */
export function identitySecretOf(env) {
  return env?.RELAY_IDENTITY_SECRET || selfIdentitySecret(env) || null;
}
