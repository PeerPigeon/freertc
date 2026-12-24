# freertc

**Revision 5** (2026-12-24). Normative. Section numbers are stable: a later revision adds sections or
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

§0.1 Every signature a peer or relay makes (§2–§6) MUST be an UnSea hybrid signature
(`pq1.<ecdsa>.<mldsa>`, ML-DSA-65), verified against both halves; the identity it names MUST carry both
keys.

§0.2 A link between relays MUST be encrypted with keys agreed by ECDH P-256 and ML-KEM-768 together
(`src/node/link-crypto.js`).

§0.3 Classic signatures MAY be read from older peers and relays while §2.4's `transition` lasts, and
MUST NOT be made for anything new.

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

- Peer identities are P-256 alone: `createPeerIdentity` makes `generateRandomPair({ postQuantum: false })`,
  and the peer id (§2.1) names that key only. Proofs, signed signaling and presence tokens are ECDSA.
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
leaves the form open; this is freertc's). (Revision 1; §0.1 changes what it names.)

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
| §4.2, §4.3, §4.4, §9.1 | not yet: added with the next relay change |
| §0 | not yet: added with the hybrid identity change |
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

## §13 Federation through a hub

*Note:* revision 4's federation (§5) made every relay pay for every other: a discover asked every relay
in the directory for its peers (an HTTP request each), a message to a peer on another relay was an HTTP
POST to each relay serving the room, rooms were found by Kademlia lookups, and relays heartbeat each
other every 10 minutes. On Cloudflare's free plan that took every cloud relay past its daily request
limit (error 1027, Dec 24, 2026), and more than half of the requests were on relays with almost no
users. With a hub, relays federate through one relay that keeps a link to each of them, and say only
what changed. Asked for by the maintainer, Dec 24, 2026.

§13.1 **The hub** is a relay run with `FREERTC_HUB=on` and a public address (an open port, §10). It is
the bootstrap for the other relays' federation (`KADEMLIA_BOOTSTRAP_URLS`). A relay that federates
through a hub (a **member**) names the hubs it accepts by their node ids (`HUB_NODE_IDS`, §5.1), in order
of preference, and MUST NOT accept a hub link from any other relay.

§13.2 **The link.** The hub opens one WebSocket to each member, at `/api/v1/hub`, and both ends prove who
they are as on a relay link (§5.5, `freertc-link-pq`, hybrid, encrypted end to end). The hub dials, the
member answers, so a member on Workers holds the link in a Durable Object that can sleep between
messages. A member MUST answer the hub's keep-alive (`{ t: 'ping' }`) without waking (Workers: the
platform's automatic WebSocket response), so a quiet link costs nothing. The hub learns its members from
its own setting (`FREERTC_HUB_MEMBERS`, their URLs) and from relays that ask to join (§13.9).

§13.3 **Rooms.** A member MUST tell the hub when a room on it gains its first peer
(`{ t: 'room', scope, up: true }`) and when it loses its last (`up: false`), `scope` the room's routing
key (§5.2), never its name. It MUST NOT send room state on a timer. On a new link it sends every room it
serves, once. The hub keeps, for each scope, the relays serving it (itself included); it keeps nothing
else about a room.

§13.4 **Peers in another relay's room.** When a peer on a member discovers (PSP) and the hub has said
the room is served elsewhere too (§13.5), the member asks the hub once (`{ t: 'peers', id, scope }`);
the hub asks each other relay serving the scope over its link and answers with their peers (`{ t:
'peers', id, peers: [...] }`, each with the relay's node id), by the deadline of §11.1. A member MUST NOT
ask other relays itself while its hub link is up. §11.1 and §11.2 hold as before.

§13.5 **Shared rooms.** The hub MUST tell every relay serving a scope when a second relay starts
serving it (`{ t: 'shared', scope, on: true }`) and when only one is left (`on: false`). A member asks the
hub (§13.4) only for a shared room; for any other room its own peers are the whole list, and it asks
nobody.

§13.6 **Signaling across relays.** A message for a peer on another relay goes over the hub link
(`{ t: 'fwd', to_relay, message }`, signed as §5.5); the hub passes it on over the other relay's link,
or delivers it itself when the peer is its own. A member MUST NOT send it by HTTP to other relays while
its hub link is up. Where the peer is not known, the hub sends it only to the relays serving the room.

§13.7 **A relay leaves.** When a link closes, the hub drops that relay's rooms at once and tells the
relays that shared a room with it (§13.5). Nothing waits for a timeout.

§13.8 **No timers.** While its hub link is up, a member MUST NOT heartbeat, republish records on a timer,
or run Kademlia lookups for rooms or peers; the only messages are those of §13.3 to §13.7, each sent
because something happened.

§13.9 **Joining.** A relay that is not yet a member asks the hub to dial it
(`POST /api/v1/hub/join`, signed with its relay key); the hub dials it only if its node id is in the
hub's member list or it is a relay of the same owner (§6). A local relay with no open port reaches the
hub through its tunnel home as today (§5.5).

§13.10 **When the hub is down.** A member whose hub link is down (none of its hubs has dialled it in the
last minute, or the link closed) federates as revision 4 did (§5) until a hub link is up again, and then
stops (§13.8).

§13.11 **What the hub learns.** Scopes (hashes), peer ids, relay node ids and the sealed signaling it
passes on (§12): nothing a relay serving the room doesn't learn already. It keeps none of it after a
link closes, and stores nothing (§4).

### Revisions
- Revision 2 (2026-12-13): §11 added.
- Revision 5 (2026-12-24): §13 added (federation through a hub).
- Revision 3 (2026-12-14): §10.2 added (a NAT64 twin of each public IPv4 candidate, for IPv6-only networks).
- Revision 4 (2026-12-17): §10.3 (hosts whose interfaces can't be listed) and §10.4 (a loopback-only relay) added.
