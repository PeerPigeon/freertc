# freertc

**Revision 14** (2026-12-28). Normative. Section numbers are stable: a later revision adds sections or
words, it does not renumber or reuse them.

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are as in RFC 2119.

freertc implements the **Peer Signaling Protocol** (PSP, draeder/peer-signaling-protocol-specification,
revision 4), which is normative here and not repeated. PSP leaves identity, signing and much of relay
behaviour to implementations; this spec says what freertc does there, citing PSP's sections. It covers
peer identity (§2), signed signaling (§3), what a relay keeps (§4), relay identity and federation (§5),
owners (§6), limits (§7), HTTP endpoints (§8), the client's local controls (§9) and addresses (§10).

The code: `src/peer-identity.js`, `src/relay-identity.js`, `src/kademlia.js`, `src/relay-owner.js`,
`src/relay-limits.js`, `src/index.js` (the relay, Worker and Node), `src/node/` (the Node relay),
`src/direct/` and `src/client.js`.

Every MUST below is held by a test that names its section. A MUST with no test is a bug in this spec or
in the tests.

---

## §0 Post-quantum is required

§0.1 Every signature a relay makes (§3–§6) MUST be an UnSea hybrid signature
(`pq1.<ecdsa>.<mldsa>`, ML-DSA-65), verified against both halves; the identity it names MUST carry both
keys. The same holds for a peer whose identity is kept longer than one run (a key pair its host keeps, §2).
A peer whose identity lasts only as long as it runs MAY have a P-256 key alone, and sign what it signs
(§2, §3, §12.1) with it: once the peer has stopped nothing trusts that key, so breaking it later gives
nothing. An owner's signatures (§6) are by an account's key, which is kept, and MUST be hybrid.

Note (not normative): peers were relaxed by the maintainer, Dec 28, 2026, because peer ids are ephemeral
(PeerPigeon's `mesh.md` §0.1 says the same). What is left is someone who breaks P-256 while the peer is still
online and poses as it. Relays are not relaxed: a relay keeps its key.

§0.2 A link between relays MUST be encrypted with keys agreed by ECDH P-256 and ML-KEM-768 together
(`src/node/link-crypto.js`).

§0.3 Classic signatures MAY be read from older peers and relays while §2.4's `transition` lasts, and
MUST NOT be made for anything new, except by a peer as §0.1 allows.

§0.4 A relay that cannot afford an ML-DSA signature per request (a cloud relay on the Workers CPU
budget) MUST still sign hybrid, once per record: its signed records (§5.3), its owner answer's record
and its directory entry carry a hybrid signature made when the record changes, and that signature is
reused for every request that serves the record. What it signs per request (a link or tunnel challenge,
a forward, §5.5) MUST be bound to a hybrid-signed record: an ECDSA signature by the P-256 key that the
hybrid-signed record names. A receiver MUST check the record's hybrid signature before it takes the
per-request one.

§0.5 Signaling between two peers MUST be sealed end to end to the receiving peer with the UnSea hybrid
seal (ECDH P-256 and ML-KEM-768, §12), so no relay, federated relay, tunnel or mesh neighbour on the way
can read an SDP, an ICE candidate or the address in it. Relays route by the envelope's clear fields and
do no cryptography for it, so this costs a cloud relay nothing.

**Known gaps (revision 1).**

- An identity made from a key pair the host keeps (`createPeerIdentity(pair)`) is P-256 alone: the peer id
  (§2.1) names that key only, and what it signs is ECDSA. §0.1 allows that only for an identity made anew
  each run.
- Cloud relays (the Worker) sign with P-256 alone. Only local (Node) relays hold an ML-DSA-65 key and
  sign hybrid, on links between relays (`freertc-link-pq`) and to the directory (`freertc-directory-pq`).
  The reason given in the code: on the Workers free plan an ML-DSA signature can cost more CPU than a
  request may use. §0.4 (decided 2026-12-10: once per record) is how they meet §0.1.
- Owner and stats signatures (§6) are verified as P-256.
- Signaling is signed but not sealed (§12 is not built): every relay on the path, and anyone on a
  plain-HTTP hop to a relay at a bare IP (`relay-fetch.js`), can read SDPs and ICE candidates.
- Links between relays (`src/node/relay-links.js`) are Node relays only; a cloud relay's federation
  traffic goes to `/api/v1/relay` with `freertc-forward` signatures, not over a §0.2 link.

---

## §1 Canonical JSON

§1.1 Everything freertc signs or hashes is canonical JSON: object keys sorted, no `undefined`, finite
numbers only, arrays in order, strings and numbers as `JSON.stringify` writes them. Anything else MUST
be refused with an error, not encoded some other way.

---

## §2 Peer identity

§2.1 A peer id is `sha256(canonicalJson(['freertc-peer', 1, publicKey]))`, 64 lower-case hex (PSP §5.1
leaves the form open; this is freertc's). (An identity kept
longer than one run, §0.1, would name both its keys: not in the code yet.)

§2.2 To a relay, a peer proves its id once per socket: when an unproven socket speaks, the relay sends a
nonce (`ext`, action `peer_challenge`), and the peer answers with `{ key, sig }`, `sig` over
`canonicalJson(['freertc-peer-proof', 1, nonce, peerId])`. A relay MUST take messages on a socket only
from the ids it proved there, and MUST NOT let another socket speak as a proven peer, before or after it
hibernates. A relay MUST NOT pass a peer's own `peer_challenge` on.

§2.3 A presence token, by which a neighbour still on the relay names a peer that let its relay go (PSP
§19.5), is `{ key, at, sig, role? }` over `canonicalJson(['freertc-presence', 1, network, room.trim(),
peerId, role ?? null, at])`, valid for 5 minutes (and not more than a minute ahead). `role` is
`[a-z0-9][a-z0-9-]{0,31}`. A relay MUST NOT accept a neighbour naming a peer without that peer's own
valid token.

§2.4 Identity mode `transition` (revision 1 default): a socket or peer that never proved or signed is
still taken; once it has, nothing unproven or unsigned is taken as it. Mode `required`: nothing
unproven or unsigned.

---

## §3 Signed signaling

§3.1 Messages one peer sends another (`offer`, `answer`, `ice_candidate`, `ice_end`, `renegotiate`,
`bye`, `connect_request`, `connect_accept`, `connect_reject`, and `ext` to a peer whose action starts
`link-`) MUST be signed end to end: `from_key` and `sig` over

```
canonicalJson(['freertc-signal', 1, { type, network, session_id: session_id.trim(), from, to,
  message_id, timestamp, reply_to, body }])
```

each field `null` when absent, `ttl_ms` not signed (PSP §18.1 leaves the signed part open).

§3.2 A peer MUST take such a message only when `from_key` names `from` (§2.1), the signature holds,
its `timestamp` is within 5 minutes of the peer's clock, and its `(from, message_id)` has not been taken
in the last 10 minutes (a repeat is reported as such, not taken again) (PSP §18.3).

§3.3 A relay MUST pass signed messages on unchanged (PSP §19.3), and MUST discard messages for another
network (PSP §18.4). Network and room together are the routing scope; a client envelope MUST carry its
room.

---

## §4 What a relay keeps

§4.1 A relay introduces peers and keeps nothing else. It MUST NOT keep accounts, app messages, files,
or anything about a peer after the peer is gone.

§4.2 What a relay MAY keep, and for how long:

| What | Where (Worker: D1; Node: SQLite in its data folder) | At most |
|---|---|---|
| A peer's presence (network, peer id, session, role) | `psp_announcements` | the announce's TTL, 60–120 s |
| A signaling message waiting for its peer | `psp_relay` | its TTL, at most 120 s |
| Other relays, and rooms' and peers' pointers (Kademlia, §5) | `psp_relays`, `psp_kad_nodes`, `psp_kad_records` | the record's TTL, at most 7 days |
| Which relays its owner named (DNS names, §8) | `freertc_name_owners` | until the owner removes them |
| Its own identity, owner key and counters (no per-peer data) | its data folder, or Worker secrets | for good |

§4.3 Rows past their time MUST NOT be served, and MUST be deleted.

§4.4 A message larger than 64 KiB MUST be refused (PSP §19.1).

§4.5 A relay MUST NOT be a TURN server, and MUST NOT carry peers' media or data.

---

## §5 Relay identity and federation

§5.1 A relay has a P-256 signing key (and, per §0.1, an ML-DSA-65 key). Its node id is
`sha256(canonicalJson(['freertc-kad', 1, 'relay', publicKey]))` (PSP §5.4).

§5.2 Routing keys: a room is `sha256(canonicalJson(['freertc-kad', 1, 'scope', network, room]))`; a peer
in it is `sha256(canonicalJson(['freertc-kad', 1, 'peer', network, room, peerId]))`.

§5.3 Relays publish signed records (`relay-node`, `scope-provider`, `peer-provider`), each the
canonical JSON of the record without `signature`, signed by the relay. A record MUST be refused when its
signature does not hold, when it is more than a minute ahead, or when it claims to live longer than 7
days.

§5.4 A relay announces itself when something about it changes, not on a timer, and republishes a
room's record only when it starts serving the room or as the record nears its end (PSP §19.8).

§5.5 A relay forwarding a message to another signs `canonicalJson(['freertc-forward', 1, at, url,
message])`. A relay proves itself on a link with `['freertc-link', 1, nonce]` (cloud) or
`['freertc-link-pq', 2, nonce, nodeId, ephemeralDigest]` (hybrid, binding the link's fresh keys), and
through a tunnel with `['freertc-tunnel', 1, nonce, host]` (PSP §19.9–§19.11).

---

## §6 Owners

§6.1 A relay's owner is a PigeonIdP account's signing key, set by whoever runs the relay (`npx freertc
claim <key>`, or the Worker's `RELAY_OWNER`). The relay keeps the key and nothing else about the owner.

§6.2 `GET /api/v1/owner?nonce=<16–64 characters>` MUST answer `{ ok, node_id, relay_pub, owner, nonce,
signature }`, `signature` by the relay over `canonicalJson(['freertc-owner', 1, node_id, owner, nonce])`.

§6.3 The relay's stats for its owner (or a pass) are asked with a signature over
`canonicalJson(['freertc-owner-stats', 1, nodeId, at])`; a pass is taken back with
`canonicalJson(['freertc-owner-revoke', 1, nodeId, member, at, restore])`.

§6.4 A load test is allowed only with the owner's signature over `canonicalJson(['freertc-load-test',
1, nodeId, until])`, for at most 24 hours.

---

## §7 Limits

§7.1 A relay MUST limit, with these defaults (settable): 600 new connections a minute, 500 messages a
second, 32 connections from one address, and call itself busy at 2000 connections. A client that sends
too fast MUST be told (`error`, code `too_fast`), not silently dropped.

§7.2 The address a socket came from is the platform's (Worker: `CF-Connecting-IP`; Node: the header it
writes itself after dropping any the client sent), never a header a client can set.

---

## §8 HTTP endpoints

| Path | What |
|---|---|
| `/ws` | the PSP socket |
| `/watch` | watching a network's rooms (pushed, not polled) |
| `/health` | the relay is up |
| `/api/v1/relays`, `/api/v1/relay`, `/api/v1/peers` | the relay registry (PSP §19.12) |
| `/api/v1/owner`, `/api/v1/owner/revoke` | §6 |
| `/api/v1/directory` | the DNS directory of direct relays (signed; a relay lists only the address it calls from) |
| `/api/v1/name` | DNS names and ACME for local relays (signed; only the caller's own address) |
| `/api/v1/reachable` | whether relays can reach the caller (calls only the caller's own address) |

§8.1 An endpoint that writes DNS or calls an address MUST use only the address the request came from,
so nobody can list or probe someone else's machine.

---

## §9 The client's local controls

§9.1 `pauseSignaling()` MUST close the relay socket and open none, by any recovery, until
`resumeSignaling()`. Open peer links MUST stay; signals for peers reachable over the mesh still go there
(PSP §19.4). These add nothing to the wire.

§9.2 Relay on demand (PSP §19.5): by default the relay socket is never released; a peer releases it only
when its host carries signaling over the mesh, it has enough live neighbours, it is not an anchor, and
no negotiation is in flight; losing neighbours, or a frame the mesh cannot carry, wakes it.

---

## §10 Addresses

§10.1 A private IP address (RFC 1918, link-local, loopback, unique-local) MUST NOT go on the wire to
anyone but the peer it belongs to, and MUST NOT appear in `/stats`, in logs others can read, or in
anything a relay shows. A relay is shown by its host name or node id.

§10.2 For each candidate of the other side with a public IPv4 address that a client adds to a connection
(trickled, queued, in the other side's description, or written for a relay's direct link), it MUST also add
the same address under the NAT64 well-known prefix (`64:ff9b::/96`, RFC 6052), with the same port and a
lower priority. It goes on the client's own connection only, never on the wire. Addresses that are not
public (§10.1, and RFC 6598 shared space, 192.0.0.0/24) get none.
*Note:* a device on an IPv6-only network (T-Mobile in the US gives phones no IPv4; their translator uses
this prefix) has no IPv4 to reach a server that offers only IPv4: through the prefix it reaches the
server's IPv4 address and port. Elsewhere the address doesn't answer and the IPv4 one is used. PigeonIdP
accounts worked on Wi-Fi and Verizon but not on T-Mobile (Dec 14, 2026).

§10.3 A Node relay MUST keep running on a host where its network interfaces can't be listed (Node's
`os.networkInterfaces()` throws, as it does in some sandboxes and containers). It MUST then act as if the
host had no LAN address: no LAN beacon, no LAN addresses in its direct record, no watching for network
changes.
*Note:* an AI agent running freertc in a sandbox got `uv_interface_addresses returned Unknown system
error 1` and the relay stopped at start (Dec 17, 2026).

§10.4 A Node relay bound to a loopback address only (`HOST` 127.0.0.1, ::1 or localhost) MUST NOT list
the host's network interfaces, map ports on a router, send LAN beacons or accept direct connections
(§5): nothing outside the machine can reach it, so none of these can help.
*Note:* this is the relay that tests, CI and agents run.

---

## §11 Tests

| § | Test |
|---|---|
| §1, §2.1, §3.1, §5.1, §5.2, §6.2 formats | `test/spec-conformance.test.js` |
| §2.2–§2.4, §3.2 | `test/peer-identity.test.js` |
| §3.3 | `test/scope.test.js` |
| §4.1 | `test/relay-stats.test.js` (no accounts) |
| §5 | `test/kademlia.test.js`, `test/relay-overlay.test.js`, `test/relay-links.test.js`, `test/tunnel.test.js` |
| §6 | `test/relay-owner.test.js` |
| §7 | `test/relay-limits.test.js` |
| §9.2 | `test/client-relay-on-demand.test.js` |
| §10 | `test/relay-name.test.js`, `test/ui-labels.test.js`, `test/nat64.test.js` (§10.2), `test/node-interfaces.test.js` (§10.3, §10.4) |
| §13.1–§13.8 | `test/local-first.test.js`, `test/local-first-relays.test.js` |
| §13.9 | `test/federation-modes.test.js` |
| §13.10 | in PigeonFS: `tests/e2e-mesh-relay.mjs`, `tests/machine.test.ts` |
| §13.11, §13.12 | `test/relay-fetch-limits.test.js` |
| §13.15 | `test/cloud-lookups.test.js` |
| §13.14 | `test/tunnel-owner-stats.test.js` |
| §14 | `test/direct.test.js` |
| §4.2, §4.3, §4.4, §9.1 | not yet: added with the next relay change |
| §0 | not yet: added with the hybrid changes for relays, owners and kept identities |
| §12 | not yet: added with the sealing change |

---

## §12 Sealed signaling

freertc's form of PSP §19.13 (sealed bodies) and §18.2 (keys in `announce`), with freertc requiring it
(§0.5) where PSP allows it.

§12.1 A peer has a sealing key pair besides its identity: P-256 ECDH (`epub`) and ML-KEM-768 (`kpub`).
It publishes them as `keys: { epub, kpub, sig }`, `sig` by its identity (§0.1) over
`canonicalJson(['freertc-peer-keys', 1, peerId, epub, kpub])`. A peer MUST refuse keys whose `sig` does
not hold for the peer id they are for (§2.1).

§12.2 Keys travel in clear, since they are public:

- in its `announce` body; a relay MUST pass them unchanged in `peer_list` entries, and keeps them only
  as part of the peer's presence (§4.2), never after;
- in the body of `connect_request` and `connect_accept`, so two peers that found each other another
  way (over the mesh, PSP §19.4) have each other's keys before the first offer.

§12.3 A message carrying an SDP or ICE (`offer`, `answer`, `ice_candidate`, `ice_end`, `renegotiate`)
and an `ext` between peers (action `link-…`) MUST be sealed. `connect_request`, `connect_accept`,
`connect_reject` and `bye` MUST be sealed when the sender has the receiver's keys; a `connect_request`
sent before that carries only the sender's keys and capabilities, never an address.

§12.4 Sealing: the envelope keeps its clear fields (`type`, `network`, `session_id`, `from`, `to`,
`message_id`, `timestamp`, `reply_to`, `ttl_ms`) and its body becomes `{ sealed }`, `sealed` the UnSea
v3 seal (UnSea spec §4) to the receiver's `{ epub, kpub }` of

```
canonicalJson(['freertc-sealed', 1, from, to, message_id, body])
```

The envelope is then signed as in §3.1, over the sealed body (seal, then sign).

§12.5 A receiver MUST check the signature (§3.2) first, then open the seal, and MUST refuse the message
when it does not open, or when its `from`, `to` or `message_id` differ from the envelope's.

§12.6 Identity mode `transition` (§2.4): an unsealed body MAY be sent to, and taken from, a peer that has
published no keys (an older client), and never to or from one that has. `required`: nothing unsealed.

§12.7 A relay MUST NOT need to read a sealed body for anything it does; anything a relay needs (routing,
role, limits) stays in clear fields or in `announce`.

## §11 Discover answers

§11.1 A relay MUST answer every discover (PSP) with a peer_list, by a deadline (4 s), whatever the
federation does: with the federated peers when its lookup has finished, else with its own peers alone.

§11.2 When the federated lookup finishes after that answer and finds peers it did not carry, the relay
MUST send them in a further peer_list to the same peer. It MUST NOT drop them.
*Note:* revision 1 dropped them. A page on the cloud relay then heard of a storage server on a home relay
only at its next discover, about 30 s later, past the time an app waits to keep an account (Dec 13, 2026).

## §13 Local relays federate; cloud relays only introduce

*Note:* in revision 4 every relay paid for every other: a discover asked every directory relay for its
peers, a message to a peer elsewhere was an HTTP POST to each relay serving the room, rooms came from
Kademlia lookups that ran on the cloud relays, and relays heartbeat each other every 10 minutes. On
Cloudflare's free plan that put every cloud relay past its daily request limit (error 1027, Dec 24,
2026), more than half of it on relays with almost no users. The maintainer's design (Dec 24, 2026):
federation runs on local relays, rooms and peers converge to them, and a cloud relay only introduces a
peer to the local relay it belongs on.

§13.1 **Reachable local relays.** A local relay (Node) takes part in federation only when other relays and
browsers can reach it from the internet: its port opened by the router (UPnP or NAT-PMP, §10) or open
already, and confirmed with `/api/v1/reachable` (§8). When no relay can check (every one asked is down
or refusing), the port the router opened is taken as reachable; only a check that fails makes the relay
unreachable. (Dec 24, 2026: with every cloud relay over Cloudflare's daily limit, the mini closed its
port and left federation.) A local relay that isn't reachable MUST NOT
federate and MUST NOT tunnel through a cloud relay to do so, and MUST say so to its operator, plainly,
where the operator looks: the `freertc` command's output and the relay's stats page (§13.8). It still
introduces the peers that come to it, and keeps its rooms.

*Note:* PeerPigeon peers signal over the mesh itself (PSP §19.4): a relay is needed only for a peer's
first introduction into a room, after which it reaches the room's other peers through the peers it is
linked to. So the peers of an unreachable local relay join the rest of their room once one of them is
introduced to one peer outside it (§13.3).

§13.2 **Kademlia, always, among local relays.** Reachable local relays form the Kademlia overlay (§5)
and keep its records (`relay-node`, `scope-provider`, `peer-provider`). Every reachable local relay is a
bootstrap: a relay joins the overlay through any of them (the DNS directory lists them, §8). A cloud
relay uses the overlay to look things up and MUST NOT keep its `scope-provider` or `peer-provider`
records (it keeps only the relays it knows, `relay-node`, to look up through), so records are stored on,
and found on, local relays.

§13.3 **Cloud relays only introduce.** When a peer that can move (`moves: 1` in its `announce`; a peer that
doesn't say so is served as revision 4 does) announces on a cloud relay, the cloud relay finds, in
the overlay, the local relay serving the peer's room (its `scope-provider`), or, when none serves it
yet, the reachable local relay closest to the room's routing key (§5.2), and tells the peer to move
there (an `ext` with `{ action: 'relay_move', to: <ws url>, proof }`, `proof` the relay's signature over
`canonicalJson(['freertc-relay-move', 1, network, room, peerId, to, at])`). A peer that isn't
registered on the new relay within 8 s goes back (as below). The peer moves and announces
there; the cloud relay keeps nothing of it (§4). A peer that can't reach that relay (its network blocks
the port), and a peer that is on an unreachable local relay, comes back to the cloud relay with
`stay: true` in its `announce`; the cloud relay MUST then introduce it to the room's peers itself, as
revision 4 does, and MUST NOT tell it to move again. Once introduced, it reaches the rest of the room
over the mesh. A room's local relay found once is remembered by the
cloud relay until the peer it sent there comes back, or the overlay says that relay left (§13.5).

§13.4 **Rooms and peers converge.** All the peers of a room end up on the room's local relay, so their
signaling stays on one relay. A peer that comes to a local relay that isn't its room's is moved to the
room's (as §13.3). Messages cross between relays only while a room is moving, through the overlay (§5.5).

§13.5 **Only what changed.** A local relay publishes a room's `scope-provider` when it starts serving the
room, and republishes it only as it nears its end (§5.4); a record of a room it no longer serves lapses.
Where one peer is, is not published: a peer's room relay is found from the room's record, and only that
relay holds the peer (§13.4). A cloud relay sends nothing on a timer while it knows a reachable local
relay (§13.6): only its lookups, each because a peer announced.

*Note:* revision 5 as first written also had a relay publish a `peer-provider` for every peer that joins
and leaves, and withdraw a room's record when its last peer left. freertc deliberately publishes no
per-peer records (each is a write on the relays that keep it) and has no withdraw; a lapsed room record
costs at most one move to a reachable local relay, which serves the room.

§13.6 **No reachable local relay.** When the overlay has no reachable local relay, relays federate
directly, as revision 4 does (§5), until one is reachable again.

§13.7 **Bad relays.** A relay that drops or alters what it should pass on (a forward or record whose
signature doesn't hold, a record it should keep and doesn't return, a peer it should deliver to and
doesn't) is marked bad by the relay that found it, which stops using it for federation and doesn't send
it peers. The marked relay is told why in the answer to its next federation call
(`{ error: 'marked_bad', reason }`), and MUST show that to its operator (§13.8). A relay marked bad by
others is out of their federation until its operator fixes it and it rejoins.

§13.8 **The operator is told.** A local relay MUST show its operator, in the `freertc` output and on its
stats page: whether it is reachable (and if not, why: the router refused the port, or nothing answers
from outside), whether it is in federation, and any `marked_bad` it was told, with the reason.

§13.9 **Federation modes.** A local relay's operator picks how it takes part, with `FREERTC_FEDERATION`
(the maintainer, Dec 24, 2026: no router changes unless asked for; UPnP for those who want it; local only
for those who want that):
- `mesh` (the default, also when unset): the relay MUST NOT ask the router to open any port (UPnP or
  NAT-PMP, for its relay port or its direct-connection port) and MUST NOT tunnel through a cloud
  relay. It federates when other relays can reach it without router changes (its own public address, or
  one the operator gives: `RELAY_URL`, `PROD_DOMAIN`, `FREERTC_DIRECT_PUBLIC_IP`); otherwise it serves its
  network and its own rooms, and its peers reach the rest of their rooms through the PeerPigeon mesh
  (§13.1 note). Not being in federation is the
  expected state of this mode: the operator is told it plainly (§13.8), with how to change it, and not as
  a fault.
- `full` (also `on`, `true`, `1`, `yes`, which meant this before revision 6): the relay asks the router to
  open its ports (UPnP or NAT-PMP) and federates once reachable (§13.1).
- `off` (also `false`, `0`, `no`): local only. The relay MUST NOT federate, MUST NOT contact a bootstrap
  relay, MUST NOT ask the router for any port and MUST NOT tunnel; it serves this machine and its
  network.
An unknown value is taken as `mesh`, and the operator is told so.

§13.10 **A mesh relay is still served and seen** (the maintainer, Dec 27, 2026: "a mesh only relay should
show up in the console"; "the mesh should serve fs on relay for full"). When a relay in `mesh` mode is not
in the federation, the storage server on its machine (PigeonFS) MUST also join the bootstrap relays, with
outgoing links only and nothing asked of the router, so its records are served to the whole mesh as a
federated relay's machine's are. It MUST tell its owner about the relay on its machine (PeerPigeon
storage spec §10.4: id, version, peers, its address on its network), and the owner's Console lists the
relay from that, marked as reachable from its own network only. Neither makes the relay federate, open a
port or tunnel: §13.9 holds.

§13.11 **What a relay doesn't spend on the cloud relays** (the maintainer, Dec 27, 2026: "reject old freertc
cloudflare deploys that are killing my service workers"; "note in the logs that's why it could not
federate"). Every call to a cloud relay is a request on its Cloudflare account's daily limit; on Dec 26 the
limit ran out (Error 1027, every cloud relay answering 429), mostly through calls down one relay's tunnel.
- A relay MUST NOT call another relay that it reaches only through a cloud relay's tunnel (`/t/<node id>/…`
  on a Cloudflare Worker: the bootstrap relays, `*.workers.dev`).
- A relay that gets 429 from another relay MUST NOT call it again for 10 minutes.
- A tunnel home MUST refuse a tunnel connect that doesn't carry tunnel version 2 (`/connect?v=2`), with
  426 and the reason: relays from before tunnels became opt-in tunnelled by default.
- A relay MUST say each of these in its log, with the reason (the tunnel, or the daily limit), once each
  time it happens, so its operator sees why it does not federate with that relay.

§13.12 **A mesh relay is reached through a local relay** (the maintainer, Dec 27, 2026: "wtf is the point of
a mesh relay if the other relay doesn't know about it and the console doesn't show it"). A relay in `mesh`
mode behind NAT SHOULD tunnel through a local relay with an open port (one in the DNS directory, §14, or
one it was reached through before), never through a cloud relay (§13.9), and federate under that address
(`wss://<that relay>/t/<node id>/ws`). Such a tunnel costs no Cloudflare request, and a relay MUST call a
relay behind one as it calls any other (§13.11 refuses only tunnels on cloud relays). With no such relay,
it serves its network and looks again every 30 s. `FREERTC_DIRECTORY_HOMES=off` keeps it out of
federation as before.

§13.13 **Listed by the relay it is reached through** (the maintainer, Dec 27, 2026: "a mesh relay must run
on the mesh! if set to FULL it should still use the public relay it finds, skip federation for now, and
show up in the console!"). A relay reached through a tunnel (§13.12) SHOULD announce itself to that relay
first, before any bootstrap relay, so that relay lists it even when every cloud relay is over its limit
(§13.11). A relay in `full` mode whose router opens no port SHOULD fall back to §13.12 in the same way, and
says it isn't reachable only when no such relay is found either.

§13.14 **Its numbers through the tunnel too** (the maintainer, Dec 27, 2026: the Console showed the iMac's relay,
reached through the Mac mini's, with no numbers: its owner's ask for them reached the relay through the tunnel and
got 404). A Node relay reached through a tunnel MUST answer its owner's signed ask for its numbers
(`GET /api/v1/stats?at=…&sig=…`, or with a pass) through the tunnel as it does at its own address. The stream
(`/api/v1/stats/stream`) does not pass through a tunnel; a client that gets 404 for it asks once instead.

§13.15 **Lookups stay among local relays** (Dec 28, 2026: a local relay's lookups and peer list asks were most
of what the cloud relays received, and took them past their daily limit). Cloud relays keep no records (§13.2),
so asking them finds nothing.
- While a relay is a reachable local relay, or knows one, its lookups MUST ask only local relays. With none,
  §13.6 holds: every relay is asked.
- In the same case, a `scope-provider` record of a cloud relay issued more than 30 minutes ago MUST be
  ignored: a cloud relay publishes again at least that often while it serves a peer, and withdraws nothing
  when it stops.
- A cloud relay's peer list (`GET /api/v1/peers`) MUST be used again for the same room for 60 s. A peer that
  joins on a cloud relay is not lost meanwhile: that relay asks the local relays, and the peer gets their
  peers at once.

*Note:* an identity announcement (`kad/ping`) and signaling for a peer that is on a cloud relay still go there.

## §14 The DNS directory

§14.1 A directory entry (TXT at `_relays.peer.ooo`, `frtc1:` record) says the relay is local and how to
reach it: its direct address with its certificate's fingerprint, its `name` (`wss://`), its LAN
addresses. A client MUST verify every entry's signature and that the signing key is the entry's node id.

§14.2 **Past its expiry, still a fallback** (the maintainer, Dec 25, 2026: the entries are only renewed
through the peer.ooo Worker, so when Cloudflare's daily limit stopped it the Mac mini's entry expired and
pages stopped finding a local relay that was up). A lookup MUST return a verified entry whose
`expires_at_ms` has passed, for up to 7 days after it, marked `stale: true`, after every unexpired entry.
Only the expiry is excused: every other check of §14.1 still holds, and a newer entry of the same relay
replaces it. Using a stale entry is safe because the connection itself proves the relay: a direct
connection checks the certificate fingerprint the entry carries, and a `wss://` name its TLS
certificate; an address that moved simply fails and the next relay is tried.

### Revisions
- Revision 2 (2026-12-13): §11 added.
- Revision 5 (2026-12-24): §13 added (local relays federate; cloud relays only introduce).
- Revision 6 (2026-12-24): §13.9 added (federation modes: `mesh` by default, `full` with UPnP, `off`).
- Revision 3 (2026-12-14): §10.2 added (a NAT64 twin of each public IPv4 candidate, for IPv6-only networks).
- Revision 4 (2026-12-17): §10.3 (hosts whose interfaces can't be listed) and §10.4 (a loopback-only relay) added.
- Revision 7 (2026-12-25): §14 added (the DNS directory; an expired entry stays a fallback for 7 days).
- Revision 8 (2026-12-27): §13.10 added (a mesh relay's machine's storage server joins the bootstrap relays and reports the relay, so its owner's Console lists it).
- Revision 9 (2026-12-27): §13.11 added (no calls through cloud tunnels, 10 minutes' pause after a 429, old tunnels refused, each said in the log).
- Revision 10 (2026-12-27): §13.12 added (a mesh relay tunnels through a local relay with an open port, never a cloud one, and federates there); §13.11 refuses only tunnels on cloud relays.
- Revision 11 (2026-12-27): §13.13 added (a tunneled relay announces itself to its home relay first; `full` mode falls back to §13.12).
- Revision 12 (2026-12-27): §13.14 added (a tunneled Node relay answers its owner's ask for its numbers through the tunnel).
- Revision 13 (2026-12-28): §0.1 relaxed for peers: an identity that lasts one run may be P-256 alone. Relays, owners and kept identities stay hybrid. Nothing on the wire changes.
- Revision 14 (2026-12-28): §13.15 added (lookups ask only local relays; a cloud relay's old room records are ignored and its peer lists reused).
