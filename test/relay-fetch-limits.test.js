// freertc spec §13.11: a relay reached only through a cloud tunnel is not called, a relay that answers
// 429 is not called again for 10 minutes, and the log says why each time; a tunnel home refuses old tunnels.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { relayFetch, setRelayFetchNotice, resetRelayFetch } from '../src/relay-fetch.js';

const serve = async (status) => {
  let hits = 0;
  const srv = createServer((req, res) => { hits += 1; res.statusCode = status; res.end('{}'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, hits: () => hits, close: () => new Promise((r) => srv.close(r)) };
};

test('§13.11 a relay reached only through a cloud tunnel is not called, and the log says why once', async () => {
  resetRelayFetch();
  const said = []; setRelayFetchNotice((l) => said.push(l));
  const s = await serve(200);
  try {
    // A cloud relay's tunnel: refused before anything is sent (so no request reaches peer.ooo here).
    const url = `https://peer.ooo/t/${'d6'.repeat(32)}/api/v1/relay`;
    const a = await relayFetch(url, { method: 'POST', body: '{}' });
    const b = await relayFetch(url, { method: 'POST', body: '{}' });
    assert.equal(a.status, 410); assert.equal(b.status, 410);
    assert.equal(s.hits(), 0, 'nothing sent');
    assert.equal(said.length, 1);
    assert.match(said[0], /not federating with relay d6d6d6d6: it is reached only through peer\.ooo's tunnel/);
    assert.equal((await relayFetch(`${s.base}/api/v1/relay`, { method: 'POST', body: '{}' })).status, 200, 'other relays still called');
  } finally { await s.close(); }
});

test('§13.11 a relay that answers 429 is paused for 10 minutes, and the log says it is the Cloudflare daily limit', async () => {
  resetRelayFetch();
  const said = []; setRelayFetchNotice((l) => said.push(l));
  const s = await serve(429);
  try {
    assert.equal((await relayFetch(`${s.base}/api/v1/kad/find`)).status, 429);
    assert.equal((await relayFetch(`${s.base}/api/v1/relay`, { method: 'POST' })).status, 429);
    assert.equal(s.hits(), 1, 'the second call was not sent');
    assert.equal(said.length, 1);
    assert.match(said[0], /paused for 10 minutes: it answered 429 .*daily request limit, Error 1027/);
  } finally { await s.close(); }
});

test('§13.11 a tunnel home refuses a connect without tunnel version 2', async () => {
  const { RelayTunnel } = await import('../src/tunnel/home.js');
  const home = new RelayTunnel({ acceptWebSocket() {}, getWebSockets: () => [] }, {});
  const id = 'ab'.repeat(32);
  const old = await home.fetch(new Request(`https://relay.example.com/t/${id}/connect`, { headers: { Upgrade: 'websocket' } }));
  assert.equal(old.status, 426);
  assert.match((await old.json()).error, /too old to tunnel/);
});

test('§13.12 a tunnel on a local relay (not a cloud one) is called as usual', async () => {
  resetRelayFetch();
  const s = await serve(200);
  try {
    assert.equal((await relayFetch(`${s.base}/t/${'ab'.repeat(32)}/api/v1/owner?nonce=x`)).status, 200);
    assert.equal(s.hits(), 1);
  } finally { await s.close(); }
});

test('§13.11 workers.dev hosts are cloud relays', async () => {
  const { isCloudRelayUrl } = await import('../src/relay-fetch.js');
  assert.equal(isCloudRelayUrl('wss://freertc-worker-dev.example.workers.dev/ws'), true);
  assert.equal(isCloudRelayUrl('wss://peer.ooo/ws'), true);
  assert.equal(isCloudRelayUrl('wss://abc.decentralize.ooo:8443/ws'), false);
});
