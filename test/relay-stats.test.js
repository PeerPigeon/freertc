// The Node relay's dashboard numbers (src/node/relay-stats.js).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { createRelayStats, isLocalAddress } from '../src/node/relay-stats.js';

test('sockets, messages and bytes are counted both ways', () => {
  const stats = createRelayStats();
  try {
    const socket = Object.assign(new EventEmitter(), { sent: [], send(data) { this.sent.push(data); } });
    stats.watchSocket(socket);
    stats.watchSocket(socket); // counted once
    socket.emit('message', Buffer.from('hello'));
    socket.send('héllo');
    let s = stats.snapshot();
    assert.equal(s.traffic.connectionsOpen, 1);
    assert.equal(s.traffic.connectionsOpened, 1);
    assert.equal(s.traffic.messagesIn, 1);
    assert.equal(s.traffic.bytesIn, 5);
    assert.equal(s.traffic.messagesOut, 1);
    assert.equal(s.traffic.bytesOut, 6);
    assert.deepEqual(socket.sent, ['héllo'], 'messages still go out');
    socket.emit('close');
    socket.emit('close');
    s = stats.snapshot();
    assert.equal(s.traffic.connectionsOpen, 0);
    assert.equal(s.traffic.connectionsPeak, 1);
  } finally {
    stats.stop();
  }
});

test('a relay keeps no accounts: no account numbers in its stats', () => {
  const stats = createRelayStats();
  try {
    const s = stats.snapshot();
    assert.equal('accounts' in s, false);
    assert.equal('events' in s, false);
  } finally {
    stats.stop();
  }
});

test('the dashboard answers only this machine and its network by default', () => {
  for (const address of ['127.0.0.1', '::1', '::ffff:192.168.1.20', '10.1.2.3', '172.16.0.9', 'fd00::5', '169.254.1.1']) {
    assert.equal(isLocalAddress(address), true, address);
  }
  for (const address of ['67.52.200.58', '8.8.8.8', '172.32.0.1', '2001:db8::1', '', null]) {
    assert.equal(isLocalAddress(address), false, String(address));
  }
});

test('relay stats: credit adds up connection-minutes and messages delivered, from where it was kept', async () => {
  const { creditOf } = await import('../src/node/relay-stats.js');
  assert.equal(creditOf({ connectionMinutes: 1000 }), 1);
  assert.equal(creditOf({ messagesDelivered: 400 }), 1);
  const stats = createRelayStats({ credit: { since: 5, connectionMinutes: 2000, messagesDelivered: 0 } });
  try {
    const c = stats.snapshot().credit;
    assert.equal(c.since, 5);
    assert.equal(c.total, 2);
  } finally { stats.stop(); }
});

test('relay stats: who may see them', async () => {
  const { statsAllowed } = await import('../src/node/relay-stats.js');
  const name = 'ef0d4c0a988ec0d2.decentralize.ooo';
  const outsider = { address: '172.58.1.2', encrypted: true, host: `${name}:8443`, name };
  assert.equal(statsAllowed({ mode: 'local', ...outsider }), true, 'through its own https name');
  assert.equal(statsAllowed({ mode: 'local', ...outsider, encrypted: false }), false, 'not over plain http');
  assert.equal(statsAllowed({ mode: 'local', ...outsider, host: '67.52.200.58:8443' }), false, 'not by bare address');
  assert.equal(statsAllowed({ mode: 'private', ...outsider }), false);
  assert.equal(statsAllowed({ mode: 'private', address: '192.168.50.5' }), true);
  assert.equal(statsAllowed({ mode: 'public', address: '172.58.1.2' }), true);
  assert.equal(statsAllowed({ mode: 'off', address: '127.0.0.1' }), false);
});
