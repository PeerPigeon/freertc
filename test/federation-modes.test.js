// spec §13.9: FREERTC_FEDERATION is mesh (the default), full (UPnP) or off (local only). The relays run
// on this machine; the bootstrap relay is a stand-in on 127.0.0.1 that counts every request it gets, and
// nothing leaves this machine except, in full mode only, the router question that mode is for.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';

import { federationMode } from '../src/node/federation-mode.js';

const freePort = () => new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const wait = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };

test('§13.9 the mode: mesh by default and for anything unknown, full and off with their old names', () => {
  assert.equal(federationMode({}).mode, 'mesh');
  assert.equal(federationMode({ FREERTC_FEDERATION: '' }).mode, 'mesh');
  assert.equal(federationMode({ FREERTC_FEDERATION: 'mesh' }).mode, 'mesh');
  for (const v of ['full', 'on', 'true', '1', 'yes', 'FULL']) assert.equal(federationMode({ FREERTC_FEDERATION: v }).mode, 'full', v);
  for (const v of ['off', 'false', '0', 'no']) assert.equal(federationMode({ FREERTC_FEDERATION: v }).mode, 'off', v);
  const odd = federationMode({ FREERTC_FEDERATION: 'sometimes' });
  assert.equal(odd.mode, 'mesh');
  assert.equal(odd.unknown, true);
});

/** A relay as a home user runs it: public, on all addresses (so its own address is a private one). */
async function startRelay(federation, bootstrapUrl) {
  const dir = await mkdtemp(join(tmpdir(), 'frt-mode-'));
  const port = await freePort();
  const env = {
    ...process.env, HOST: '0.0.0.0', PORT: String(port), FREERTC_DATA_DIR: dir, FREERTC_PUBLIC: 'true',
    FREERTC_PUNCH: 'off', FREERTC_DIRECT: 'off', FREERTC_LAN: 'off', FREERTC_LINKS: 'off', FREERTC_NAMES: 'off',
    KADEMLIA_BOOTSTRAP_URLS: bootstrapUrl, FREERTC_DIRECTORY_HOMES: 'off',
  };
  delete env.FREERTC_FEDERATION;
  delete env.FREERTC_TUNNEL;
  if (federation !== undefined) env.FREERTC_FEDERATION = federation;
  const child = spawn(process.execPath, ['scripts/node-relay.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const base = `http://127.0.0.1:${port}`;
  assert.ok(await wait(() => fetch(`${base}/health`).then((r) => r.ok).catch(() => false), 15000), 'relay up');
  return {
    output: () => output,
    federation: async () => (await (await fetch(`${base}/api/v1/stats`)).json()).federation?.federation ?? '',
    async stop() { const gone = new Promise((r) => child.once('exit', r)); child.kill('SIGTERM'); await gone; await rm(dir, { recursive: true, force: true, maxRetries: 5 }); },
  };
}

/** A stand-in bootstrap relay: answers nothing useful, counts what it is asked. */
async function countingBootstrap() {
  let hits = 0;
  const server = createHttpServer((req, res) => { hits += 1; res.writeHead(503); res.end(); });
  server.on('upgrade', (req, socket) => { hits += 1; socket.destroy(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `ws://127.0.0.1:${server.address().port}/ws`, hits: () => hits, close: () => new Promise((r) => server.close(r)) };
}

const ROUTER = /asking the router|UPnP or NAT-PMP to open|router to forward/i;

test('§13.9 mesh (the default): no router question, no tunnel, told plainly; full asks the router', { timeout: 90_000 }, async () => {
  const boot = await countingBootstrap();
  const mesh = await startRelay(undefined, boot.url);
  try {
    await new Promise((r) => setTimeout(r, 3000));
    const note = await mesh.federation();
    assert.match(note, /^mesh: /, `the stats say mesh: ${note}`);
    assert.match(note, /FREERTC_FEDERATION=full/, 'how to change it is said');
    assert.doesNotMatch(mesh.output(), ROUTER, 'the router was not asked');
    assert.doesNotMatch(mesh.output(), /tunnel through|through a tunnel/i, 'no tunnel');
  } finally { await mesh.stop(); }
  // A public relay federates only through a public bootstrap: one that can't resolve, so nothing is reached.
  const full = await startRelay('full', 'wss://nobody.invalid/ws');
  try {
    assert.ok(await wait(async () => ROUTER.test(full.output()) || ROUTER.test(await full.federation()), 15000), `full asks the router:\n${full.output()}`);
  } finally { await full.stop(); await boot.close(); }
});

test('§13.9 an unknown mode is taken as mesh, and the operator is told', { timeout: 60_000 }, async () => {
  const boot = await countingBootstrap();
  const relay = await startRelay('sometimes', boot.url);
  try {
    const note = await relay.federation();
    assert.match(note, /^mesh: .*sometimes is not a mode/, note);
  } finally { await relay.stop(); await boot.close(); }
});

test('§13.9 off: local only, no bootstrap relay contacted, no router question', { timeout: 60_000 }, async () => {
  const boot = await countingBootstrap();
  const relay = await startRelay('off', boot.url);
  try {
    await new Promise((r) => setTimeout(r, 4000));
    assert.match(await relay.federation(), /^off: local only/);
    assert.equal(boot.hits(), 0, 'the bootstrap relay was never contacted');
    assert.doesNotMatch(relay.output(), ROUTER, 'the router was not asked');
  } finally { await relay.stop(); await boot.close(); }
});
