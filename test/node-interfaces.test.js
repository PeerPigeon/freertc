// spec/freertc.md §10.3 (hosts whose interfaces can't be listed) and §10.4 (a loopback-only relay).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { listInterfaces, isLoopbackHost, canListInterfaces, resetInterfacesWarningForTests } from '../src/node/interfaces.js';

const throwing = () => { throw new Error('uv_interface_addresses returned Unknown system error 1'); };

test('§10.3 listInterfaces gives [] and warns once when the host can\'t list its interfaces', () => {
  resetInterfacesWarningForTests();
  const lines = [];
  assert.deepEqual(listInterfaces({ networkInterfaces: throwing, log: (l) => lines.push(l) }), []);
  assert.deepEqual(listInterfaces({ networkInterfaces: throwing, log: (l) => lines.push(l) }), []);
  assert.equal(lines.length, 1);
  assert.equal(canListInterfaces({ networkInterfaces: throwing }), false);
  assert.equal(canListInterfaces({ networkInterfaces: () => ({}) }), true);
});

test('§10.4 loopback hosts are recognised', () => {
  for (const h of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]']) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ['0.0.0.0', '::', '192.168.1.5', 'example.com', '']) assert.equal(isLoopbackHost(h), false, h);
});

async function freePort() {
  return new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
}

// Starts scripts/node-relay.mjs (parent and child, as `freertc` runs it) with os.networkInterfaces()
// throwing, waits for /health, and returns how many times the interfaces were asked for.
async function runRelay(host, extraEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'freertc-iface-'));
  const port = await freePort();
  const calls = join(dir, 'calls');
  const env = {
    ...process.env,
    HOST: host, PORT: String(port), FREERTC_DATA_DIR: dir, IFACE_CALLS_FILE: calls,
    FREERTC_FEDERATION: 'off', FREERTC_PUNCH: 'off', FREERTC_OPEN_PORT: 'off', FREERTC_DIRECTORY_HOMES: 'off',
    ...extraEnv,
  };
  const child = spawn(process.execPath, ['--import', new URL('./fixtures/interfaces-throw.mjs', import.meta.url).pathname, 'scripts/node-relay.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  let exited = null;
  child.on('exit', (code) => { exited = code; });
  try {
    let health = null;
    for (let i = 0; i < 100 && exited === null && !health; i++) {
      await new Promise((r) => setTimeout(r, 150));
      health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    }
    await new Promise((r) => setTimeout(r, 1200)); // anything started just after /health answers
    const callCount = (await readFile(calls, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
    return { health, exited, output, callCount };
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => (exited === null ? child.once('exit', r) : r()));
    await rm(dir, { recursive: true, force: true });
  }
}

test('§10.3 a relay on all interfaces keeps running when the interfaces can\'t be listed', { timeout: 30_000 }, async () => {
  const { health, exited, output } = await runRelay('0.0.0.0', { FREERTC_DIRECT: 'off' });
  assert.equal(exited, null, `the relay exited:\n${output}`);
  assert.ok(health, `no /health answer:\n${output}`);
  assert.doesNotMatch(output, /uv_interface_addresses[\s\S]*\n\s+at /, 'a stack trace for the interface error');
});

test('§10.4 a loopback-only relay never lists interfaces and starts no direct listener', { timeout: 30_000 }, async () => {
  // FREERTC_DIRECT left at its default (on): a loopback relay must turn it off itself.
  const { health, exited, output, callCount } = await runRelay('127.0.0.1');
  assert.equal(exited, null, `the relay exited:\n${output}`);
  assert.ok(health, `no /health answer:\n${output}`);
  assert.equal(callCount, 0, `os.networkInterfaces() was called ${callCount} times:\n${output}`);
  assert.doesNotMatch(output, /\[node-relay:direct\]|\[node-relay:open-port\]/);
});
