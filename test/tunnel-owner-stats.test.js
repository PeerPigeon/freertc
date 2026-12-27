// spec §13.14, end to end on this machine: a Node relay reached through another's tunnel answers its owner's
// signed ask for its numbers at its tunnel address, as at its own. Both relays on 127.0.0.1; nothing leaves it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { generateRandomPair, signMessage } from 'unsea';

import { ownerStatsText } from '../src/relay-owner.js';

const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const wait = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 200)); } return false; };

async function startRelay(name, extra) {
  const dir = await mkdtemp(join(tmpdir(), `frt-${name}-`));
  const port = await freePort();
  const child = spawn(process.execPath, ['scripts/node-relay.mjs'], {
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port), FREERTC_DATA_DIR: dir,
      FREERTC_PUNCH: 'off', FREERTC_DIRECT: 'off', FREERTC_LAN: 'off', FREERTC_LINKS: 'off', FREERTC_NAMES: 'off',
      FREERTC_OPEN_PORT: 'off', FREERTC_DIRECTORY_HOMES: 'off', KADEMLIA_BOOTSTRAP_URLS: '', ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const base = `http://127.0.0.1:${port}`;
  assert.ok(await wait(() => fetch(`${base}/health`).then((r) => r.ok).catch(() => false), 20_000), `${name} up\n${output.slice(-800)}`);
  return {
    base, port, output: () => output,
    health: () => fetch(`${base}/health`).then((r) => r.json()),
    async stop() { const gone = new Promise((r) => child.once('exit', r)); child.kill('SIGTERM'); await gone; await rm(dir, { recursive: true, force: true, maxRetries: 5 }); },
  };
}

test('§13.14 a relay reached through a tunnel answers its owner\'s ask for its numbers there', { timeout: 120_000 }, async () => {
  const owner = await generateRandomPair();
  const home = await startRelay('home', { FREERTC_PUBLIC: 'false', FREERTC_FEDERATION: 'off', FREERTC_TUNNEL: 'off' });
  let behind = null;
  try {
    behind = await startRelay('behind', {
      FREERTC_PUBLIC: 'true', FREERTC_FEDERATION: 'full', FREERTC_TUNNEL: 'on',
      FREERTC_TUNNEL_HOMES: `ws://127.0.0.1:${home.port}/ws`, FREERTC_OWNER: owner.pub,
    });
    // Its address becomes the home's tunnel address.
    let tunnelUrl = '';
    assert.ok(await wait(async () => { tunnelUrl = (await behind.health()).relay_url ?? ''; return /\/t\/[0-9a-f]{64}\/ws$/.test(tunnelUrl); }, 60_000),
      `reached through the home's tunnel\n${behind.output().slice(-1500)}`);
    const nodeId = (await behind.health()).node_id;
    const tunnelBase = `http://127.0.0.1:${home.port}${new URL(tunnelUrl).pathname.replace(/\/ws$/, '')}`;
    const at = Date.now();
    const sig = await signMessage(ownerStatsText(nodeId, at), owner.priv);
    // Through the tunnel: its numbers, as at its own address.
    const through = await fetch(`${tunnelBase}/api/v1/stats?at=${at}&sig=${encodeURIComponent(sig)}`);
    assert.equal(through.status, 200, await through.clone().text());
    const numbers = await through.json();
    assert.equal(numbers.ok, true);
    assert.equal(typeof numbers.uptimeSeconds, 'number');
    assert.equal(through.headers.get('access-control-allow-origin'), '*');
    // Someone else's signature: not answered with the numbers.
    const stranger = await generateRandomPair();
    const theirs = await signMessage(ownerStatsText(nodeId, at), stranger.priv);
    const refused = await fetch(`${tunnelBase}/api/v1/stats?at=${at}&sig=${encodeURIComponent(theirs)}`);
    assert.notEqual(refused.status, 200);
  } finally {
    await behind?.stop();
    await home.stop();
  }
});
