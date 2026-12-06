// No one can be another peer: a peer ID is a hash of the peer's key (src/peer-identity.js). On a relay, a
// socket speaks only for the IDs it has proven (a signature over the relay's nonce for that socket); between
// peers, every signaling message is signed by its sender; a neighbour names only peers that gave it their
// own presence token.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { RelayCoordinator } from '../src/index.js';
import {
  createEnvelopeChecker, createPeerIdentity, peerIdOf, signEnvelope, signPeerProof, signPresence,
  verifyPeerProof, verifyPresence,
} from '../src/peer-identity.js';
import { installWebSocketPair, serverSocketOf } from '../src/node/websocket-pair.js';
import { MemoryD1 } from './harness/memory-d1.js';

installWebSocketPair();

class Socket extends EventEmitter {
  constructor() { super(); this.got = []; this.closedWith = null; }
  send(data) { this.got.push(typeof data === 'string' && data.startsWith('{') ? JSON.parse(data) : data); }
  close(code, reason) { this.closedWith = code; this.emit('close', code, Buffer.from(reason || '')); }
}

let seq = 0;
const envelope = (from, type, extra = {}) => ({
  psp_version: '1.0', type, network: 'net', session_id: 'room', from,
  message_id: `m${++seq}`, timestamp: Date.now(), ttl_ms: 60_000, ...extra,
});
const announce = (from) => envelope(from, 'announce', { body: { instance_id: 'net', capabilities: {} } });
const tick = () => new Promise((r) => setTimeout(r, 30));

function relay(mode = 'required') {
  const env = { DB: new MemoryD1(), RELAY_URL: 'wss://id.example/ws', IDENTITY_MODE: mode };
  const sockets = new Set();
  let object;
  const state = {
    storage: { put: async () => {}, get: async () => undefined, list: async () => new Map(), getAlarm: async () => null, setAlarm: async () => {}, deleteAlarm: async () => {}, delete: async () => {} },
    blockConcurrencyWhile: (fn) => fn(),
    acceptWebSocket(socket) {
      sockets.add(socket);
      socket.addEventListener('message', (e) => object.webSocketMessage(socket, e.data));
      socket.addEventListener('close', (e) => { sockets.delete(socket); return object.webSocketClose(socket, e.code, e.reason); });
    },
    getWebSockets: () => [...sockets],
  };
  object = new RelayCoordinator(state, env);
  return {
    async open() {
      const response = await object.fetch(new Request('https://id.example/ws', { headers: { Upgrade: 'websocket' } }));
      const socket = new Socket();
      serverSocketOf(response).attach(socket);
      return socket;
    },
    async watch() {
      const response = await object.fetch(new Request('https://id.example/watch?network=net', { headers: { Upgrade: 'websocket' } }));
      const socket = new Socket();
      serverSocketOf(response).attach(socket);
      return socket;
    },
    hibernate() { object = new RelayCoordinator(state, env); },
  };
}

const say = (socket, message) => socket.emit('message', JSON.stringify(message));
const challengeOf = (socket) => socket.got.filter((m) => m?.body?.action === 'peer_challenge').at(-1);
async function prove(socket, identity) {
  const first = announce(identity.peerId);
  say(socket, first);
  await tick();
  say(socket, { ...first, body: { ...first.body, proof: await signPeerProof(identity, challengeOf(socket).body.nonce) } });
  await tick();
}

test('a peer ID is the hash of its key, and a proof holds only for its own key, ID and nonce', async () => {
  const me = await createPeerIdentity();
  const other = await createPeerIdentity();
  assert.equal(me.peerId, await peerIdOf(me.publicKey));
  assert.match(me.peerId, /^[0-9a-f]{64}$/);
  const proof = await signPeerProof(me, 'nonce-1');
  assert.equal(await verifyPeerProof(proof, 'nonce-1', me.peerId), true);
  assert.equal(await verifyPeerProof(proof, 'nonce-2', me.peerId), false, 'another socket\'s nonce');
  assert.equal(await verifyPeerProof(proof, 'nonce-1', other.peerId), false, 'another ID');
  assert.equal(await verifyPeerProof({ ...proof, key: other.publicKey }, 'nonce-1', me.peerId), false, 'a key the ID is not of');
  assert.equal(await verifyPeerProof({ key: other.publicKey, sig: (await signPeerProof(other, 'nonce-1')).sig }, 'nonce-1', me.peerId), false);
});

test('a relay registers a peer only once it proves its ID, and takes nothing from an unproven socket', async () => {
  const r = relay();
  const victim = await createPeerIdentity();
  const a = await r.open();
  say(a, announce(victim.peerId));
  await tick();
  assert.equal(a.got.some((m) => m.type === 'ack'), false, 'not registered unproven');
  assert.ok(challengeOf(a), 'asked for proof');
  // A proof made with another key is refused.
  const mallory = await createPeerIdentity();
  const forged = { ...(await signPeerProof(mallory, challengeOf(a).body.nonce)) };
  say(a, { ...announce(victim.peerId), body: { instance_id: 'net', capabilities: {}, proof: forged } });
  await tick();
  assert.equal(a.got.some((m) => m.type === 'ack'), false, 'a proof by another key does not register');
  await prove(a, victim);
  assert.ok(a.got.some((m) => m.type === 'ack'), 'registered once proven');
});

test('no socket can take over or speak as a proven peer, before or after the relay hibernates', async () => {
  const r = relay();
  const victim = await createPeerIdentity();
  const friend = await createPeerIdentity();
  const mallory = await createPeerIdentity();
  const v = await r.open();
  const f = await r.open();
  await prove(v, victim);
  await prove(f, friend);

  // Mallory has a socket of its own, proven as itself.
  const m = await r.open();
  await prove(m, mallory);
  // It says it is the victim: announces, offers to the friend, withdraws the victim.
  for (const message of [announce(victim.peerId), envelope(victim.peerId, 'offer', { to: friend.peerId, body: { sdp: 'evil' } }),
    envelope(victim.peerId, 'withdraw', { body: { reason: 'user_disconnect' } })]) say(m, message);
  await tick();
  assert.equal(f.got.some((x) => x.type === 'offer'), false, 'no offer reached the friend');
  assert.equal(v.closedWith, null, 'the victim\'s socket was not replaced');
  // A proof the victim gave on its own socket does not work on Mallory's (another nonce).
  const replay = { ...announce(victim.peerId), body: { instance_id: 'net', capabilities: {}, proof: await signPeerProof(victim, challengeOf(v).body.nonce) } };
  say(m, replay);
  await tick();
  assert.equal(v.closedWith, null, 'a replayed proof takes nothing');

  // The victim still reaches its friend.
  say(v, envelope(victim.peerId, 'offer', { to: friend.peerId, body: { sdp: 'real' } }));
  await tick();
  assert.equal(f.got.filter((x) => x.type === 'offer').map((x) => x.body.sdp).join(), 'real');

  // After hibernation the proofs are kept with the sockets, and still nobody else speaks as the victim.
  r.hibernate();
  say(m, envelope(victim.peerId, 'offer', { to: friend.peerId, body: { sdp: 'evil-2' } }));
  say(v, envelope(victim.peerId, 'offer', { to: friend.peerId, body: { sdp: 'real-2' } }));
  await tick();
  assert.deepEqual(f.got.filter((x) => x.type === 'offer').map((x) => x.body.sdp), ['real', 'real-2']);
});

test('a relay never passes on a peer\'s own peer_challenge', async () => {
  const r = relay();
  const alice = await createPeerIdentity();
  const bob = await createPeerIdentity();
  const a = await r.open();
  const b = await r.open();
  await prove(a, alice);
  await prove(b, bob);
  const before = b.got.length;
  say(a, envelope(alice.peerId, 'ext', { to: bob.peerId, body: { action: 'peer_challenge', nonce: 'from-alice' } }));
  await tick();
  assert.equal(b.got.slice(before).some((x) => x?.body?.nonce === 'from-alice'), false);
});

test('a neighbour names only peers that gave it their own presence token', async () => {
  const r = relay();
  const anchor = await createPeerIdentity();
  const resting = await createPeerIdentity();
  const imaginary = await createPeerIdentity();
  const a = await r.open();
  await prove(a, anchor);
  const watch = await r.watch();
  const joins = () => watch.got.filter((x) => x?.t === 'join').map((x) => x.id);

  const realToken = await signPresence(resting, 'net', 'room', 'storage');
  say(a, envelope(anchor.peerId, 'ext', { body: { action: 'members', ids: [resting.peerId, imaginary.peerId], presence: {
    [resting.peerId]: realToken,
    // A token the anchor made up for a peer that is not there, with its own key…
    [imaginary.peerId]: await signPresence(anchor, 'net', 'room'),
  } } }));
  await tick();
  assert.deepEqual(joins(), [resting.peerId], 'only the one that signed its own token');
  assert.equal(watch.got.find((x) => x?.t === 'join')?.role, 'storage', 'with the role it signed');

  // A token for another room, or an old one, is not taken either.
  const otherRoom = await createPeerIdentity();
  const stale = await createPeerIdentity();
  say(a, envelope(anchor.peerId, 'ext', { body: { action: 'members', ids: [resting.peerId, otherRoom.peerId, stale.peerId], presence: {
    [resting.peerId]: realToken,
    [otherRoom.peerId]: await signPresence(otherRoom, 'net', 'elsewhere'),
    [stale.peerId]: await signPresence(stale, 'net', 'room', null, Date.now() - 10 * 60_000),
  } } }));
  await tick();
  assert.deepEqual(joins(), [resting.peerId]);
});

test('presence tokens and signed messages, checked directly', async () => {
  const me = await createPeerIdentity();
  const token = await signPresence(me, 'net', ' room ', 'bot');
  assert.deepEqual(await verifyPresence(token, 'net', 'room', me.peerId), { role: 'bot' });
  assert.equal(await verifyPresence({ ...token, role: 'admin' }, 'net', 'room', me.peerId), null, 'a role it did not sign');

  const check = createEnvelopeChecker();
  const message = await signEnvelope(me, envelope(me.peerId, 'offer', { to: 'f'.repeat(64), body: { sdp: 'x', skipped: undefined } }));
  // As it arrives: through JSON.
  const wire = JSON.parse(JSON.stringify(message));
  assert.equal(await check(wire), 'new');
  assert.equal(await check(wire), 'repeat', 'the same message again counts once');
  assert.equal(await check({ ...wire, message_id: 'other' }), false, 'its id changed');
  assert.equal(await check({ ...wire, to: 'e'.repeat(64) }), false, 'sent on to someone else');
  assert.equal(await check({ ...wire, ttl_ms: 1 }), 'repeat', 'ttl_ms is the relay\'s to change, not signed');
  const old = await signEnvelope(me, { ...envelope(me.peerId, 'bye', { to: 'f'.repeat(64) }), timestamp: Date.now() - 6 * 60_000 });
  assert.equal(await check(old), false, 'too old to be taken');
});

test('transition: an older client that cannot prove still works, and still cannot speak for a proven peer', async () => {
  const r = relay('transition');
  const old = 'a'.repeat(64);
  const friend = await createPeerIdentity();
  const victim = await createPeerIdentity();
  const o = await r.open();
  say(o, announce(old));
  await tick();
  assert.ok(o.got.some((m) => m.type === 'ack'), 'an unproven older client registers');
  assert.equal(o.got.filter((m) => m?.body?.action === 'peer_challenge').length, 1, 'asked once');
  say(o, envelope(old, 'ping'));
  await tick();
  assert.equal(o.got.filter((m) => m?.body?.action === 'peer_challenge').length, 1, 'and not again with every message');

  const f = await r.open();
  const v = await r.open();
  await prove(f, friend);
  await prove(v, victim);
  // The older client speaks to the friend: delivered, as before.
  say(o, envelope(old, 'offer', { to: friend.peerId, body: { sdp: 'old' } }));
  // It tries to speak as the proven victim, or take over its ID.
  say(o, envelope(victim.peerId, 'offer', { to: friend.peerId, body: { sdp: 'evil' } }));
  say(o, announce(victim.peerId));
  await tick();
  assert.deepEqual(f.got.filter((m) => m.type === 'offer').map((m) => m.body.sdp), ['old']);
  assert.equal(v.closedWith, null, 'the proven peer keeps its socket');
});
