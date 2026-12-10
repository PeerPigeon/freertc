# AGENTS.md: freertc

freertc is the relay and the signaling client: a Cloudflare Worker (with D1) and a Node relay, both
implementing the Peer Signaling Protocol, federated with each other, plus the browser client that
PeerPigeon uses to find peers and set up WebRTC connections.

## The spec

**Normative: the Peer Signaling Protocol (PSP)**, https://github.com/draeder/peer-signaling-protocol-specification,
version 1.0, revision 4 (which added sealed bodies, §19.13). It covers identity (§5), envelopes (§6–7), discovery (§9), sessions and
negotiation (§10–12), control (§13) and, from revision 2, mesh-carried signaling, relay on demand,
anchors, relay federation, relay identity, tunnels, punched connections and relay links (§19).

`spec/freertc.md` (revision 1) covers what PSP leaves to implementations, citing PSP sections: peer
and relay identity, signed signaling, what a relay keeps and for how long (introductions only),
federation, owners, limits, the HTTP endpoints, the client's local controls (`pauseSignaling` /
`resumeSignaling`, which add nothing to the wire) and private addresses. Its §0 lists where the code
does not yet meet post-quantum; `test/spec-conformance.test.js` holds its formats, and its last section
maps every section to its tests.

## Rules specific to freertc

- **A relay only introduces.** It keeps presence and routing state for as long as a peer is there,
  and nothing after. No accounts, no messages, no files, no identities file. If a change would make
  a relay remember something, it's the wrong change.
- **Never put a private IP address on the wire to anyone but the peer it belongs to**, and never in
  `/stats` or logs that others can read.
- **Peers MUST keep working when a relay goes away.** Established connections don't depend on the
  relay; changes to the client must keep that true (tests: pause the relay and check links stay).
- **Cost matters:** the Worker is billed per request and duration. No timers that poll, no work per
  message that isn't needed; push on change.
- **A PSP change goes to the PSP repo first** (a new revision there), then here. Extensions that
  aren't PSP use the extension messages (§8, Extension) and are written up in `spec/freertc.md`.
- Branches: work on `dev`; `main` is what is published and deployed, and `dev` is merged into it.

## Commands

- `npm test`: `node --test test/*.test.js` (relay, client, federation).
- `npm run test:client:no-webcrypto`: the client without WebCrypto.
- `npm run build`: Worker dry run (`wrangler deploy --dry-run`); nothing is deployed from here.
- Local relay for other repos' tests:
  `HOST=127.0.0.1 PORT=18812 FREERTC_DATA_DIR=<tmp> FREERTC_FEDERATION=off FREERTC_PUNCH=off node scripts/node-relay.mjs`

## Used by

PeerPigeon (through `freertc-client-adapter.ts`), PigeonStack (the Node relay), the public relays.
## How work is done here: the spec comes first

The spec in `spec/` is the contract. The code implements it, and the tests prove it.

1. **Read the spec section** that covers what you are changing before touching code. If none
   covers it, the change starts with a new section.
2. **A change to behaviour that other implementations or other repos can see** (a wire format, a
   field, a signature input, a default that peers rely on, an error answer) changes the spec in the
   same pull request. Spec first, code second, in that order of commits.
3. **Normative words** follow RFC 2119: MUST, MUST NOT, SHOULD, SHOULD NOT, MAY. Use them only for
   what a conforming implementation is held to. Explanation goes in non-normative notes.
4. **Every MUST has a test** that names its section, e.g. `test('§6.2 a record without a signature is refused', …)`.
   A MUST with no test is a bug in the tests.
5. **Section numbers are stable.** Don't renumber; add new sections at the end of their chapter and
   mark withdrawn ones `Withdrawn in revision N`.
6. **Revisions are additive.** Each spec has a revision number and a changelog at its top. A change
   that an older peer would reject or misread is a breaking change: it needs a new major version of
   the format (its version field), a transition period where both are accepted, and a note in the
   changelog saying when the old one stops being accepted.
7. **When code and spec disagree,** don't silently pick one. Say which is wrong in the pull request
   and fix that one, with a test.
8. **Don't guess.** Check the spec, the code and the tests; run the code to see what it does. If
   something is still unclear, ask rather than assume.

## Rules that hold across every PeerPigeon repo

- **Relays introduce peers and nothing more.** A relay MUST NOT store application data, accounts,
  messages or files, and MUST NOT reveal a peer's private IP address. No TURN server.
- **No polling.** Changes are pushed when they happen (events, server push), never fetched on a timer
  to find out whether something changed.
- **Post-quantum is required, not optional.** New key pairs and accounts carry post-quantum keys
  (ML-DSA-65, ML-KEM-768); new signatures are hybrid and new sealed messages use the hybrid format.
  Classic-only (P-256 alone) formats are read, so old data keeps working, and never written for new data.
  See UnSea's spec, §0.
- **Storage servers hold ciphertext and hashes** wherever the data is private; they can't read it.
- **Signatures are checked by whoever receives the data**, never trusted because of where it came from.
- **Tests never reach public relays or storage servers.** Run a local relay and storage server on
  127.0.0.1 (see Testing). Never load-test or soak the public relays.
- **Commits** are authored by the maintainer (Daniel Raeder). Don't re-author commits, and don't set an
  AI as author or committer. Commit messages say what changed and why, in plain words.
- **`main` publishes to npm** (release.yml). Don't push to `main` without the maintainer's go-ahead;
  public repos follow the maintainer's push hours.

## Before you finish

- [ ] The spec section is updated (or a new one added), with its revision and changelog bumped if the
      behaviour others see changed.
- [ ] Every new or changed MUST has a test naming its section, and the whole suite passes.
- [ ] Nothing reached a public relay or storage server while testing.
- [ ] The README still matches (examples, options, defaults).
- [ ] Repos that depend on this one are named in the pull request, with what they need to change.
