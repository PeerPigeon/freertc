// spec §13, end to end on this machine: a relay playing a cloud relay (RELAY_KIND=cloud) and a local
// relay, both Node, on 127.0.0.1 only. Peers that announce on the cloud relay are moved to the local one
// and find each other there; the cloud relay keeps none of them. Nothing leaves this machine.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';

import { createSignalingClient } from '../src/client.js';
import { createPeerIdentity } from '../src/peer-identity.js';

const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const wait = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

async function startRelay(kind, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), `frt-${kind}-`));
  const port = await freePort();
  const child = spawn(process.execPath, ['scripts/node-relay.mjs'], {
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port), FREERTC_DATA_DIR: dir, RELAY_KIND: kind,
      FREERTC_PUBLIC: 'false', FREERTC_PUNCH: 'off', FREERTC_DIRECT: 'off', FREERTC_TUNNEL: 'off',
      FREERTC_LAN: 'off', FREERTC_LINKS: 'off', KADEMLIA_BOOTSTRAP_URLS: '',
      // No relay found in the real DNS directory to be reached through (§13.12): tests reach no real relay.
      FREERTC_DIRECTORY_HOMES: 'off', ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const base = `http://127.0.0.1:${port}`;
  assert.ok(await wait(() => fetch(`${base}/health`).then((r) => r.ok).catch(() => false), 15000), `${kind} relay up`);
  return {
    url: `ws://127.0.0.1:${port}/ws`, base, output: () => output,
    peers: async (network, room) => (await (await fetch(`${base}/api/v1/peers?network=${network}&room=${room}`)).json()).peers ?? [],
    async stop() { const gone = new Promise((r) => child.once('exit', r)); child.kill('SIGTERM'); await gone; await rm(dir, { recursive: true, force: true, maxRetries: 5 }); },
  };
}

async function peer(signalUrl, network, room) {
  const logs = [];
  let registeredAt = null;
  const identity = await createPeerIdentity();
  const client = createSignalingClient({
    identity, networkId: network, roomId: room, signalUrl,
    onLog: (m) => logs.push(String(m)),
    onRegistered: () => { registeredAt = Date.now(); },
  });
  return { client, logs, registered: () => registeredAt !== null };
}

test('§13.3 §13.4 peers that announce on a cloud relay are moved to the local relay and meet there', { timeout: 90_000 }, async () => {
  const local = await startRelay('local');
  const cloud = await startRelay('cloud', { KADEMLIA_BOOTSTRAP_URLS: local.url }).catch(async (e) => { await local.stop(); throw e; });
  const network = 'local-first-test';
  const room = `room-${Date.now()}`;
  let a, b;
  try {
    a = await peer(cloud.url, network, room);
    b = await peer(cloud.url, network, room);
    const moved = (p) => p.logs.some((l) => l.includes(`relay_move: this relay introduces only; moving to ${local.url}`));
    assert.ok(await wait(() => moved(a) && moved(b), 30000), `both told to move\nA: ${a.logs.slice(-6).join('\n')}\ncloud: ${cloud.output().slice(-1500)}`);
    assert.ok(await wait(async () => (await local.peers(network, room)).length >= 2, 30000), 'both registered on the local relay');
    assert.equal((await cloud.peers(network, room)).length, 0, 'the cloud relay keeps none of them');
  } finally {
    a?.client.disconnect?.(); b?.client.disconnect?.();
    await cloud.stop(); await local.stop();
  }
});

test('§13.3 a peer that can\'t reach the local relay comes back with stay and is served by the cloud relay', { timeout: 150_000 }, async () => {
  // The "local relay" the cloud relay knows is up for the overlay but refuses peers' sockets: it's gone
  // by the time the peer gets there (stopped right after the cloud relay learned it).
  const local = await startRelay('local');
  const cloud = await startRelay('cloud', { KADEMLIA_BOOTSTRAP_URLS: local.url }).catch(async (e) => { await local.stop(); throw e; });
  const network = 'local-first-stay';
  const room = `room-${Date.now()}`;
  let p, localStopped = false;
  try {
    // Let the cloud relay learn the local relay (its first introduction looks it up), then stop the local relay.
    const scout = await peer(cloud.url, network, room);
    await wait(() => scout.logs.some((l) => l.includes('relay_move')), 45000);
    scout.client.disconnect?.();
    await local.stop(); localStopped = true;
    p = await peer(cloud.url, network, `${room}-2`);
    assert.ok(await wait(() => p.logs.some((l) => l.includes('back to') && l.includes('staying there')), 60000), `came back\n${p.logs.slice(-8).join('\n')}`);
    assert.ok(await wait(async () => (await cloud.peers(network, `${room}-2`)).length >= 1, 20000), 'served by the cloud relay');
    assert.ok(!p.logs.slice(p.logs.findIndex((l) => l.includes('staying there')) + 1).some((l) => l.includes('relay_move: this relay')), 'not told to move again');
  } finally {
    p?.client.disconnect?.();
    await cloud.stop();
    if (!localStopped) await local.stop();
  }
});

test('§13.1 §13.8 a local relay nothing outside can reach stays out of federation, opens no tunnel, and says why', { timeout: 90_000 }, async () => {
  // A public relay on a loopback address with no router to open its port, in full mode (§13.9: the one
  // that asks the router). Its bootstrap is a name that doesn't exist, so nothing here reaches a real relay.
  const r = await startRelay('local', { HOST: '0.0.0.0', FREERTC_PUBLIC: 'true', FREERTC_TUNNEL: '', FREERTC_FEDERATION: 'full', KADEMLIA_BOOTSTRAP_URLS: 'wss://nobody.invalid/ws' });
  try {
    assert.ok(await wait(() => /NOT REACHABLE/.test(r.output()), 60_000), `says it isn't reachable\n${r.output().slice(-1200)}`);
    assert.doesNotMatch(r.output(), /\[node-relay:tunnel\]|joining federation as/, 'no tunnel, not federated');
    const stats = await (await fetch(`${r.base}/api/v1/stats`)).json();
    assert.match(String(stats.federation?.federation ?? JSON.stringify(stats)), /not reachable from the internet/, 'the stats page says so');
  } finally {
    await r.stop();
  }
});
