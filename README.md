# freertc

A WebRTC signaling relay and browser client. Relays introduce peers to each other and pass their
negotiation messages; they never carry the peers' own data and keep nothing beyond short-lived
announcements and messages waiting for a peer. Messages use the
[Peer Signaling Protocol (PSP)](https://github.com/draeder/Peer-Signaling-Protocol-Specification) envelope.

The same relay code runs two ways:

- as a **Cloudflare Worker** with D1 (`src/index.js`), deployed with one click or from npm;
- as a **Node relay** on your own machine (`npx freertc dev`, or `scripts/node-relay.mjs`).

Relays find each other through a Kademlia overlay, so a peer on one relay can reach a peer on another.

## Deploy your own federated relay

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/PeerPigeon/freertc)

**This is the fastest installation path.** The button creates the Worker and D1 database in your Cloudflare account, applies every D1 migration, generates an UnSEA relay identity, installs it directly as an encrypted Worker secret, and deploys the relay to your own `<worker>.<account>.workers.dev` address. The private identity is never printed or added to the generated repository.

Immediately after deployment, the install script requests the new Worker's `/health` endpoint. The Worker derives `wss://<worker>.<account>.workers.dev/ws` from that request and joins the Kademlia overlay through its seed relays. No custom domain is required. Cloudflare lets you customize the Worker and database names before deployment.

There is no hub. Every one-click relay joins the network through the seeds in `KADEMLIA_BOOTSTRAP_URLS`, asking one at a time in random order; the seed answers with the relays closest to the newcomer's own ID, and the newcomer carries on from those. Any relay can be a seed for the next, and `/health` lists the seeds a relay was given. Each federated relay's PSP sender ID is its relay ID: the SHA-256 of its signing key, the same ID it has in the overlay and in its tunnel address (a relay without a signing key uses the SHA-256 of its domain).

See [Cloudflare's Deploy Button documentation](https://developers.cloudflare.com/workers/platform/deploy-buttons/) for details about the account and repository flow.

### Updating a relay made with the button

The button gives you your own copy of this repository, and your Worker builds from that copy. To bring the relay up to the latest release, build it again from the Cloudflare dashboard:

1. Open your Worker and go to **Deployments**.
2. Select **View build history** at the bottom of the page.
3. Open the **…** menu of the newest build and select **Retry build**.

During that build the deploy step asks npm for the latest `freertc` release. When your copy is behind, the release is deployed with your copy's `wrangler.jsonc`: your Worker's name, variables, routes and database stay as they are, and a binding the release needs and your config lacks is added for that deploy. Your relay's identity and its database are kept. Nothing in your repository is changed. The build log says which release was deployed, and `/health` on the relay reports its `version`.

- A copy you have changed (anything under `src/`, `public/` or `migrations/` that differs from the release it was made from) is deployed as it is, and the build log says so. Set the build variable `FREERTC_AUTO_UPDATE=on` (Worker **Settings** > **Build** > **Build variables and secrets**) to deploy the latest release anyway.
- Set `FREERTC_AUTO_UPDATE=off` to always deploy your copy as it is.
- This happens only in Cloudflare's builds. `npm run deploy` on your own machine deploys the files in front of you, unless `FREERTC_AUTO_UPDATE=on` is set.
- A copy that has no `scripts/self-update.mjs` was made before this existed and needs three files brought over once, which GitHub's own pages can do (**Add file** > **Upload files** in your copy): this repository's `scripts/self-update.mjs`, `scripts/deploy-cloudflare.mjs` and `scripts/project-bootstrap.mjs`. Leave your `package.json` as it is: its version is how the build knows your copy is behind. The push that upload makes starts a build.

## Install from npm (manual)

Local project install:

```bash
npm install freertc
```

Global install:

```bash
npm install -g freertc
```

When you run `npx freertc`, `wizard`, `setup`, `init`, `deploy` or `dev:cf` from your project directory,
it copies the Worker's files into that directory: the whole `src/`, `public/` and `migrations/` folders,
`scripts/d1-schema.sql`, `scripts/deploy-cloudflare.mjs`, `scripts/project-bootstrap.mjs`,
`wrangler.template.jsonc` and `wrangler.workers-dev.jsonc`. A file the project already has is never
overwritten. `npx freertc dev` copies nothing: it runs the Node relay from the package itself.

## Browser client

The package also exports the browser signaling and WebRTC client used by the demo:

```js
import { createSignalingClient } from "freertc/client";

const client = createSignalingClient({
  peerId: crypto.randomUUID(),
  networkId: "my-app",
  roomId: "pairing-room",
  signalUrl: "wss://your-relay.example/ws",
  autoConnect: false,
  onDataMessage: ({ peerId, data }) => {
    console.log("data from", peerId, data);
  },
});

client.connect();
```

Use `client.initiateConnection(peerId)` to open a WebRTC data channel and
`client.sendData(data, peerId)` to send an application payload (without `peerId`, to the first open
channel). Calling `client.disconnect()` closes signaling and peer connections.

### Relay on demand (opt-in)

By default the client keeps its relay socket open for as long as it runs: an announce every 40 s (a
third of the relay's 120 s announcement lifetime) and a ping every 25 s. The relay is for meeting the mesh, so a peer that already has a healthy mesh can let
it go:

```js
import { createSignalingClient } from "freertc/client";

const client = createSignalingClient({
  peerId: crypto.randomUUID(),
  networkId: "my-app",
  roomId: "pairing-room",
  signalUrl: "wss://your-relay.example/ws",
  autoConnect: false,
  onDataMessage: ({ peerId, data }) => {
    console.log("data from", peerId, data);
  },
  // Required for on-demand: a way to carry negotiation frames over the mesh.
  signalTransport: (envelope) => mesh.send(envelope),
  relay: { mode: "on-demand" }, // defaults: minMeshPeers 1, anchors 1
  onRelayStateChange: ({ state }) => console.log("relay", state), // up | idle | waking
});

client.connect();
```

- A peer with at least `minMeshPeers` (default 1) live data-channel neighbours withdraws from the relay and closes
  its socket once it has been releasable for `settleMs` (30 s).
- **Anchors** stay registered so a newcomer still finds a way in: the `anchors` peers (default 1) whose id
  is closest to the room, by SHA-256 on a 256-bit ring. Neighbours tell each other which peers they can
  vouch for with a small `~anchors` frame over the data channel, so each peer works out the same set,
  and an anchor that disappears is replaced as soon as its neighbours stop vouching for it.
- A released peer wakes the relay when its mesh drops below `minMeshPeers`, when it needs to signal a
  peer the mesh cannot reach, when it asks for discovery (`requestBootstrap`), or on `client.wakeRelay()`.
  It stays up for `lingerMs` (60 s) after a wake.
- `client.relayIdle` is true while the socket is released on purpose. **A host that watches for a missing
  relay acknowledgement must treat that as healthy**, or it will reopen the socket it was meant to leave
  closed.
- Without `signalTransport`, `mode: "on-demand"` is ignored, because a released relay is only safe when
  negotiation can travel by mesh.

Limits: anchors are chosen among a peer, its live neighbours and the peers they vouch for (two hops), so a
very large room has more than `anchors` of them, never fewer; a neighbour that lies can make a peer
release the relay early, and the peer wakes it again as soon as its own mesh degree drops.

## What this worker does

- Accepts WebSocket client connections at `/ws`.
- Validates [PSP](https://github.com/draeder/Peer-Signaling-Protocol-Specification) message envelopes (`psp_version`, `type`, `network`, `session_id`, `from`, `message_id`, `timestamp`).
- Supports discovery, negotiation, control, and extension message types.
- Keeps peer announcements in Cloudflare D1 (`psp_announcements`) until they expire: the announce's
  `ttl_ms`, held between 60 and 120 s (the client asks for 120 s and announces again every 40 s).
- Holds a directed signaling message for an absent peer in D1 (`psp_relay`) only until its TTL ends
  (30 s by default, 120 s at most).
- Routes across federated relays through bounded Kademlia buckets. A relay federates only with a signed relay
  identity; without one it runs standalone.
- Lists the relays it knows (itself and those verified through the overlay) at `/api/v1/relays`.
- Exposes federation peer lookup at `/api/v1/peers` and message forwarding at `/api/v1/relay`. Every forwarded
  message is signed by the relay that sends it, with the time; a relay refuses a forward that is unsigned,
  altered, more than a minute old or already seen.
- Delivers queued relay messages when peers reconnect.
- Serves its own page (the FreeRTC page in `public/`, read once at start) and nothing else: a relay never serves files from a folder.

## Network and Room scopes

The browser UI uses two distinct scopes:

- **Network** maps to the PSP envelope `network` and announce `instance_id`.
- **Room** maps to the PSP envelope `session_id`.

Peers are discoverable and relay messages are deliverable only when both Network and Room match. The relay domain is not an isolation boundary: `peer.ooo` and `decentralize.ooo` can federate peers that deliberately use the same Network and Room.

A peer can say what it is with `capabilities.role` in its announce (a short lowercase word, such as `storage`). Relays store it and list it with the peer, and list peers with a role before the rest, so a scope where many plain peers look for a few servers never cuts the servers from a list. Most peers have no role; relays without migration `0003` simply leave it out.

## Local relays

A local relay runs the same relay code under Node, on your own machine:

```bash
node scripts/node-relay.mjs
```

Installed from npm, the same relay is `npx freertc dev`. It listens on `0.0.0.0:8788` (`HOST` and
`PORT` change that). `FREERTC_FEDERATION` picks how it takes part (spec §13.9):

- `mesh` (the default): it changes nothing on your router (no UPnP). With a public address of its own
  (or one you give it, `RELAY_URL`) it federates; behind NAT it serves your network and its own rooms,
  and its peers reach the rest of their rooms through the PeerPigeon mesh. Its output and stats page say
  which, and how to change it.
- `full`: it asks the router to open its ports (UPnP or NAT-PMP) and federates once it can be reached.
  `on` and `true` mean this too.
- `off` (or `false`): local only. It federates with no one, contacts no bootstrap relay and asks the
  router for nothing.

In `full` mode, if nothing outside can reach it, it serves its own network only, stays out of
federation and says why in its output and on its stats page; there is no tunnel
through a cloud relay unless you ask for one (`FREERTC_TUNNEL=on`). Federation
runs on reachable local relays, and cloud relays only introduce: a peer that
announces on one is sent to its room's local relay (spec §13). It also links to
other local relays directly. PeerPigeon clients prefer a healthy local relay
over a cloud one. See [docs/RELAYS.md](docs/RELAYS.md) for
the design, the settings, and measured costs.

### Your relay's own name and certificate

A local relay can have its own name on your domain and a Let's Encrypt
certificate, so browsers anywhere reach it as `wss://<name>:8443/ws`. Your
FreeRTC Worker keeps the name (it holds the only DNS token); the relay asks it.
On the machine that runs the relay, in this folder, once:

```bash
npx freertc name --domain example.com
```

It logs in with wrangler (a browser window, if you are not logged in), finds your
FreeRTC Worker and the domain, and registers this relay with the Worker. The
first time for a domain it also opens Cloudflare's API token page, already
filled in for a token that can only edit DNS on that domain: click Create Token,
then Copy, and press Enter in the terminal (wrangler's login cannot make
tokens). Don't paste it: it is read from the clipboard, never shown, and the
clipboard is emptied. It is checked and stored in the Worker, never on the
machine. Restart the relay; from then on it
does the rest:

- points `<first 16 characters of its id>.example.com` at your public address,
  and again whenever that changes;
- gets a certificate from Let's Encrypt by DNS-01 (the Worker writes the
  challenge record; nothing needs to be reachable for it), renews it with 30
  days left;
- serves `wss://` and `https://` on `FREERTC_TLS_PORT` (8443) and, in `full` mode, asks the
  router to forward it (UPnP or NAT-PMP; in `mesh` mode forward it yourself);
- lists `wss://<name>:8443/ws` in the relay directory, which accepts it only if
  DNS for the name points at the relay's own address.

Settings: `FREERTC_NAMES=off` turns it off; `FREERTC_ACME_STAGING=1` uses Let's
Encrypt's staging service (test certificates); `FREERTC_NAMES_URL` points at a
Worker without running `freertc name`. A Worker with `NAMES_OPEN=1` names any
relay (a public naming service). The Worker side is `src/direct/names.js`; the
relay side `src/node/relay-name.js`; the command `scripts/name-setup.mjs`.

### Your relay in the PeerPigeon console

[console.peerpigeon.io](https://console.peerpigeon.io) lists the relays you run.
Sign in there, copy your account key from Relays → Add, and on the relay's
machine run:

```bash
npx freertc claim <account key>
```

For a FreeRTC Worker, name it instead: `npx freertc claim <account key> --worker <name>`
(it sets the Worker's `RELAY_OWNER` secret with wrangler).
`npx freertc claim --remove` undoes it.

The relay then answers `GET /api/v1/owner?nonce=<16-64 characters>` with its
owner, signed by the relay's own key for that nonce, so the console can tell the
relay names you now. A Node relay also lets its owner read `/api/v1/stats` from
anywhere, by a request the owner signs (`?at=<ms>&sig=<signature>`). The relay
keeps no accounts: nothing about the owner but the key, in
`owner.json` in its data folder. The code is in `src/relay-owner.js`.

## Kademlia relay overlay

FreeRTC uses Kademlia between federated relays—not between browser peers. Relay IDs, scope keys, and exact-peer keys are deterministic 256-bit SHA-256 values produced by UnSEA. Relay and provider records are signed with stable UnSEA P-256 identities before they are accepted or replicated.

The overlay keeps at most 20 contacts per XOR-distance bucket, performs lookups three relays at a time with a 24-query ceiling, and replicates provider records to the five closest relays. Discovery queries at most eight load-ranked providers for a Network + Room; directed signaling forwards to at most two providers for the exact destination peer. These bounds replace federation-wide fanout as the relay population grows.

Kademlia is enabled when D1 and a relay identity are present. `npm run deploy` stores the identity as the `RELAY_IDENTITY_SECRET` secret. A Worker deployed without it (the Deploy to Cloudflare button can run plain `wrangler deploy`) makes its own signing key the first time it runs, keeps it in its D1 database (one row, `psp_relay_self`: the relay's key only), and creates any tables the migrations would have, so it federates either way:

```bash
# Deploy from a cloned repository
npm run deploy

# Deploy an npm-installed project using its production environment
npx freertc deploy

# Local Cloudflare development
npm run dev:cf
```

Production deployment applies pending remote migrations, deploys the Worker, then checks for an existing relay identity. Existing identities are preserved. On the first deployment, a new UnSEA identity is held only in process memory and streamed directly to Wrangler's bulk-secret command. Local development stores its automatically generated identity in the git-ignored `.dev.vars` file and applies local migrations before starting Wrangler.

Optional routing settings remain ordinary Wrangler variables:

```jsonc
"KADEMLIA_BOOTSTRAP_URLS": "wss://peer.ooo/ws,wss://decentralize.ooo/ws",
"RELAY_CAPACITY": "10000"
```

Every bootstrap URL must point to a FreeRTC relay with Kademlia enabled. List several: a joining relay asks one at a time, in a random order, and stops at the first that answers; relays it has learned of are tried only when every seed is down. Nothing is a default hub, and a relay with no seeds simply runs standalone. `GLOBAL_RELAY_URL` is still read as one more seed for compatibility. Legacy deployments using separate `RELAY_SIGNING_PUBLIC_KEY` and `RELAY_SIGNING_PRIVATE_KEY` values continue to work during migration. `npx freertc relay:keygen` remains available only for manual identity recovery or migration.

A relay's peer ID is its node ID, the SHA-256 of its signing key; a relay without a signing key uses the SHA-256 of the domain it is deployed on (`wss://peer.ooo/ws` → `sha256("peer.ooo")`). It is derived, not configured: there is no `RELAY_PEER_ID` setting, and an old one left in a Wrangler config is ignored.

## Runtime scope

- The Cloudflare Worker runtime is `src/index.js` with Cloudflare D1 (`DB` binding).
- The Node relay is `scripts/node-relay.mjs`, on the same relay code.
- The browser demo both serve is `public/index.html` + `public/app.js`.
- To run the Node relay in Docker on your own server, see [QUICKSTART-PROD.md](QUICKSTART-PROD.md).

## Supported message types

- Discovery: `announce`, `withdraw`, `discover`, `peer_list`, `redirect`
- Negotiation: `connect_request`, `connect_accept`, `connect_reject`, `offer`, `answer`, `ice_candidate`, `ice_end`, `renegotiate`
- Control: `ping`, `pong`, `bye`, `error`, `ack`
- Extension: `ext`

## Wrangler install wizard (recommended)

Use the interactive wizard from the project directory where you want the worker files and Wrangler config to live:

```bash
npx freertc wizard
```

The default command runs full setup mode (`both`):

```bash
npx freertc
```

You can also preselect full setup mode explicitly:

```bash
npx freertc setup
```

Global install flow:

```bash
freertc wizard
freertc
```

After install, freertc prints a quick-start reminder with the exact next command.

The wizard can:

- Copy the worker runtime files into your current project when they are missing.
- Verify Wrangler CLI.
- Create `wrangler.jsonc` from `wrangler.template.jsonc` if needed.
- No domain? No problem. Press Enter at the domain prompt to deploy on a free `workers.dev` subdomain.
- Name the Worker `<project name>-<your-domain>` and the database `freertc-signal-<your-domain>` when a domain is provided.
- Create the D1 database and initialize its schema, locally for `wrangler dev` and remotely for deploy.
- Check existing Wrangler auth and only run `wrangler login` when needed.
- Optionally run `npm run dev:cf` and `npm run deploy`.

## Manual setup

### 1. Install dependencies

```bash
npm install
```

If you installed the npm package instead of cloning the repo, use `npx freertc wizard` instead of the repository scripts below.

### 2. Configure Wrangler

- If needed, copy `wrangler.template.jsonc` to `wrangler.jsonc`.
- Set your Worker name, route(s), and D1 database values.
- Ensure `d1_databases[0].binding` is `DB`.

### 3. Initialize D1 schema

Normal deploy and `dev:cf` commands perform this step automatically. The following commands are available for manual database maintenance.

Local (for `wrangler dev`):

```bash
npm run d1:init:local
```

Remote (for production):

```bash
npm run d1:init:remote
```

If your database name is not `freertc-signal`, use Wrangler directly:

```bash
wrangler d1 execute <your-db-name> --local --file scripts/d1-schema.sql
wrangler d1 execute <your-db-name> --remote --file scripts/d1-schema.sql
```

## Local development

```bash
npm run dev
```

`npm run dev` runs the Node relay (no Cloudflare or Wrangler).

Cloudflare/Wrangler runtime:

```bash
npm run dev:cf
```

The Node relay (`npm run dev`, `npm run dev:node` and `npm run dev:local` are the same)
listens on `0.0.0.0:8788` by default, so other machines on your network can
use it at `ws://<this machine's LAN address>:8788/ws`. To keep it to this machine,
or to pick another port:

```bash
HOST=127.0.0.1 PORT=8788 npm run dev:node
```

`npm run dev:cf` uses `wrangler.workers-dev.jsonc` automatically when `wrangler.jsonc` is not present. It points to `src/index.js` with generic local-development values.

Endpoints:

- WebSocket: `ws://127.0.0.1:8788/ws` (`npm run dev`)
- Health: `http://127.0.0.1:8788/health` (`npm run dev`)
- Demo UI: `http://127.0.0.1:8788/` (`npm run dev`)

Cloudflare/Wrangler endpoints (default):

- WebSocket: `ws://127.0.0.1:8787/ws` (`npm run dev:cf`)
- Health: `http://127.0.0.1:8787/health` (`npm run dev:cf`)
- Demo UI: `http://127.0.0.1:8787/` (`npm run dev:cf`)
- Relay registry: `http://127.0.0.1:8787/api/v1/relays` (`GET`)

## Deploy

```bash
npx freertc deploy
```

If you installed freertc globally:

```bash
freertc deploy
```

Repository-only scripts:

- `npm run build` bundles and validates the default JavaScript Worker without deploying it.
- `npm run deploy:raw` deploys without `--env production`.
- `npm run dev`, `dev:node` and `dev:local` run the Node relay.
- `npm run dev:cf` runs Wrangler/Cloudflare local dev.
- `npm test` runs the tests.

## Troubleshooting custom domain deploys

If your custom domain returns:

```json
{"error":"API key is missing"}
```

that error is usually from Cloudflare routing/auth config, not from this Worker runtime.

Quick checks:

1. Compare `https://<workers-subdomain>/health` and `https://<custom-domain>/health`.
2. Confirm your route/custom domain points to this Worker.
3. Review Cloudflare Access/API Shield/WAF rules on the custom hostname.
4. If deploying with `--env production`, verify that environment is the one bound to the route.

A healthy relay's `/health` answers with JSON like:

```json
{"ok":true,"version":"0.6.0","protocol_version":"1.0","peers":0,
 "relay_url":"wss://<your-relay>/ws","relay_peer_id":"…","node_id":"…","relay_kind":"…",
 "kademlia_enabled":true,"bootstrap_urls":["wss://peer.ooo/ws","…"]}
```

## Auto WebRTC two-tab test

The demo defaults to Auto WebRTC and performs real offer/answer + ICE exchange over the relay.

1. Open `http://127.0.0.1:8787/` (`npm run dev:cf`) or `http://127.0.0.1:8788/` (`npm run dev`) in two tabs.
2. Set both tabs to the same **Network** and **Room**.
3. Each tab has its own peer ID, the hash of a key it made (New Peer ID makes another). Set a tab's `to` to
   the other tab's peer ID, or leave `to` empty for auto-discovery.
4. Connect both sockets and click Start Auto Handshake in both tabs.
5. When DataChannel is open, send chat messages.

## Minimal client expectations

- A peer ID is a hash of the peer's own key (`createPeerIdentity()` and `peerIdOf()` in `freertc/client`,
  `src/peer-identity.js`): a P-256 key pair the peer makes and keeps. Nothing is registered anywhere.
- Send `announce` first. A relay answers an unproven peer with `ext` `{ action: 'peer_challenge', nonce }`;
  send the announce again with `body.proof`, a signature over that nonce and the peer ID. Until then the relay
  takes nothing from the socket, and afterwards only messages from the IDs it proved.
- Sign what you send other peers (`offer`, `answer`, `ice_candidate`, `ice_end`, `renegotiate`, `bye`,
  `connect_*`, relayed-link `ext` frames): `from_key` and `sig`. Drop such a message that is not signed by
  the peer its `from` names, whoever carried it (a relay, or a mesh neighbour).
- A peer that names its mesh neighbours to its relay (`ext` `members`) passes each neighbour's own presence
  token; the relay names only those.
- While the network moves over, relays run with `IDENTITY_MODE=transition` (the default) and clients with
  `identityMode: 'transition'`: an older client that cannot prove or sign is still taken, but a peer that
  has proven its ID (on a relay) or signed (to a peer) is never spoken for by anyone else. Set
  `IDENTITY_MODE=required` (a Wrangler var, or the Node relay's environment) and `identityMode: 'required'`
  once every client signs: then nothing unproven or unsigned is taken, and relays take only signed forwards.
- Set announce `body.instance_id` to the same value as `network`.
- Include the Room as `session_id` on every message.
- Include `to` for directed messages.
- Use periodic `announce` to refresh presence TTL and receive queued relay messages.
- Use `ping` for liveness (`pong`) and keepalive.

## Notes

- TTL is enforced using `timestamp + ttl_ms` (default 30 seconds, max 120 seconds).
- Malformed envelopes produce [PSP](https://github.com/draeder/Peer-Signaling-Protocol-Specification) `error` responses.
