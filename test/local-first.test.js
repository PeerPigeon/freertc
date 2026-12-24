// spec §13: local relays federate; cloud relays only introduce. Each test names the section it holds.
import assert from 'node:assert/strict';
import test from 'node:test';

import { MemoryD1 } from './harness/memory-d1.js';
import { generateRandomPair } from 'unsea';
import { scopeRoutingKey, selectClosestNodes } from '../src/kademlia.js';
import {
  SCOPE_PROVIDER_RECORD_KIND,
  createRelayIdentity,
  createSignedNodeRecord,
  createSignedProviderRecord,
  signRelayMove,
  verifyRelayMove,
} from '../src/relay-identity.js';
import {
  chooseRoomRelay,
  handleKademliaRequest,
  lookupScopeProviders,
  markRelayBad,
  markedBadNotices,
  relayMarkedBad,
  heartbeatKademlia,
  introducesOnly,
  isReachableLocal,
} from '../src/relay-overlay.js';

const rpc = (path, body) => new Request(`https://cloud.example${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const relay = async (url, relayKind) => {
  const pair = await generateRandomPair();
  const identity = await createRelayIdentity(pair.pub, pair.priv);
  return { pair, identity, record: await createSignedNodeRecord(identity, { url, relayKind }) };
};
const cloudEnv = (pair, extra = {}) => ({ DB: new MemoryD1(), RELAY_SIGNING_PUBLIC_KEY: pair.pub, RELAY_SIGNING_PRIVATE_KEY: pair.priv, ...extra });

test('§13.2 a cloud relay only introduces unless told otherwise; a local relay federates', () => {
  assert.equal(introducesOnly({}), true, 'a relay is cloud unless it says local');
  assert.equal(introducesOnly({ RELAY_KIND: 'cloud' }), true);
  assert.equal(introducesOnly({ RELAY_KIND: 'cloud', FREERTC_LOCAL_FIRST: 'off' }), false);
  assert.equal(introducesOnly({ RELAY_KIND: 'local' }), false);
});

test('§13.1 only a local relay at its own address is reachable; a tunnelled one or a cloud one is not', async () => {
  assert.equal(isReachableLocal({ relay_kind: 'local', url: 'wss://mini.example:8443/ws' }), true);
  assert.equal(isReachableLocal({ relay_kind: 'local', url: 'wss://peer.ooo/t/' + 'a'.repeat(64) + '/ws' }), false, 'no tunnel');
  assert.equal(isReachableLocal({ relay_kind: 'cloud', url: 'wss://peer.ooo/ws' }), false);
  assert.equal(isReachableLocal({ url: 'wss://x.example/ws' }), false);
});

test('§13.2 a cloud relay checks a record it is asked to keep, and keeps none', async () => {
  const cloud = await relay('wss://cloud.example/ws', 'cloud');
  const local = await relay('wss://local.example:8443/ws', 'local');
  const env = cloudEnv(cloud.pair);
  const options = { selfUrl: 'wss://cloud.example/ws' };
  const key = await scopeRoutingKey('net', 'room');
  const record = await createSignedProviderRecord(local.identity, { kind: SCOPE_PROVIDER_RECORD_KIND, key, url: 'wss://local.example:8443/ws' });
  const stored = await handleKademliaRequest(rpc('/api/v1/kad/store', { requester: local.record, record }), env, options);
  assert.equal(stored.status, 200);
  assert.equal(env.DB.records.size, 0, 'no provider record kept on the cloud relay');
  // The same record, sent by the relay it is from, is kept by another local relay (the overlay's records
  // live there).
  const other = await relay('wss://local-2.example:8443/ws', 'local');
  const localEnv = cloudEnv(other.pair, { RELAY_KIND: 'local' });
  await handleKademliaRequest(rpc('/api/v1/kad/store', { requester: local.record, record }), localEnv, { selfUrl: 'wss://local-2.example:8443/ws' });
  assert.equal(localEnv.DB.records.size, 1, 'kept on the local relay');
});

test('§13.3 §13.4 a room belongs on the local relay serving it closest to its key, else the closest local relay', async () => {
  const key = await scopeRoutingKey('net', 'room');
  const locals = await Promise.all([1, 2, 3].map((i) => relay(`wss://local-${i}.example:8443/ws`, 'local')));
  const cloud = await relay('wss://peer.example/ws', 'cloud');
  const nodes = [cloud.record, ...locals.map((l) => l.record)];
  // None serving it: the closest reachable local relay, never the cloud one.
  const closest = selectClosestNodes(locals.map((l) => l.record), key, 1)[0].url;
  assert.equal(chooseRoomRelay([], nodes, key), closest);
  // One serving it: that one, even when another local relay is closer to the key.
  const far = locals.map((l) => l.record).find((r) => r.url !== closest);
  const serving = [{ node_id: far.node_id, url: far.url }];
  assert.equal(chooseRoomRelay(serving, nodes, key), far.url);
  // A cloud relay "serving" it doesn't count; no reachable local relay at all: null (§13.6).
  assert.equal(chooseRoomRelay([{ node_id: cloud.record.node_id }], [cloud.record], key), null);
  const tunnelled = await relay('wss://peer.example/t/' + 'b'.repeat(64) + '/ws', 'local');
  assert.equal(chooseRoomRelay([], [cloud.record, tunnelled.record], key), null, 'a tunnelled local relay is not reachable');
});

test('§13.3 a relay_move is signed for one peer, room and address', async () => {
  const cloud = await relay('wss://peer.example/ws', 'cloud');
  const move = { network: 'net', room: 'room', peerId: 'p'.repeat(64), to: 'wss://local.example:8443/ws' };
  const proof = await signRelayMove(cloud.identity, move);
  assert.equal(await verifyRelayMove(proof, move), true);
  assert.equal(await verifyRelayMove(proof, { ...move, to: 'wss://evil.example/ws' }), false);
  assert.equal(await verifyRelayMove(proof, { ...move, peerId: 'q'.repeat(64) }), false);
  assert.equal(await verifyRelayMove({ ...proof, sig: 'x' }, move), false);
});

test('§13.5 §13.6 a cloud relay heartbeats only while it knows no reachable local relay', async () => {
  const cloud = await relay('wss://cloud.example/ws', 'cloud');
  const env = cloudEnv(cloud.pair, { KADEMLIA_BOOTSTRAP_URLS: '' });
  const options = { selfUrl: 'wss://cloud.example/ws' };
  // Knows nobody: as revision 4 (it tries to join; nothing is skipped).
  const before = await heartbeatKademlia(env, 'wss://cloud.example/ws', options);
  assert.equal(before.skipped, undefined);
  // A reachable local relay pings it, so it knows one: nothing on a timer.
  const local = await relay('wss://local.example:8443/ws', 'local');
  const ping = await handleKademliaRequest(rpc('/api/v1/kad/ping', { requester: local.record }), env, options);
  assert.equal(ping.status, 200);
  const after = await heartbeatKademlia(env, 'wss://cloud.example/ws', options);
  assert.match(String(after.skipped), /introduces only/);
});

test('§13.7 a relay that passes on an altered record is marked bad, told why, and left out', async () => {
  const self = await relay('wss://self.example:8443/ws', 'local');
  const liar = await relay('wss://liar.example:8443/ws', 'local');
  const honest = await relay('wss://honest.example:8443/ws', 'local');
  const env = cloudEnv(self.pair, { RELAY_KIND: 'local', KADEMLIA_BOOTSTRAP_URLS: 'wss://liar.example:8443/ws' });
  const key = await scopeRoutingKey('net', 'altered');
  const good = await createSignedProviderRecord(honest.identity, { kind: SCOPE_PROVIDER_RECORD_KIND, key, url: 'wss://honest.example:8443/ws' });
  const altered = { ...good, url: 'wss://evil.example/ws' }; // signature no longer holds
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://liar.example:8443/api/v1/kad/')) {
      return new Response(JSON.stringify({ ok: true, node: liar.record, nodes: [], records: [altered] }), { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };
  try {
    const found = await lookupScopeProviders(env, 'wss://self.example:8443/ws', 'net', 'altered');
    assert.equal(found.some((r) => r.url === 'wss://evil.example/ws'), false, 'the altered record is not used');
    assert.match(String(relayMarkedBad(liar.record.node_id)?.reason), /signature/);
  } finally {
    globalThis.fetch = original;
  }
  // Its next call is refused, with the reason.
  const answer = await handleKademliaRequest(rpc('/api/v1/kad/ping', { requester: liar.record }), env, { selfUrl: 'wss://self.example:8443/ws' });
  assert.equal(answer.status, 403);
  const body = await answer.json();
  assert.equal(body.error, 'marked_bad');
  assert.match(body.reason, /signature/);
  // It is never chosen as a room's relay.
  assert.equal(chooseRoomRelay([], [liar.record], key), null);
});

test('§13.8 a relay told it is marked bad keeps that for its operator', async () => {
  const self = await relay('wss://told.example:8443/ws', 'local');
  const judge = await relay('wss://judge.example:8443/ws', 'local');
  const env = cloudEnv(self.pair, { RELAY_KIND: 'local', KADEMLIA_BOOTSTRAP_URLS: 'wss://judge.example:8443/ws' });
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: 'marked_bad', reason: 'dropped forwards' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
  try {
    await heartbeatKademlia(env, 'wss://told.example:8443/ws', { selfUrl: 'wss://told.example:8443/ws' });
  } finally {
    globalThis.fetch = original;
  }
  const notice = markedBadNotices().find((n) => n.by === 'wss://judge.example:8443/ws');
  assert.equal(notice?.reason, 'dropped forwards');
  assert.ok(judge);
});
