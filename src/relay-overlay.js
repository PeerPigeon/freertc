import { isCloudRelayUrl, relayFetch } from './relay-fetch.js';
import {
  DEFAULT_K_BUCKET_SIZE,
  DEFAULT_LOOKUP_ALPHA,
  DEFAULT_REPLICATION_FACTOR,
  bucketIndex,
  isNodeId,
  rankProviderRecords,
  scopeRoutingKey,
  selectClosestNodes,
} from './kademlia.js';
import {
  PROVIDER_RECORD_KINDS,
  RELAY_NODE_RECORD_KIND,
  SCOPE_PROVIDER_RECORD_KIND,
  createRelayIdentity,
  createSignedNodeRecord,
  createSignedProviderRecord,
  decodeRelayIdentitySecret,
  isPrivateRelayUrl,
  tunnelNodeIdOf,
  verifySignedRelayRecord,
} from './relay-identity.js';
import { identitySecretOf } from './relay-self.js';

const MAX_ROUTING_CONTACTS = 256 * DEFAULT_K_BUCKET_SIZE;
const MAX_LOOKUP_QUERIES = 24;
const MAX_LOOKUP_RECORDS = 64;
const MAX_PROVIDER_RELAYS = 8;
const MAX_RPC_BODY_BYTES = 128 * 1024;
const RPC_TIMEOUT_MS = 3_000;
// How long a completed bootstrap join is trusted. Every join is a fan-out of
// find RPCs and a database write per contact heard, and the cache is per
// isolate, so a short interval multiplies across every isolate the platform
// starts. Node records live five minutes by default; rejoining at under half
// that keeps this relay announced to its bootstraps without churning them.
// A relay that has live contacts doesn't rejoin: this is only how long one isolate trusts that it
// checked (a database read), not a clock for talking to other relays.
const BOOTSTRAP_REFRESH_INTERVAL_MS = 10 * 60_000;
// A relay announces that it serves a room when it starts serving it, and again only as the
// record nears expiry, never on a peer's heartbeat: a record that has not changed is not
// published again. Nothing withdraws a record, so a room a relay stops serving, or a relay
// that goes away, lapses when the record expires. Both are per relay and room, never per peer.
// Published when the relay starts serving the room; published again only when the relay's own
// copy (in its database, so a new isolate doesn't count as a change) is past half its life.
const PROVIDER_RECORD_TTL_MS = 7 * 24 * 60 * 60_000;
const PROVIDER_PUBLISH_INTERVAL_MS = 10 * 60_000;
const MAX_RECENT_PROVIDER_PUBLISHES = 20_000;
// Which relays serve a room changes only when a relay starts serving it or its record lapses,
// so a lookup is trusted for minutes. A forward that the cached relays cannot deliver asks
// again (refreshRoomProviders), at most once per room per PEER_PROVIDER_REFRESH_MIN_AGE_MS.
const PEER_PROVIDER_LOOKUP_CACHE_MS = 10 * 60_000;
const PEER_PROVIDER_REFRESH_MIN_AGE_MS = 30_000;
const MAX_RECENT_PEER_PROVIDER_LOOKUPS = 2_000;
// A shared pending promise must never park every caller forever. A join or a
// lookup started on behalf of one socket can be abandoned by the platform when
// that socket's request ends; whoever awaits it next would otherwise hang,
// and every relay operation funnels through these two waits.
const SHARED_WAIT_TIMEOUT_MS = 6_000;

function withTimeout(promise, ms, label) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

const identityPromises = new WeakMap();
const joinPromises = new WeakMap();
const recentBootstrapJoins = new WeakMap();
const recentProviderPublishes = new Map();
const recentPeerProviderLookups = new Map();

function rememberPeerProviderLookup(key, entry) {
  recentPeerProviderLookups.delete(key);
  recentPeerProviderLookups.set(key, entry);
  while (recentPeerProviderLookups.size > MAX_RECENT_PEER_PROVIDER_LOOKUPS) {
    recentPeerProviderLookups.delete(recentPeerProviderLookups.keys().next().value);
  }
}

function markProviderPublish(key, now) {
  const previous = Number(recentProviderPublishes.get(key) || 0);
  if (now - previous < PROVIDER_PUBLISH_INTERVAL_MS) return false;

  recentProviderPublishes.delete(key);
  recentProviderPublishes.set(key, now);
  while (recentProviderPublishes.size > MAX_RECENT_PROVIDER_PUBLISHES) {
    recentProviderPublishes.delete(recentProviderPublishes.keys().next().value);
  }
  return true;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

function relayHttpBase(relayUrl) {
  return relayUrl
    .replace(/^wss:\/\//, 'https://')
    .replace(/^ws:\/\//, 'http://')
    .replace(/\/ws$/, '');
}

export function configuredBootstrapUrls(env) {
  const values = [
    ...(typeof env.KADEMLIA_BOOTSTRAP_URLS === 'string' ? env.KADEMLIA_BOOTSTRAP_URLS.split(',') : []),
    env.GLOBAL_RELAY_URL,
  ];
  const urls = new Set();
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) continue;
    let normalized = value.trim().replace(/^https:\/\//, 'wss://').replace(/^http:\/\//, 'ws://');
    if (!normalized.endsWith('/ws')) normalized = `${normalized.replace(/\/$/, '')}/ws`;
    urls.add(normalized);
  }
  return Array.from(urls);
}

export function isKademliaEnabled(env) {
  return Boolean(env?.DB && (
    identitySecretOf(env) ||
    (env?.RELAY_SIGNING_PUBLIC_KEY && env?.RELAY_SIGNING_PRIVATE_KEY)
  ));
}

async function configuredIdentity(env) {
  const secret = identitySecretOf(env);
  if (secret) {
    const identity = decodeRelayIdentitySecret(secret);
    if (!identityPromises.has(env)) {
      identityPromises.set(env, createRelayIdentity(identity.publicKey, identity.privateKey));
    }
    return identityPromises.get(env);
  }

  const publicKey = env?.RELAY_SIGNING_PUBLIC_KEY;
  const privateKey = env?.RELAY_SIGNING_PRIVATE_KEY;
  if (!publicKey && !privateKey) return null;
  if (!publicKey || !privateKey) throw new Error('Both RELAY_SIGNING_PUBLIC_KEY and RELAY_SIGNING_PRIVATE_KEY are required');

  if (!identityPromises.has(env)) {
    identityPromises.set(env, createRelayIdentity(publicKey, privateKey));
  }
  return identityPromises.get(env);
}

/** This relay's signing identity ({ publicKey, privateKey, nodeId }), or null when it has none. */
export async function relayIdentityOf(env) {
  if (!isKademliaEnabled(env)) return null;
  try { return await configuredIdentity(env); } catch { return null; }
}

/**
 * This relay's Kademlia node ID (sha256 of its signing key), or null when it
 * has no federation identity. One relay ID everywhere: the overlay, tunnel
 * paths, the relay list clients rank, and the relay's own PSP peer ID.
 */
export async function relayNodeIdOf(env) {
  if (!isKademliaEnabled(env)) return null;
  try {
    const identity = await configuredIdentity(env);
    return identity?.nodeId ?? null;
  } catch {
    return null;
  }
}

// ---- §13.7 Bad relays ----------------------------------------------------------------------------
// A relay that passes on something altered (a record whose signature doesn't hold) is marked bad here: it
// is left out of lookups and of choosing a room's relay, and told why when it next calls this relay. Kept in
// memory: a relay that restarts and rejoins starts clean, as the spec allows once its operator fixed it.
const badRelays = new Map(); // node id -> { reason, at }
const badNoticesByRelay = new Map(); // relay url -> { reason, at }: what other relays told this one (§13.8)

export function markRelayBad(nodeId, reason, now = Date.now()) {
  if (typeof nodeId === 'string' && nodeId) badRelays.set(nodeId, { reason: String(reason).slice(0, 200), at: now });
}
export function relayMarkedBad(nodeId) {
  return badRelays.get(nodeId) ?? null;
}
/** What other relays said about this one (§13.8): [{ by, reason, at }], for the operator. */
export function markedBadNotices() {
  return [...badNoticesByRelay.entries()].map(([by, notice]) => ({ by, ...notice }));
}

/** 'cloud' unless the relay says otherwise (a Node relay says 'local'). */
export function relayKindOf(env) {
  const kind = String(env?.RELAY_KIND ?? 'cloud').trim().toLowerCase();
  return kind === 'local' ? 'local' : 'cloud';
}

/**
 * spec §13: a cloud relay only introduces peers (FREERTC_LOCAL_FIRST=off turns it back into a revision 4
 * relay). Local relays federate and keep the overlay's records.
 */
export function introducesOnly(env) {
  return relayKindOf(env) === 'cloud' && String(env?.FREERTC_LOCAL_FIRST ?? 'on').trim().toLowerCase() !== 'off';
}

/** A local relay others reach at its own address (§13.1): no tunnel. */
export function isReachableLocal(node) {
  return node?.relay_kind === 'local' && typeof node.url === 'string' && /^wss?:\/\//.test(node.url) && !tunnelNodeIdOf(node.url);
}

/** Whether local relays carry the federation: this one is reachable, or one it knows is (else §13.6). */
function localFederation(context, nodes) {
  return isReachableLocal(context.nodeRecord) || nodes.some(isReachableLocal);
}

/**
 * spec §13.15: which relays a lookup may ask. Cloud relays keep no records (§13.2), so asking them finds
 * nothing and spends a request of their daily limit. While this relay is a reachable local relay, or knows
 * one, only local relays are asked; with none (§13.6) every relay is, as revision 4 did.
 */
function lookupMayAsk(context, nodes) {
  return localFederation(context, nodes) ? (node) => node?.relay_kind === 'local' : () => true;
}

// §13.15: a cloud relay withdraws nothing when the last peer it serves leaves, and its record lives for
// days. It publishes again every PROVIDER_PUBLISH_INTERVAL_MS while it has a peer (it keeps no copy of its
// own), so a record older than this is of a room it no longer serves.
export const CLOUD_PROVIDER_CURRENT_MS = 30 * 60_000;

/** Whether a room's record still says something: always for a local relay, while recent for a cloud one. */
function providerIsCurrent(record, nodesById, now = Date.now()) {
  return !isCloudRelay(record, nodesById) || now - Number(record.issued_at_ms || 0) < CLOUD_PROVIDER_CURRENT_MS;
}

function isCloudRelay(record, nodesById) {
  const node = nodesById.get(record.node_id);
  return node ? (node.relay_kind ?? 'cloud') === 'cloud' : isCloudRelayUrl(record.url);
}

/**
 * The local relay a room belongs on (§13.3, §13.4): of the reachable local relays serving it (its
 * scope-provider records), the one closest to the room's routing key; with none serving it, the closest
 * reachable local relay. Null when no reachable local relay is known (§13.6).
 */
export function chooseRoomRelay(providers, nodes, routingKey) {
  const locals = new Map();
  for (const node of nodes) if (isReachableLocal(node) && isNodeId(node.node_id) && !relayMarkedBad(node.node_id)) locals.set(node.node_id, node);
  const serving = [];
  for (const provider of providers) {
    const node = locals.get(provider?.node_id);
    if (node && !serving.includes(node)) serving.push(node);
  }
  const pool = serving.length ? serving : [...locals.values()];
  return pool.length ? (selectClosestNodes(pool, routingKey, 1)[0]?.url ?? null) : null;
}

// A room's local relay, found once and kept a minute: each introduction to the room isn't a lookup.
const ROOM_RELAY_TTL_MS = 60_000;
const MAX_ROOM_RELAYS = 4_000;
const roomRelays = new Map();

/** Forget a room's local relay (a peer sent there came back unable to reach it). */
export function forgetRoomRelay(selfUrl, network, room) {
  roomRelays.delete(JSON.stringify([selfUrl, network, room]));
}

/** The local relay a room belongs on, from the overlay (§13.3), or null. */
export async function findRoomRelay(env, selfUrl, network, room, options = {}) {
  const key = JSON.stringify([selfUrl, network, room]);
  const cached = roomRelays.get(key);
  if (cached && Date.now() - cached.at < ROOM_RELAY_TTL_MS) return cached.url;
  const context = await overlayContext(env, selfUrl, options);
  if (!context) return null;
  const routingKey = await scopeRoutingKey(network, room);
  await ensureRoutingContacts(context);
  const lookup = await iterativeLookup(context, routingKey, true);
  const providers = lookup.records.filter((record) => record.kind === SCOPE_PROVIDER_RECORD_KIND && record.key === routingKey);
  const url = chooseRoomRelay(providers, [...lookup.nodes, ...await listActiveNodeRecords(context), context.nodeRecord], routingKey);
  roomRelays.set(key, { url, at: Date.now() });
  if (roomRelays.size > MAX_ROOM_RELAYS) roomRelays.delete(roomRelays.keys().next().value);
  return url;
}

/**
 * The pointers this relay signs into its node record. A relay behind NAT is
 * reached through its tunnel, and, when it accepts punched connections
 * (PUNCH_OFFER=on, a Node relay with WebRTC), directly over a data channel
 * introduced through that tunnel. A relay with a public address is reached there.
 */
export function relayReachOf(env, selfUrl) {
  if (!selfUrl) return [];
  const tunnelId = tunnelNodeIdOf(selfUrl);
  if (!tunnelId) return [{ via: 'direct', url: selfUrl }];
  const reach = [];
  if (String(env?.PUNCH_OFFER ?? '').toLowerCase() === 'on') {
    reach.push({ via: 'punch', url: punchOfferUrlFor(selfUrl) });
  }
  reach.push({ via: 'tunnel', url: selfUrl });
  return reach;
}

/** wss://<home>/t/<id>/ws → https://<home>/t/<id>/api/v1/punch/offer */
export function punchOfferUrlFor(relayUrl) {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  url.pathname = url.pathname.replace(/\/ws$/, '/api/v1/punch/offer');
  url.search = '';
  url.hash = '';
  return url.toString();
}

async function overlayContext(env, selfUrl, options = {}) {
  if (!env?.DB || !selfUrl || !isKademliaEnabled(env)) return null;
  // A public relay whose own address is loopback or private has nothing it
  // could announce that another relay could reach: it stays out.
  if (isPublicRelay(env) && isPrivateRelayUrl(selfUrl)) return null;
  const identity = await configuredIdentity(env);
  if (!identity) return null;
  const nodeRecord = await createSignedNodeRecord(identity, {
    url: selfUrl,
    name: env.RELAY_NAME || null,
    connections: options.connections || 0,
    capacity: Number(env.RELAY_CAPACITY || 10_000),
    relayKind: relayKindOf(env),
    reach: relayReachOf(env, selfUrl),
  });
  return { env, db: env.DB, identity, nodeRecord, selfUrl: nodeRecord.url };
}

async function cleanupExpiredOverlay(context) {
  const now = Date.now();
  await Promise.all([
    context.db.prepare('DELETE FROM psp_kad_nodes WHERE expires_at_ms <= ?1').bind(now).run(),
    context.db.prepare('DELETE FROM psp_kad_records WHERE expires_at_ms <= ?1').bind(now).run(),
  ]);
}

async function upsertNodeRecord(context, record) {
  if (record.node_id === context.identity.nodeId) return;
  const index = bucketIndex(context.identity.nodeId, record.node_id);
  const now = Date.now();
  // Every RPC carries a freshly signed requester record, so an unconditional
  // upsert rewrites a row (and both of its indexes) on every message from a
  // contact already known. Rewrite only when the contact is new, has moved, or
  // its stored record has less than half of its lifetime left: rows are still
  // renewed well before they expire, but a busy contact costs one write per
  // half-life instead of one per message. A skipped write changes no rows.
  const written = await context.db.prepare(`
    INSERT INTO psp_kad_nodes
      (node_id, bucket_index, url, record_json, expires_at_ms, last_seen_ms)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(node_id) DO UPDATE SET
      bucket_index = excluded.bucket_index,
      url = excluded.url,
      record_json = excluded.record_json,
      expires_at_ms = excluded.expires_at_ms,
      last_seen_ms = excluded.last_seen_ms
    WHERE psp_kad_nodes.url != excluded.url
      OR (psp_kad_nodes.expires_at_ms - excluded.last_seen_ms) * 2
         <= (excluded.expires_at_ms - excluded.last_seen_ms)
  `).bind(
    record.node_id,
    index,
    record.url,
    JSON.stringify(record),
    record.expires_at_ms,
    now,
  ).run();
  // Nothing was inserted or renewed, so no bucket can have grown past k.
  if (written?.meta?.changes === 0) return;

  await context.db.prepare(`
    DELETE FROM psp_kad_nodes
    WHERE node_id IN (
      SELECT node_id FROM psp_kad_nodes
      WHERE bucket_index = ?1
      ORDER BY last_seen_ms DESC, node_id ASC
      LIMIT -1 OFFSET ?2
    )
  `).bind(index, DEFAULT_K_BUCKET_SIZE).run();
}

// A record read back from the table carries the row's last_seen_ms beside
// the signed fields. That column is bookkeeping, not part of what the relay
// signed, so it is dropped before the signature is checked. Relays already
// deployed still serve their contacts with it attached; without this a new
// relay rejected every second-hand contact those relays offered and only
// ever knew the relays it had spoken to itself.
function signedNodeRecord(record) {
  if (!record || typeof record !== 'object') return record;
  const { last_seen_ms: _lastSeen, ...signed } = record;
  return signed;
}

/**
 * A public relay (the default) never federates a loopback or private address:
 * it neither stores nor passes on a record naming one. Only a relay configured
 * as part of a private mesh (FREERTC_PUBLIC=false) accepts them.
 */
export function isPublicRelay(env) {
  const value = String(env?.FREERTC_PUBLIC ?? 'true').trim().toLowerCase();
  return !['false', '0', 'off', 'no'].includes(value);
}

function allowsPrivateRelays(context) {
  return !isPublicRelay(context?.env);
}

async function acceptNodeRecord(context, record) {
  const signed = signedNodeRecord(record);
  const valid = await verifySignedRelayRecord(signed, { allowedKinds: new Set([RELAY_NODE_RECORD_KIND]) });
  if (!valid) return false;
  if (isPrivateRelayUrl(signed.url) && !allowsPrivateRelays(context)) return false;
  await upsertNodeRecord(context, signed);
  return true;
}

async function listActiveNodeRecords(context) {
  const result = await context.db.prepare(`
    SELECT record_json, last_seen_ms
    FROM psp_kad_nodes
    WHERE expires_at_ms > ?1
    ORDER BY last_seen_ms DESC
    LIMIT ?2
  `).bind(Date.now(), MAX_ROUTING_CONTACTS).all();

  const nodes = [];
  for (const row of result.results || []) {
    try {
      const record = JSON.parse(row.record_json);
      if (isNodeId(record.node_id)) nodes.push({ ...record, last_seen_ms: row.last_seen_ms });
    } catch {}
  }
  return nodes;
}

async function storeProviderRecord(context, record) {
  const valid = await verifySignedRelayRecord(record, { allowedKinds: PROVIDER_RECORD_KINDS });
  if (!valid) return false;
  if (isPrivateRelayUrl(record.url) && !allowsPrivateRelays(context)) return false;
  // §13.2: a relay that only introduces (a cloud relay) checks a record and keeps none: the overlay's
  // records are kept by local relays.
  if (introducesOnly(context.env)) return true;
  await context.db.prepare(`
    INSERT INTO psp_kad_records
      (routing_key, owner_node_id, kind, sequence, record_json, expires_at_ms)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(routing_key, owner_node_id, kind) DO UPDATE SET
      sequence = excluded.sequence,
      record_json = excluded.record_json,
      expires_at_ms = excluded.expires_at_ms
    WHERE excluded.sequence > psp_kad_records.sequence
  `).bind(
    record.key,
    record.node_id,
    record.kind,
    record.sequence,
    JSON.stringify(record),
    record.expires_at_ms,
  ).run();
  return true;
}

async function findLocalProviderRecords(context, routingKey) {
  const result = await context.db.prepare(`
    SELECT record_json
    FROM psp_kad_records
    WHERE routing_key = ?1 AND expires_at_ms > ?2
    ORDER BY sequence DESC
    LIMIT ?3
  `).bind(routingKey, Date.now(), MAX_LOOKUP_RECORDS).all();
  const records = [];
  for (const row of result.results || []) {
    try {
      const record = JSON.parse(row.record_json);
      if (record.key === routingKey) records.push(record);
    } catch {}
  }
  return records;
}

// A relay that can't be reached twice running is dropped from the routing table (and its
// provider records with it): with records that live for days, that is how a relay that went
// away stops being asked. It comes back the moment it talks to this relay again.
const UNREACHABLE_DROP_AFTER = 2;
const unreachableCounts = new Map();

async function noteReachable(context, relayUrl, reached) {
  if (reached) { unreachableCounts.delete(relayUrl); return; }
  const n = (unreachableCounts.get(relayUrl) ?? 0) + 1;
  if (n < UNREACHABLE_DROP_AFTER || !context?.db) { unreachableCounts.set(relayUrl, n); return; }
  unreachableCounts.delete(relayUrl);
  await context.db.prepare('DELETE FROM psp_kad_records WHERE owner_node_id IN (SELECT node_id FROM psp_kad_nodes WHERE url = ?1)').bind(relayUrl).run().catch(() => {});
  await context.db.prepare('DELETE FROM psp_kad_nodes WHERE url = ?1').bind(relayUrl).run().catch(() => {});
}

async function postRpc(relayUrl, path, body, context = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
  try {
    const response = await relayFetch(`${relayHttpBase(relayUrl)}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    await noteReachable(context, relayUrl, true);
    if (!response.ok) {
      // §13.7: another relay says this one is marked bad; its operator is told (§13.8).
      if (response.status === 403) {
        const answer = await response.json().catch(() => null);
        if (answer?.error === 'marked_bad') {
          badNoticesByRelay.set(relayUrl, { reason: String(answer.reason ?? '').slice(0, 200), at: Date.now() });
        }
      }
      return null;
    }
    const responseBody = await response.text();
    if (responseBody.length > MAX_RPC_BODY_BYTES) return null;
    return JSON.parse(responseBody);
  } catch (error) {
    // Not reached at all (refused, timed out); a reply that isn't JSON is not that.
    if (!(error instanceof SyntaxError)) await noteReachable(context, relayUrl, false);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function acceptLookupResponse(context, response, targetId, records, knownNodeIds = null) {
  if (!response?.ok) return [];
  const responseNodes = Array.isArray(response.nodes) ? response.nodes : [];
  const uniqueNodes = Array.from(new Map(
    [response.node, ...responseNodes]
      .filter((node) => typeof node?.node_id === 'string')
      // Another relay's table holds this relay too; a lookup never adds
      // itself to its own shortlist.
      .filter((node) => node.node_id !== context.identity.nodeId)
      .filter((node) => !knownNodeIds?.has(node.node_id))
      .map((node) => [node.node_id, node]),
  ).values());
  const acceptedNodes = await Promise.all(uniqueNodes.map(async (node) => (
    await acceptNodeRecord(context, node) ? node : null
  )));

  const responseRecords = Array.isArray(response.records) ? response.records : [];
  const acceptedRecords = await Promise.all(responseRecords.map(async (record) => {
    if (record?.key !== targetId) return null;
    if (!await verifySignedRelayRecord(record, { allowedKinds: PROVIDER_RECORD_KINDS })) {
      // §13.7: it passed on a record whose signature doesn't hold.
      markRelayBad(response.node?.node_id, 'passed on a record whose signature does not hold');
      return null;
    }
    if (!await storeProviderRecord(context, record)) return null;
    return record;
  }));
  for (const record of acceptedRecords) {
    if (record) records.set(`${record.kind}:${record.node_id}`, record);
  }
  return acceptedNodes.filter(Boolean);
}

async function iterativeLookup(context, targetId, wantRecords = false) {
  const known = new Map();
  const queried = new Set();
  const records = new Map();
  for (const node of await listActiveNodeRecords(context)) if (!relayMarkedBad(node.node_id)) known.set(node.node_id, node);

  let queryCount = 0;
  while (queryCount < MAX_LOOKUP_QUERIES) {
    const candidates = Array.from(known.values());
    const shortlist = selectClosestNodes(candidates.filter(lookupMayAsk(context, candidates)), targetId, DEFAULT_K_BUCKET_SIZE * 2);
    const remainingQueries = MAX_LOOKUP_QUERIES - queryCount;
    const batch = shortlist
      .filter((node) => !queried.has(node.node_id))
      .slice(0, Math.min(DEFAULT_LOOKUP_ALPHA, remainingQueries));
    if (batch.length === 0) break;
    for (const node of batch) queried.add(node.node_id);
    queryCount += batch.length;

    const responses = await Promise.all(batch.map((node) => postRpc(node.url, '/api/v1/kad/find', {
      target: targetId,
      want_records: wantRecords,
      requester: context.nodeRecord,
    }, context)));
    const knownNodeIds = new Set(known.keys());
    const receivedGroups = await Promise.all(
      responses.map((response) => acceptLookupResponse(
        context,
        response,
        targetId,
        records,
        knownNodeIds,
      )),
    );
    for (const received of receivedGroups) {
      for (const node of received) if (!relayMarkedBad(node.node_id)) known.set(node.node_id, node);
    }
  }

  if (wantRecords) {
    for (const record of await findLocalProviderRecords(context, targetId)) {
      if (await verifySignedRelayRecord(record, { allowedKinds: PROVIDER_RECORD_KINDS })) {
        records.set(`${record.kind}:${record.node_id}`, record);
      }
    }
  }

  return {
    nodes: selectClosestNodes(Array.from(known.values()), targetId, DEFAULT_K_BUCKET_SIZE),
    records: Array.from(records.values()),
    queries: queryCount,
  };
}

/** The urls in a random order, so no one seed is every relay's first stop. */
function shuffled(urls) {
  const out = [...urls];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The relays closest to this one among those it has heard of: where to join when no seed answers. */
async function learnedBootstrapUrls(context, exclude) {
  const known = await listActiveNodeRecords(context);
  return selectClosestNodes(known, context.identity.nodeId, DEFAULT_K_BUCKET_SIZE)
    .map((node) => node.url)
    .filter((url) => typeof url === 'string' && url && !exclude.has(url) && url !== context.selfUrl);
}

/**
 * Every relay this one can join or rejoin through: the configured seeds and
 * every live federated relay it knows. Any federated relay is a bootstrap;
 * the configured ones are only where a relay that knows nobody yet starts.
 */
export async function listBootstrapUrls(env, selfUrl, options = {}) {
  const urls = new Set(configuredBootstrapUrls(env));
  const context = await overlayContext(env, selfUrl, options).catch(() => null);
  if (context) {
    for (const node of await listActiveNodeRecords(context)) {
      if (typeof node?.url === 'string' && node.url) urls.add(node.url);
    }
  }
  urls.delete(selfUrl);
  if (context) urls.delete(context.selfUrl);
  return [...urls];
}

// The standard Kademlia join. No relay is the hub: any relay can be a seed, and a seed answers
// with the relays closest to the joiner's own id, which is how a new relay is directed to the
// ones near it. So one seed is asked, in random order, and the first to answer is enough;
// asking every seed and every relay ever heard of at once was a fan-out that grew with the
// network and that every receiver wrote down. Relays learned from earlier answers are only
// tried when every configured seed is unreachable, so a relay still rejoins through its
// neighbours when the seeds are down.
async function joinBootstrap(context) {
  const seeds = shuffled(configuredBootstrapUrls(context.env).filter((url) => url !== context.selfUrl));
  const tried = [];
  const records = new Map();
  const askOneOf = async (urls) => {
    for (const url of urls) {
      tried.push(url);
      const response = await postRpc(url, '/api/v1/kad/find', {
        target: context.identity.nodeId,
        want_records: false,
        requester: context.nodeRecord,
      }, context);
      if (response?.ok) {
        await acceptLookupResponse(context, response, context.identity.nodeId, records);
        return true;
      }
    }
    return false;
  };
  // Every federated relay is a bootstrap: a relay rejoins through any one it knows, configured or not.
  const joined = await askOneOf(seeds) || await askOneOf(shuffled(await learnedBootstrapUrls(context, new Set(seeds))));
  return { bootstrapUrls: tried, joined: joined ? 1 : 0 };
}

async function ensureRoutingContacts(context) {
  const bootstrapKey = configuredBootstrapUrls(context.env)
    .filter((url) => url !== context.selfUrl)
    .sort()
    .join("\n");
  const recentJoin = recentBootstrapJoins.get(context.env);
  if (recentJoin?.bootstrapKey === bootstrapKey &&
      Date.now() - recentJoin.completedAt < BOOTSTRAP_REFRESH_INTERVAL_MS) {
    return;
  }
  // Joined already (relays it knows, alive): nothing to do. Only a relay that knows nobody joins.
  if (recentJoin?.bootstrapKey === bootstrapKey && await hasLiveContacts(context).catch(() => false)) {
    recentBootstrapJoins.set(context.env, { bootstrapKey, completedAt: Date.now() });
    return;
  }

  if (!joinPromises.has(context.env)) {
    const join = joinBootstrap(context)
      .then(({ bootstrapUrls, joined }) => {
        // Do not cache a failed bootstrap attempt. An isolated relay retries on
        // the very next operation instead of inheriting a recovery backoff.
        if (bootstrapUrls.length === 0 || joined > 0) {
          recentBootstrapJoins.set(context.env, {
            bootstrapKey,
            completedAt: Date.now(),
          });
        }
      })
      .finally(() => joinPromises.delete(context.env));
    joinPromises.set(context.env, join);
  }
  const pending = joinPromises.get(context.env);
  try {
    await withTimeout(pending, SHARED_WAIT_TIMEOUT_MS, 'Kademlia bootstrap');
  } catch (error) {
    // Forget the stuck join so the next operation starts a fresh one; this
    // caller carries on with whatever contacts are already in the table.
    if (joinPromises.get(context.env) === pending) joinPromises.delete(context.env);
  }
}

async function replicateProviderRecord(context, record, wantRecords = false) {
  await storeProviderRecord(context, record);
  const lookup = await iterativeLookup(context, record.key, wantRecords);
  // §13.2: kept by reachable local relays when there are any; by any relay only when there are none (§13.6).
  const candidates = [...lookup.nodes, context.nodeRecord];
  const locals = candidates.filter(isReachableLocal);
  const closest = selectClosestNodes(locals.length ? locals : candidates, record.key, DEFAULT_REPLICATION_FACTOR);
  await Promise.all(closest
    .filter((node) => node.node_id !== context.identity.nodeId)
    .map((node) => postRpc(node.url, '/api/v1/kad/store', {
      requester: context.nodeRecord,
      record,
    }, context)));
  return lookup;
}

/**
 * Every relay in the routing table, as a client-facing bootstrap list. A
 * client that reaches any one relay can learn every relay that one has
 * verified, so no relay is a private detour and the hub is not the only
 * place a peer can start from.
 */
export async function listKnownRelays(env, selfUrl, options = {}) {
  const context = await overlayContext(env, selfUrl, options);
  if (!context) return [];
  const known = await listActiveNodeRecords(context);
  const relays = [];
  for (const node of [context.nodeRecord, ...known]) {
    if (typeof node?.url !== 'string' || !node.url) continue;
    relays.push({
      url: node.url,
      name: node.name ?? null,
      node_id: node.node_id,
      connections: Number(node.connections || 0),
      capacity: Number(node.capacity || 0),
      relay_kind: node.relay_kind ?? 'cloud',
      reach: Array.isArray(node.reach) ? node.reach : [],
    });
  }
  return relays;
}

/** What each relay this one has verified says it is, by URL: 'local' or 'cloud' (§13.15). */
export async function knownRelayKinds(env, selfUrl) {
  const context = await overlayContext(env, selfUrl);
  if (!context) return new Map();
  return new Map((await listActiveNodeRecords(context)).map((node) => [node.url, node.relay_kind ?? 'cloud']));
}

async function hasLiveContacts(context) {
  const result = await context.db.prepare(
    'SELECT node_id FROM psp_kad_nodes WHERE expires_at_ms > ?1 LIMIT ?2',
  ).bind(Date.now(), 1).all();
  return (result.results || []).length > 0;
}

/**
 * Join the overlay when this relay knows nobody. A relay that already holds a live contact
 * has nothing to refresh on a clock: it learns contacts from the traffic that passes through
 * it, and an operation that needs more joins on demand (ensureRoutingContacts). Without this
 * every isolate the platform starts repeated the join and a walk toward its own id every
 * two minutes, and each repeat was a fan-out of RPCs that the receivers wrote down.
 */
/** How many relays one heartbeat announces itself to. */
const MAX_HEARTBEAT_ANNOUNCE = 16;

/**
 * Stay federated. Other relays drop a node record that isn't refreshed before it
 * expires (MAX_NODE_RECORD_TTL_MS), so every heartbeat announces this relay: it
 * pings each relay it knows and its bootstrap relays, and every ping carries
 * this relay's signed record. A relay that knows nobody joins first. The
 * answers say who confirmed it: `confirmed_by` lists the relays that answered.
 */
export async function heartbeatKademlia(env, selfUrl, options = {}) {
  const context = await overlayContext(env, selfUrl, options);
  if (!context) return { enabled: false };
  // §13.5: a relay that only introduces sends nothing on a timer while it knows a reachable local relay;
  // it heartbeats as revision 4 did only while it knows none (§13.6).
  if (introducesOnly(env) && (await listActiveNodeRecords(context)).some(isReachableLocal)) {
    return { enabled: true, node_id: context.identity.nodeId, skipped: 'introduces only (§13.5)' };
  }
  await cleanupExpiredOverlay(context);
  let joined = false;
  if (!await hasLiveContacts(context)) {
    await ensureRoutingContacts(context);
    await iterativeLookup(context, context.identity.nodeId, false);
    joined = true;
  }

  const targets = new Set();
  for (const node of await listActiveNodeRecords(context)) {
    if (typeof node.url === 'string' && node.url !== context.selfUrl) targets.add(node.url);
  }
  for (const url of configuredBootstrapUrls(context.env)) {
    if (url !== context.selfUrl) targets.add(url);
  }
  const asked = [...targets].slice(0, MAX_HEARTBEAT_ANNOUNCE);
  const answers = await Promise.all(asked.map(async (url) => {
    const response = await postRpc(url, '/api/v1/kad/ping', { requester: context.nodeRecord }, context);
    if (!response?.ok) return null;
    if (response.node) await acceptNodeRecord(context, response.node).catch(() => false);
    return url;
  }));
  return {
    enabled: true,
    node_id: context.identity.nodeId,
    joined,
    asked,
    confirmed_by: answers.filter(Boolean),
  };
}

/**
 * Announce that this relay serves a room. Called on every peer's announce and heartbeat, it
 * publishes at most once a minute per relay and room, whichever peer asks. Which relay holds
 * one particular peer is not published: a sender asks the relays that serve the room, and
 * only the one that holds the peer delivers (see handleRelayForward). `_peerId` stays in the
 * signature for the callers that pass it.
 */
export async function publishPeerProviderRecords(env, selfUrl, network, room, _peerId, options = {}) {
  const context = await overlayContext(env, selfUrl, options);
  if (!context) return false;
  // Keyed by address too: a relay whose address changes (a NAT'd relay moving to
  // another tunnel home) republishes at once instead of leaving the old one up.
  const throttleKey = `${context.identity.nodeId}:${context.selfUrl}:${network}:${room}`;
  const now = Date.now();
  if (!markProviderPublish(throttleKey, now)) return true;
  const routingKey = await scopeRoutingKey(network, room);
  // Published already (this relay's own copy, at this address, with more than half its life
  // left): nothing changed, so nothing is sent. A forward that needs the room's relays still
  // looks them up.
  const own = await context.db.prepare(
    'SELECT record_json, expires_at_ms FROM psp_kad_records WHERE routing_key = ?1 AND owner_node_id = ?2 AND kind = ?3',
  ).bind(routingKey, context.identity.nodeId, SCOPE_PROVIDER_RECORD_KIND).all()
    .then((r) => (r.results || [])[0] ?? null, () => null);
  let ownRecord = null;
  try { ownRecord = own ? JSON.parse(own.record_json) : null; } catch { /* republished */ }
  if (ownRecord?.url === context.selfUrl && Number(own.expires_at_ms) - now > PROVIDER_RECORD_TTL_MS / 2) {
    if (!options.returnScopeProviders) return true;
    const others = await lookupProviders(env, selfUrl, routingKey, SCOPE_PROVIDER_RECORD_KIND, options);
    return rankProviderRecords([ownRecord, ...others.filter((r) => r.node_id !== ownRecord.node_id)], MAX_PROVIDER_RELAYS);
  }
  await ensureRoutingContacts(context);

  const scopeRecord = await createSignedProviderRecord(context.identity, {
    url: context.selfUrl,
    connections: options.connections || 0,
    capacity: Number(env.RELAY_CAPACITY || 10_000),
    ttlMs: PROVIDER_RECORD_TTL_MS,
    now,
    kind: SCOPE_PROVIDER_RECORD_KIND,
    key: routingKey,
  });
  const scopeLookup = await replicateProviderRecord(context, scopeRecord, Boolean(options.returnScopeProviders));
  if (options.returnScopeProviders) {
    const records = [scopeRecord, ...scopeLookup.records]
      .filter((record) => record.kind === SCOPE_PROVIDER_RECORD_KIND && record.key === scopeRecord.key);
    return rankProviderRecords(records, MAX_PROVIDER_RELAYS);
  }
  return true;
}

async function lookupProviders(env, selfUrl, routingKey, kind, options = {}) {
  const context = await overlayContext(env, selfUrl, options);
  if (!context) return [];
  await ensureRoutingContacts(context);
  const lookup = await iterativeLookup(context, routingKey, true);
  const nodes = await listActiveNodeRecords(context);
  const nodesById = new Map(nodes.map((node) => [node.node_id, node]));
  // With no local relay (§13.6) cloud relays keep their own records, and publish them again only near their end.
  const ignoreOldCloud = localFederation(context, nodes);
  const records = [];
  for (const record of lookup.records) {
    if (record.kind !== kind || record.key !== routingKey) continue;
    if (ignoreOldCloud && !providerIsCurrent(record, nodesById)) continue;
    if (await verifySignedRelayRecord(record, { allowedKinds: new Set([kind]) })) records.push(record);
  }
  return rankProviderRecords(records, MAX_PROVIDER_RELAYS);
}

// Discovery always asks the overlay. A relay that looked a room up before any other relay served
// it would otherwise keep "only me" for minutes and never find the peers that joined elsewhere.
// Asking means asking recently, not once per peer: discovers for one room within
// SCOPE_LOOKUP_SHARE_MS share one lookup (a room filling up was one overlay walk per joining
// peer, two find RPCs at every relay each time), and a relay that starts serving the room is
// still found within that window.
const SCOPE_LOOKUP_SHARE_MS = 5_000;
const MAX_SHARED_SCOPE_LOOKUPS = 2_000;
const sharedScopeLookups = new Map();

export async function lookupScopeProviders(env, selfUrl, network, room, options = {}) {
  const cacheKey = JSON.stringify([selfUrl, network, room]);
  const now = Date.now();
  const shared = sharedScopeLookups.get(cacheKey);
  if (shared && now - shared.startedAt < SCOPE_LOOKUP_SHARE_MS) {
    try {
      return await withTimeout(shared.promise, SHARED_WAIT_TIMEOUT_MS * 2, 'Scope provider lookup');
    } catch {
      // A failed or stuck shared lookup: fall through to one of our own.
    }
  }
  const promise = (async () => lookupProviders(env, selfUrl, await scopeRoutingKey(network, room), SCOPE_PROVIDER_RECORD_KIND, options))();
  sharedScopeLookups.set(cacheKey, { promise, startedAt: now });
  if (sharedScopeLookups.size > MAX_SHARED_SCOPE_LOOKUPS) {
    const oldest = sharedScopeLookups.keys().next().value;
    if (oldest !== undefined) sharedScopeLookups.delete(oldest);
  }
  promise.catch(() => { if (sharedScopeLookups.get(cacheKey)?.promise === promise) sharedScopeLookups.delete(cacheKey); });
  return promise;
}

/**
 * Forget a room's cached providers so the next lookup asks the overlay, unless they were
 * fetched within PEER_PROVIDER_REFRESH_MIN_AGE_MS. Returns whether they were forgotten: a
 * forward the cached relays could not deliver calls this, and a peer that is simply gone
 * cannot make every message for it a fresh lookup.
 */
export function refreshRoomProviders(selfUrl, network, room, now = Date.now()) {
  const cacheKey = JSON.stringify([selfUrl, network, room]);
  const cached = recentPeerProviderLookups.get(cacheKey);
  if (!cached?.records) return false;
  if (now - cached.fetchedAt < PEER_PROVIDER_REFRESH_MIN_AGE_MS) return false;
  recentPeerProviderLookups.delete(cacheKey);
  return true;
}

/**
 * The relays that serve a room, which is where a message for any peer in it may be waiting.
 * No relay publishes where one peer lives, so a sender asks these, and the one that does not
 * hold the peer says so (handleRelayForward). Concurrent callers share one lookup: an offer
 * and its burst of ICE packets all target the same room.
 */
export async function lookupRoomProviders(env, selfUrl, network, room, options = {}) {
  const routingKey = await scopeRoutingKey(network, room);
  const cacheKey = JSON.stringify([selfUrl, network, room]);
  const now = Date.now();
  const cached = recentPeerProviderLookups.get(cacheKey);
  if (cached?.promise) {
    if (now - cached.startedAt < SHARED_WAIT_TIMEOUT_MS) {
      try {
        return await withTimeout(cached.promise, SHARED_WAIT_TIMEOUT_MS, 'Peer provider lookup');
      } catch {
        // Fall through to a fresh lookup of our own.
      }
    }
    if (recentPeerProviderLookups.get(cacheKey) === cached) recentPeerProviderLookups.delete(cacheKey);
  } else if (cached?.records && cached.expiresAt > now) {
    return cached.records;
  } else if (cached) {
    recentPeerProviderLookups.delete(cacheKey);
  }

  // One WebRTC offer commonly produces an offer plus a burst of ICE packets.
  // They all target the same peer and must share one Kademlia lookup instead of
  // launching an expensive overlay walk per packet. Empty results are not
  // cached so a just-published provider can be found by the next packet.
  const promise = lookupProviders(env, selfUrl, routingKey, SCOPE_PROVIDER_RECORD_KIND, options)
    .then((records) => {
      if (records.length > 0) {
        rememberPeerProviderLookup(cacheKey, {
          records,
          fetchedAt: Date.now(),
          // Never trusted past the first of its records to lapse.
          expiresAt: Math.min(
            Date.now() + PEER_PROVIDER_LOOKUP_CACHE_MS,
            ...records.map((record) => Number(record.expires_at_ms) || Infinity),
          ),
        });
      } else {
        recentPeerProviderLookups.delete(cacheKey);
      }
      return records;
    })
    .catch((error) => {
      recentPeerProviderLookups.delete(cacheKey);
      throw error;
    });
  rememberPeerProviderLookup(cacheKey, { promise, expiresAt: now, startedAt: now });
  return withTimeout(promise, SHARED_WAIT_TIMEOUT_MS * 2, 'Peer provider lookup');
}

export async function handleKademliaRequest(request, env, options = {}) {
  if (request.method !== 'POST') return jsonResponse({ ok: false, error: 'Method not allowed' }, 405);
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (contentLength > MAX_RPC_BODY_BYTES) return jsonResponse({ ok: false, error: 'Request too large' }, 413);

  const context = await overlayContext(env, options.selfUrl, options);
  if (!context) return jsonResponse({ ok: false, error: 'Kademlia relay identity is not configured' }, 503);

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'Invalid JSON' }, 400);
  }
  // §13.7: a relay marked bad is told why, and nothing it asks is done.
  const marked = relayMarkedBad(body?.requester?.node_id);
  if (marked) return jsonResponse({ ok: false, error: 'marked_bad', reason: marked.reason }, 403);
  if (!await acceptNodeRecord(context, body?.requester)) {
    return jsonResponse({ ok: false, error: 'Invalid signed requester record' }, 401);
  }

  const path = new URL(request.url).pathname;
  if (path === '/api/v1/kad/ping') {
    return jsonResponse({ ok: true, node: context.nodeRecord });
  }

  if (path === '/api/v1/kad/find') {
    if (!isNodeId(body.target)) return jsonResponse({ ok: false, error: 'Invalid target' }, 400);
    const localNodes = await listActiveNodeRecords(context);
    const nodes = selectClosestNodes([...localNodes, context.nodeRecord], body.target, DEFAULT_K_BUCKET_SIZE)
      .map(signedNodeRecord);
    const records = body.want_records ? await findLocalProviderRecords(context, body.target) : [];
    return jsonResponse({ ok: true, node: context.nodeRecord, nodes, records });
  }

  if (path === '/api/v1/kad/store') {
    if (body.record?.node_id !== body.requester.node_id) {
      return jsonResponse({ ok: false, error: 'A relay may only publish its own provider record' }, 403);
    }
    if (!await storeProviderRecord(context, body.record)) {
      return jsonResponse({ ok: false, error: 'Invalid signed provider record' }, 400);
    }
    return jsonResponse({ ok: true, stored: true });
  }

  return jsonResponse({ ok: false, error: 'Unknown Kademlia endpoint' }, 404);
}
