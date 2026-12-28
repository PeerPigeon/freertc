// spec §13.15: lookups stay among local relays, and a cloud relay is asked for a room's peers rarely.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateRandomPair } from 'unsea';

import { MemoryD1 } from './harness/memory-d1.js';
import { createSignalingClient } from '../src/client.js';
import { createPeerIdentity } from '../src/peer-identity.js';
import { sharedFederatedPeerQuery } from '../src/index.js';
import { scopeRoutingKey } from '../src/kademlia.js';
import { SCOPE_PROVIDER_RECORD_KIND, createRelayIdentity, createSignedNodeRecord, createSignedProviderRecord } from '../src/relay-identity.js';
import { CLOUD_PROVIDER_CURRENT_MS, handleKademliaRequest, lookupScopeProviders } from '../src/relay-overlay.js';

const relay = async (url, relayKind) => {
  const pair = await generateRandomPair();
  const identity = await createRelayIdentity(pair.pub, pair.priv);
  return { url, pair, identity, record: await createSignedNodeRecord(identity, { url, relayKind }) };
};
const json = (body) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
async function withFetch(answer, run) {
  const original = globalThis.fetch;
  const asked = [];
  const bodies = [];
  globalThis.fetch = async (input, init) => { const url = String(input instanceof Request ? input.url : input); asked.push(url); bodies.push([url, input?.body ?? init?.body]); return answer(url); };
  try { return await run(asked, bodies); } finally { globalThis.fetch = original; }
}
async function relayThatKnows(self, contacts) {
  const env = { DB: new MemoryD1(), RELAY_KIND: 'local', RELAY_SIGNING_PUBLIC_KEY: self.pair.pub, RELAY_SIGNING_PRIVATE_KEY: self.pair.priv, KADEMLIA_BOOTSTRAP_URLS: '' };
  for (const c of contacts) {
    const r = await handleKademliaRequest(new Request('https://x.example/api/v1/kad/ping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requester: c.record }) }), env, { selfUrl: self.url });
    assert.equal(r.status, 200);
  }
  return env;
}

test('§13.15 a local relay\'s lookup asks the local relays it knows and no cloud relay', async () => {
  const self = await relay('wss://self-1.example:8443/ws', 'local');
  const other = await relay('wss://other-1.example:8443/ws', 'local');
  const clouds = await Promise.all([1, 2, 3].map((i) => relay(`wss://cloud-${i}.example/ws`, 'cloud')));
  const env = await relayThatKnows(self, [other, ...clouds]);
  const key = await scopeRoutingKey('net', 'room-1');
  const served = await createSignedProviderRecord(other.identity, { kind: SCOPE_PROVIDER_RECORD_KIND, key, url: other.url });
  await withFetch((url) => json({ ok: true, node: other.record, nodes: clouds.map((c) => c.record), records: url.includes('other-1') ? [served] : [] }), async (asked, bodies) => {
    const found = await lookupScopeProviders(env, self.url, 'net', 'room-1');
    // The one join a relay makes when it starts targets its own id; the room's lookup targets the room's key.
    const forRoom = bodies.filter(([, body]) => JSON.parse(body ?? '{}').target === key).map(([url]) => url);
    assert.deepEqual(forRoom.filter((u) => u.includes('cloud-')), [], 'no cloud relay asked');
    assert.ok(forRoom.some((u) => u.includes('other-1')), 'the other local relay was asked');
    assert.deepEqual(found.map((r) => r.url), [other.url], 'and the room found there');
  });
});

test('§13.15 §13.6 a relay with no reachable local relay anywhere still asks the cloud relays', async () => {
  const self = await relay(`wss://home.example/t/${'a'.repeat(64)}/ws`, 'local');
  const cloud = await relay('wss://cloud-4.example/ws', 'cloud');
  const env = await relayThatKnows(self, [cloud]);
  await withFetch(() => json({ ok: true, node: cloud.record, nodes: [], records: [] }), async (asked) => {
    await lookupScopeProviders(env, self.url, 'net', 'room-2');
    assert.ok(asked.some((u) => u.includes('cloud-4')));
  });
  // And an old record of a cloud relay still counts there.
  const key = await scopeRoutingKey('net', 'room-2b');
  const old = await createSignedProviderRecord(cloud.identity, { kind: SCOPE_PROVIDER_RECORD_KIND, key, url: cloud.url, now: Date.now() - 2 * CLOUD_PROVIDER_CURRENT_MS, ttlMs: 6 * 24 * 60 * 60_000 });
  await withFetch(() => json({ ok: true, node: cloud.record, nodes: [], records: [old] }), async () => {
    assert.deepEqual((await lookupScopeProviders(env, self.url, 'net', 'room-2b')).map((r) => r.url), [cloud.url]);
  });
});

test('§13.15 a cloud relay\'s room record is used while recent and ignored once old; a local relay\'s is not', async () => {
  const self = await relay('wss://self-3.example:8443/ws', 'local');
  const other = await relay('wss://other-3.example:8443/ws', 'local');
  const [fresh, old] = await Promise.all(['fresh', 'old'].map((n) => relay(`wss://${n}.example/ws`, 'cloud')));
  const env = await relayThatKnows(self, [other, fresh, old]);
  const key = await scopeRoutingKey('net', 'room-3');
  const past = Date.now() - CLOUD_PROVIDER_CURRENT_MS - 60_000;
  const week = 6 * 24 * 60 * 60_000;
  const rec = (r, now) => createSignedProviderRecord(r.identity, { kind: SCOPE_PROVIDER_RECORD_KIND, key, url: r.url, now, ttlMs: week });
  const records = [await rec(fresh, Date.now()), await rec(old, past), await rec(other, past)];
  await withFetch(() => json({ ok: true, node: other.record, nodes: [], records }), async () => {
    const urls = (await lookupScopeProviders(env, self.url, 'net', 'room-3')).map((r) => r.url).sort();
    assert.deepEqual(urls, [fresh.url, other.url].sort());
  });
});

test('§13.15 a cloud relay\'s peer list is reused for 60 s; a local relay\'s is not', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const urls = ['wss://busy.example/ws', 'wss://empty.example/ws', 'wss://near.example:8443/ws'];
  const kinds = new Map([[urls[0], 'cloud'], [urls[1], 'cloud'], [urls[2], 'local']]);
  await withFetch((url) => json({ peers: url.includes('empty') ? [] : [{ peer_id: url.includes('busy') ? 'b' : 'n' }] }), async (asked) => {
    const count = (n) => asked.filter((u) => u.includes(n)).length;
    const ask = () => sharedFederatedPeerQuery('wss://self-4.example/ws', 'net', 'room-4', urls, new Map(), kinds);
    assert.equal((await ask()).length, 2);
    t.mock.timers.tick(10_000);
    assert.equal((await ask()).length, 2, 'the kept answer still lists its peers');
    assert.deepEqual([count('busy'), count('empty'), count('near')], [1, 1, 2]);
    t.mock.timers.tick(60_000);
    await ask();
    assert.deepEqual([count('busy'), count('empty'), count('near')], [2, 2, 3]);
  });
});

// End to end on this machine, relays in mesh mode: two local relays and a stand-in for a cloud relay that
// counts what it is sent.
const wait = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
async function nodeRelay(kind, bootstrap, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'frt-lookups-'));
  const port = await new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
  const child = spawn(process.execPath, ['scripts/node-relay.mjs'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), FREERTC_DATA_DIR: dir, RELAY_KIND: kind, FREERTC_FEDERATION: 'mesh', FREERTC_PUBLIC: 'false', FREERTC_PUNCH: 'off', FREERTC_DIRECT: 'off', FREERTC_TUNNEL: 'off', FREERTC_LAN: 'off', FREERTC_LINKS: 'off', FREERTC_DIRECTORY_HOMES: 'off', KADEMLIA_BOOTSTRAP_URLS: bootstrap, ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = ''; child.stdout.on('data', (d) => { output += d; }); child.stderr.on('data', (d) => { output += d; });
  const base = `http://127.0.0.1:${port}`;
  assert.ok(await wait(() => fetch(`${base}/health`).then((r) => r.ok).catch(() => false), 15_000), output);
  return { url: `ws://127.0.0.1:${port}/ws`, base, output: () => output, async stop() { const gone = new Promise((r) => child.once('exit', r)); child.kill('SIGTERM'); await gone; await rm(dir, { recursive: true, force: true, maxRetries: 5 }); } };
}
/** A cloud relay's front door: counts each request, then hands it to the relay behind it. */
async function counted(target) {
  const counts = {};
  const server = createServer(async (req, res) => {
    const path = req.url.split('?')[0]; counts[path] = (counts[path] ?? 0) + 1;
    const chunks = []; for await (const c of req) chunks.push(c);
    const r = await fetch(target() + req.url, { method: req.method, headers: { 'content-type': 'application/json' }, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }).catch(() => null);
    res.writeHead(r?.status ?? 502, { 'content-type': 'application/json' }); res.end(r ? Buffer.from(await r.arrayBuffer()) : '{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `ws://127.0.0.1:${server.address().port}/ws`, counts, stop: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

test('§13.15 peers on two local relays meet, and their relays look nothing up on the cloud relay', { timeout: 120_000 }, async () => {
  const first = await nodeRelay('local', '');
  let cloud = null;
  const door = await counted(() => cloud.base);
  // The cloud relay gives its door as its address, so everything other relays send it is counted.
  cloud = await nodeRelay('cloud', first.url, { RELAY_URL: door.url });
  const second = await nodeRelay('local', `${first.url},${door.url}`);
  const clients = [];
  try {
    // Starting up, a relay joins through one bootstrap relay, whichever answers: once, not per lookup.
    assert.ok(await wait(() => (door.counts['/api/v1/kad/ping'] ?? 0) >= 1, 30_000), 'started');
    const joins = door.counts['/api/v1/kad/find'] ?? 0;
    const join = async (signalUrl) => {
      const seen = new Set();
      const client = createSignalingClient({ identity: await createPeerIdentity(), networkId: 'lookups', roomId: 'room', signalUrl, onBootstrap: () => {} });
      clients.push(client); return seen;
    };
    await join(first.url);
    await join(second.url);
    const listed = async (r) => (await (await fetch(`${r.base}/api/v1/peers?network=lookups&room=room`)).json()).peers?.length ?? 0;
    assert.ok(await wait(async () => (await listed(first)) + (await listed(second)) >= 2, 30_000), 'both registered');
    await new Promise((r) => setTimeout(r, 12_000));
    assert.equal((door.counts['/api/v1/kad/find'] ?? 0) - joins, 0, JSON.stringify(door.counts));
    assert.ok((door.counts['/api/v1/peers'] ?? 0) <= 1, JSON.stringify(door.counts));
    assert.ok((door.counts['/api/v1/kad/ping'] ?? 0) >= 1, 'the cloud relay still hears of the local relay, so it can send peers to it');
  } finally {
    for (const c of clients) c.disconnect?.();
    await second.stop(); await door.stop(); await cloud.stop(); await first.stop();
  }
});

for (const cloudFirst of [true, false]) {
  test(`§13.15 a peer that can't reach the local relay and stays on a cloud relay still meets one on a local relay (${cloudFirst ? 'it was there first' : 'it came second'})`, { timeout: 120_000 }, async () => {
    const local = await nodeRelay('local', '');
    let cloud = null;
    const door = await counted(() => cloud.base);
    cloud = await nodeRelay('cloud', local.url, { RELAY_URL: `${door.url}` });
    // The stuck peer's network blocks the local relay (its 127.0.0.1 address); the other uses it as localhost.
    const Real = globalThis.WebSocket;
    globalThis.WebSocket = class extends Real { constructor(url, ...rest) { super(String(url).startsWith(local.url) ? 'ws://127.0.0.1:9/ws' : url, ...rest); } };
    const clients = [];
    const met = [];
    const join = async (name, signalUrl) => {
      const logs = [];
      const identity = await createPeerIdentity();
      const client = createSignalingClient({ identity, networkId: 'stuck', roomId: `room-${cloudFirst}`, signalUrl, onLog: (m) => logs.push(String(m)), onBootstrap: (list) => { for (const p of Array.isArray(list) ? list : list?.peers ?? []) met.push([name, p?.peer_id ?? p?.peerId ?? p]); } });
      clients.push(client);
      return { id: identity.peerId, logs };
    };
    const stuck = async () => { const p = await join('stuck', cloud.url); assert.ok(await wait(() => p.logs.some((l) => l.includes('staying there')), 45_000), p.logs.slice(-6).join('\n')); return p; };
    const free = () => join('free', local.url.replace('127.0.0.1', 'localhost'));
    try {
      let a, b;
      if (cloudFirst) { a = await stuck(); await new Promise((r) => setTimeout(r, 2000)); b = await free(); }
      else { b = await free(); await new Promise((r) => setTimeout(r, 2000)); a = await stuck(); }
      const found = () => met.some(([n, id]) => (n === 'stuck' && id === b.id) || (n === 'free' && id === a.id));
      const t0 = Date.now();
      assert.ok(await wait(found, 20_000), `neither was introduced to the other: ${JSON.stringify(met)}\n${cloud.output().slice(-800)}`);
      if (process.env.SHOW) console.log('MET', cloudFirst, Date.now() - t0, 'ms', JSON.stringify(met.map(([n]) => n)), JSON.stringify(door.counts));
    } finally {
      globalThis.WebSocket = Real;
      for (const c of clients) c.disconnect?.();
      await cloud.stop(); await door.stop(); await local.stop();
    }
  });
}
