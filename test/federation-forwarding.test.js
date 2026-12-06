import assert from 'node:assert/strict';
import test from 'node:test';

import {
  claimLivePeer,
  deleteLivePeerIfOwned,
  forwardFederatedMessage,
  forwardToRelay,
  getPeerRelayHint,
  handleRelayForward,
  rememberPeerRelayHint,
} from '../src/index.js';
import { generateRandomPair } from 'unsea';
import { encodeRelayIdentitySecret, signForward, createRelayIdentity } from '../src/relay-identity.js';

// Relays sign what they forward: relay A (the sender) and relay B (the receiver) each have a key.
const pairA = await generateRandomPair({ postQuantum: false });
const pairB = await generateRandomPair({ postQuantum: false });
const identityA = await createRelayIdentity(pairA.pub, pairA.priv);
const relayEnv = (pair, extra = {}) => ({ RELAY_IDENTITY_SECRET: encodeRelayIdentitySecret(pair.pub, pair.priv), ...extra });
const quietDb = { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }), run: async () => ({ success: true }), first: async () => null }) }) };
const envA = relayEnv(pairA, { DB: quietDb });
const RELAY_A = 'wss://relay-a.example/ws';

test('a replaced WebSocket cannot reclaim or delete the newer live peer route', () => {
  const key = '["network-a","room-a","peer-a"]';
  const oldSocket = {};
  const newSocket = {};
  const peers = new Map();

  assert.equal(claimLivePeer(peers, key, {
    socket: oldSocket,
    socketGeneration: 1,
  }), true);
  assert.equal(claimLivePeer(peers, key, {
    socket: newSocket,
    socketGeneration: 2,
  }), true);
  assert.equal(claimLivePeer(peers, key, {
    socket: oldSocket,
    socketGeneration: 1,
  }), false);
  assert.equal(deleteLivePeerIfOwned(peers, key, oldSocket), false);
  assert.equal(peers.get(key).socket, newSocket);
  assert.equal(deleteLivePeerIfOwned(peers, key, newSocket), true);
  assert.equal(peers.has(key), false);
});

test('cross-relay forwarding consumes the HTTP response body', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  let response;

  globalThis.fetch = async (input, init) => {
    request = new Request(input, init);
    response = new Response(JSON.stringify({ ok: true, delivered: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    return response;
  };

  try {
    const message = {
      psp_version: '1.0',
      type: 'offer',
      network: 'network-a',
      from: 'peer-a',
      to: 'peer-b',
      session_id: 'room-a',
      message_id: 'message-a',
      timestamp: Date.now(),
      ttl_ms: null,
      reply_to: null,
      body: { sdp: { type: 'offer', sdp: 'v=0\r\n' } },
    };

    assert.equal(await forwardToRelay(envA, 'wss://relay-b.example/ws', message, RELAY_A), true);
    assert.equal(request.url, 'https://relay-b.example/api/v1/relay');
    assert.equal(request.method, 'POST');
    assert.equal(response.bodyUsed, true);
    const sent = await request.json();
    assert.deepEqual(sent.message, message);
    assert.equal(sent.relay.public_key, pairA.pub);
    assert.equal(sent.relay.url, RELAY_A);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a remote queue response is not mistaken for live delivery', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    delivered: false,
    queued: true,
  }), {
    status: 202,
    headers: { 'Content-Type': 'application/json' },
  });

  try {
    assert.equal(await forwardToRelay(envA, 'wss://relay-b.example/ws', {
      psp_version: '1.0',
      type: 'offer',
      network: 'network-a',
      from: 'peer-a',
      to: 'peer-b',
      session_id: 'room-a',
      message_id: 'message-a',
      timestamp: Date.now(),
      ttl_ms: null,
      reply_to: null,
      body: {},
    }, RELAY_A), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fresh discovery route hints bypass a Kademlia lookup in both relay directions', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (input, init) => {
    requests.push(new Request(input, init));
    return new Response(JSON.stringify({ ok: true, delivered: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const now = Date.now();
  rememberPeerRelayHint('network-hint', 'room-hint', 'peer-b', 'wss://relay-b.example/ws', now);
  assert.equal(
    getPeerRelayHint('network-hint', 'room-hint', 'peer-b', now + 1),
    'wss://relay-b.example/ws',
  );
  assert.equal(getPeerRelayHint('network-hint', 'other-room', 'peer-b', now + 1), null);

  const message = {
    psp_version: '1.0',
    type: 'offer',
    network: 'network-hint',
    from: 'peer-a',
    to: 'peer-b',
    session_id: 'room-hint',
    message_id: 'message-hint',
    timestamp: now,
    ttl_ms: null,
    reply_to: null,
    body: {},
  };

  try {
    assert.equal(await forwardFederatedMessage(
      envA,
      RELAY_A,
      'network-hint',
      'room-hint',
      message,
    ), true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://relay-b.example/api/v1/relay');
    const sent = await requests[0].json();
    assert.deepEqual(sent.message, message);
    assert.equal(sent.relay.url, RELAY_A);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** A D1 stand-in that knows whether a peer is announced here and records what is queued for it. */
function relayDb({ announced }) {
  const queued = [];
  return {
    queued,
    prepare(sql) {
      return {
        bind: (...values) => ({
          async all() {
            return { results: announced && sql.includes('FROM psp_announcements') ? [{ known: 1 }] : [] };
          },
          async run() {
            if (sql.includes('INSERT INTO psp_relay')) queued.push(values);
            return { success: true };
          },
        }),
      };
    },
  };
}

const forwardedOffer = (to) => ({
  psp_version: '1.0',
  type: 'offer',
  network: 'network-host',
  from: 'peer-a',
  to,
  session_id: 'room-host',
  message_id: `message-${to}`,
  timestamp: Date.now(),
  ttl_ms: null,
  reply_to: null,
  body: {},
});

const post = (body) => new Request('https://relay-b.example/api/v1/relay', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const receiveForward = async (db, message, relay) => handleRelayForward(
  post({ message, relay: relay ?? await signForward(identityA, RELAY_A, message) }),
  relayEnv(pairB, { DB: db }),
);

test('a relay that does not hold the peer says so and keeps nothing', async () => {
  const db = relayDb({ announced: false });
  const response = await receiveForward(db, forwardedOffer('peer-elsewhere'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, delivered: false, queued: false });
  assert.equal(db.queued.length, 0);
});

test('a relay that holds the peer, announced but without a live socket, still queues for it', async () => {
  const db = relayDb({ announced: true });
  const response = await receiveForward(db, forwardedOffer('peer-here'));
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { ok: true, delivered: false, queued: true });
  assert.equal(db.queued.length, 1);
});

test('a sender treats "not here" as a failed route, not a queued one', async () => {
  const originalFetch = globalThis.fetch;
  const db = relayDb({ announced: false });
  // The sender's request goes straight to the receiving relay's handler.
  globalThis.fetch = async (input, init) => handleRelayForward(new Request(input, init), relayEnv(pairB, { DB: db }));
  try {
    const now = Date.now();
    rememberPeerRelayHint('network-host', 'room-host', 'peer-gone', 'wss://relay-b.example/ws', now);
    assert.equal(await forwardFederatedMessage(
      relayEnv(pairA, { DB: db }),
      RELAY_A,
      'network-host',
      'room-host',
      forwardedOffer('peer-gone'),
    ), false);
    assert.equal(db.queued.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a forward that is unsigned, signed by someone else, altered, stale or repeated is refused', async () => {
  const db = relayDb({ announced: true });
  const message = forwardedOffer('peer-signed');
  const proof = await signForward(identityA, RELAY_A, message);

  // Unsigned: what anyone could POST before. Refused once signatures are required…
  let response = await handleRelayForward(post({ message, via: RELAY_A }), relayEnv(pairB, { DB: db, IDENTITY_MODE: 'required' }));
  assert.equal(response.status, 401);
  // …and in transition taken from an older relay, without its reply route.
  const older = { ...message, message_id: 'from-older-relay', from: 'peer-older' };
  response = await handleRelayForward(post({ message: older, via: 'ws://10.0.0.9:8788/ws' }), relayEnv(pairB, { DB: db }));
  assert.equal(response.status, 202);
  assert.equal(getPeerRelayHint(older.network, 'room-host', 'peer-older'), null, 'no reply route from an unsigned forward');
  db.queued.length = 0;
  // Altered after signing (another sender, another SDP).
  response = await receiveForward(db, { ...message, from: 'peer-forged' }, proof);
  assert.equal(response.status, 401);
  // A key that does not match the signature.
  response = await receiveForward(db, message, { ...proof, public_key: pairB.pub });
  assert.equal(response.status, 401);
  // Too old.
  const stale = await signForward(identityA, RELAY_A, message, Date.now() - 5 * 60_000);
  response = await receiveForward(db, message, stale);
  assert.equal(response.status, 401);
  assert.equal(db.queued.length, 0);

  // Signed and fresh: taken once.
  response = await receiveForward(db, message, proof);
  assert.equal(response.status, 202);
  response = await receiveForward(db, message, proof);
  assert.equal(response.status, 409);
  assert.equal(db.queued.length, 1);
});

test('a relay without a key neither forwards nor takes forwards', async () => {
  const db = relayDb({ announced: true });
  const message = forwardedOffer('peer-keyless');
  const response = await handleRelayForward(post({ message, relay: await signForward(identityA, RELAY_A, message) }), { DB: db });
  assert.equal(response.status, 404);
  const originalFetch = globalThis.fetch;
  let asked = false;
  globalThis.fetch = async () => { asked = true; return new Response('{}'); };
  try {
    assert.equal(await forwardToRelay({ DB: db }, 'wss://relay-b.example/ws', message, RELAY_A), false);
    assert.equal(asked, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a forwarding relay naming a private address is not used for replies', async () => {
  const db = relayDb({ announced: true });
  const message = { ...forwardedOffer('peer-private'), network: 'network-private', from: 'peer-p' };
  await receiveForward(db, message, await signForward(identityA, 'ws://192.168.1.10:8788/ws', message));
  assert.equal(getPeerRelayHint('network-private', 'room-host', 'peer-p'), null);
  const public_ = { ...message, message_id: 'message-public' };
  await receiveForward(db, public_, await signForward(identityA, RELAY_A, public_));
  assert.equal(getPeerRelayHint('network-private', 'room-host', 'peer-p'), RELAY_A);
});
