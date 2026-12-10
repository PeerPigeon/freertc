// Conformance with spec/freertc.md: the formats freertc signs and hashes. Behaviour is held by the
// other tests; see spec/freertc.md §11.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { verifyMessage } from 'unsea';

import { canonicalJson, relayNodeId, scopeRoutingKey, peerRoutingKey } from '../src/kademlia.js';
import { createPeerIdentity, peerIdOf, signEnvelope, signPeerProof, signPresence, verifyPeerProof } from '../src/peer-identity.js';
import { ownerText } from '../src/relay-owner.js';

const sha = (text) => createHash('sha256').update(text).digest('hex');

test('§1.1 canonical JSON sorts keys, keeps array order, and refuses what it cannot encode', () => {
  assert.equal(canonicalJson({ b: 1, a: [3, { d: 'x', c: null }] }), '{"a":[3,{"c":null,"d":"x"}],"b":1}');
  assert.throws(() => canonicalJson({ a: undefined }));
  assert.throws(() => canonicalJson(Number.NaN));
  assert.throws(() => canonicalJson(Infinity));
  const loop = {}; loop.self = loop;
  assert.throws(() => canonicalJson(loop));
});

test("§2.1 a peer id is sha256(canonicalJson(['freertc-peer', 1, publicKey])), 64 lower-case hex", async () => {
  const id = await createPeerIdentity();
  assert.match(id.peerId, /^[0-9a-f]{64}$/);
  assert.equal(id.peerId, sha(canonicalJson(['freertc-peer', 1, id.publicKey])));
  assert.equal(await peerIdOf(id.publicKey), id.peerId);
});

test("§2.2 a proof is a signature over ['freertc-peer-proof', 1, nonce, peerId], for that nonce only", async () => {
  const id = await createPeerIdentity();
  const proof = await signPeerProof(id, 'nonce-1');
  assert.equal(proof.key, id.publicKey);
  assert.ok(await verifyMessage(canonicalJson(['freertc-peer-proof', 1, 'nonce-1', id.peerId]), proof.sig, id.publicKey));
  assert.ok(await verifyPeerProof(proof, 'nonce-1', id.peerId));
  assert.ok(!(await verifyPeerProof(proof, 'nonce-2', id.peerId)));
});

test("§2.3 a presence token signs ['freertc-presence', 1, network, room, peerId, role, at]", async () => {
  const id = await createPeerIdentity();
  const token = await signPresence(id, 'net', ' room ', 'bot', 1000);
  assert.ok(await verifyMessage(canonicalJson(['freertc-presence', 1, 'net', 'room', id.peerId, 'bot', 1000]), token.sig, id.publicKey));
});

test("§3.1 signed signaling covers every field a relay passes on unchanged, not ttl_ms", async () => {
  const id = await createPeerIdentity();
  const envelope = { type: 'offer', network: 'net', session_id: ' s1 ', from: id.peerId, to: 'b'.repeat(64), message_id: 'm1', timestamp: 5, ttl_ms: 30000, body: { sdp: 'v=0' } };
  const signed = await signEnvelope(id, envelope);
  const text = canonicalJson(['freertc-signal', 1, { type: 'offer', network: 'net', session_id: 's1', from: id.peerId, to: 'b'.repeat(64), message_id: 'm1', timestamp: 5, reply_to: null, body: { sdp: 'v=0' } }]);
  assert.equal(signed.from_key, id.publicKey);
  assert.ok(await verifyMessage(text, signed.sig, id.publicKey));
});

test('§5.1, §5.2 node ids and routing keys', async () => {
  assert.equal(await relayNodeId('k.k'), sha(canonicalJson(['freertc-kad', 1, 'relay', 'k.k'])));
  assert.equal(await scopeRoutingKey('net', 'room'), sha(canonicalJson(['freertc-kad', 1, 'scope', 'net', 'room'])));
  assert.equal(await peerRoutingKey('net', 'room', 'p'), sha(canonicalJson(['freertc-kad', 1, 'peer', 'net', 'room', 'p'])));
});

test("§6.2 what a relay signs to name its owner", () => {
  assert.equal(ownerText('n', 'o', 'x'), canonicalJson(['freertc-owner', 1, 'n', 'o', 'x']));
});
