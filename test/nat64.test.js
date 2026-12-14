// spec §10.2: a NAT64 twin of each public IPv4 candidate of the other side (for IPv6-only networks).
import test from 'node:test';
import assert from 'node:assert/strict';
import { isPublicIPv4, nat64Address, nat64TwinLine, nat64TwinCandidate, addNat64Twins } from '../src/nat64.js';
import { directAnswerSdp } from '../src/direct/common.js';

test('§10.2 a public IPv4 address maps under 64:ff9b::/96', () => {
  assert.equal(nat64Address('67.52.200.58'), '64:ff9b::4334:c83a');
  assert.equal(nat64Address('192.0.2.33'), '64:ff9b::c000:221'); // RFC 6052's own example
});

test('§10.2 addresses that are not public get no twin', () => {
  for (const a of ['10.0.0.1', '172.16.5.4', '192.168.50.184', '127.0.0.1', '169.254.1.1', '100.64.0.1', '192.0.0.4', '0.0.0.0', '224.0.0.1', 'fd4e::1', '2600::1', 'x.local', '']) {
    assert.equal(isPublicIPv4(a), false, a);
    assert.equal(nat64Address(a), null, a);
  }
  assert.equal(nat64TwinLine('candidate:1 1 UDP 2122260223 192.168.50.184 9443 typ host'), null);
  assert.equal(nat64TwinLine('candidate:1 1 TCP 2122260223 67.52.200.58 9443 typ host tcptype passive'), null, 'UDP only');
  assert.equal(nat64TwinLine('candidate:1 1 UDP 2122260223 2600:1008::1 9443 typ host'), null, 'not for IPv6');
});

test('§10.2 the twin keeps port and type, with its own foundation and a lower priority', () => {
  const line = 'candidate:842163049 1 udp 1677729535 67.52.200.58 9457 typ srflx raddr 192.168.50.184 rport 9457 generation 0';
  const twin = nat64TwinLine(line);
  assert.equal(twin, 'candidate:6842163049 1 udp 838864767 64:ff9b::4334:c83a 9457 typ srflx raddr 192.168.50.184 rport 9457 generation 0');
  assert.equal(nat64TwinLine(`a=${line}`), `a=${twin}`);
  assert.deepEqual(nat64TwinCandidate({ candidate: line, sdpMid: '0', sdpMLineIndex: 0 }), { candidate: twin, sdpMid: '0', sdpMLineIndex: 0 });
});

test('§10.2 twins of every public candidate in a description are added to the connection', async () => {
  const added = [];
  const pc = { addIceCandidate: async (c) => { added.push(c.candidate); } };
  const sdp = [
    'v=0',
    'a=candidate:1 1 UDP 2122260223 192.168.50.184 9460 typ host',
    'a=candidate:2 1 UDP 2122260222 67.52.200.58 9460 typ host',
    'a=candidate:3 1 UDP 1677729535 67.52.200.58 9461 typ srflx raddr 0.0.0.0 rport 0',
    '',
  ].join('\r\n');
  await addNat64Twins(pc, sdp);
  assert.deepEqual(added, [
    'candidate:62 1 UDP 1061130111 64:ff9b::4334:c83a 9460 typ host',
    'candidate:63 1 UDP 838864767 64:ff9b::4334:c83a 9461 typ srflx raddr 0.0.0.0 rport 0',
  ]);
});

test('§10.2 a relay\'s direct link offers its public address under the prefix too, never a private one', () => {
  const sdp = directAnswerSdp({ host: '67.52.200.58', port: 9443, fingerprint: 'ab'.repeat(32), family: 4 }, 'abcdefghijklmnopqrstuvwxyz', ['192.168.50.184:9443']);
  assert.match(sdp, /a=candidate:\d+ 1 UDP \d+ 64:ff9b::4334:c83a 9443 typ host/);
  assert.doesNotMatch(sdp, /64:ff9b::c0a8/, 'no twin of a private address');
  const lan = directAnswerSdp({ host: '192.168.50.184', port: 9443, fingerprint: 'ab'.repeat(32), family: 4 }, 'abcdefghijklmnopqrstuvwxyz');
  assert.doesNotMatch(lan, /64:ff9b/);
});

test('§10.2 the client adds a twin wherever it adds the other side\'s candidates', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../src/client.js', import.meta.url), 'utf8');
  // Every addIceCandidate of the other side's candidate is followed by its twin, and every remote
  // description taken (offer, answer, a punched link's answer) gets its twins.
  const adds = [...src.matchAll(/addIceCandidate\((candidate|c|\{ candidate, sdpMid: '0', sdpMLineIndex: 0 \})\)/g)].length;
  const twins = [...src.matchAll(/addNat64Twin\(/g)].length;
  assert.equal(twins, adds, `${twins} twins for ${adds} candidates added`);
  assert.equal([...src.matchAll(/addNat64Twins\(pc, (incomingOfferSdp|incomingAnswerSdp|body\.sdp)\)/g)].length, 3);
});
