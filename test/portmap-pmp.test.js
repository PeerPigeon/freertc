// NAT-PMP against a stand-in gateway on 127.0.0.2:5351 (RFC 6886): renewals ask for the port the router
// gave, removal asks with suggested port 0, and only the gateway's own answer for the opcode counts.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { mapWithPmp } from '../src/direct/portmap.js';

const GATEWAY = '127.0.0.2';

function fakeGateway({ givePort, stray = false }) {
  const requests = [];
  const socket = createSocket('udp4');
  socket.on('message', (msg, from) => {
    const op = msg[1];
    if (op === 0) {
      const out = Buffer.alloc(12);
      out[1] = 128; out.writeUInt32BE(1, 4); out.set([203, 0, 113, 7], 8);
      socket.send(out, from.port, from.address);
      return;
    }
    const internal = msg.readUInt16BE(4), suggested = msg.readUInt16BE(6), lifetime = msg.readUInt32BE(8);
    requests.push({ op, internal, suggested, lifetime });
    if (stray) {
      // A wrong-opcode answer from the gateway, sent first: it must be ignored.
      const wrong = Buffer.alloc(16); wrong[1] = 128; socket.send(wrong, from.port, from.address);
    }
    const out = Buffer.alloc(16);
    out[1] = 128 + op; out.writeUInt16BE(0, 2); out.writeUInt32BE(1, 4);
    out.writeUInt16BE(internal, 8); out.writeUInt16BE(lifetime ? givePort : 0, 10); out.writeUInt32BE(lifetime, 12);
    setTimeout(() => socket.send(out, from.port, from.address), 5);
  });
  return new Promise((resolve) => socket.bind(5351, GATEWAY, () => resolve({ requests, close: () => socket.close() })));
}

test('NAT-PMP renews the port the router gave and removes the mapping with suggested port 0', async (t) => {
  const gw = await fakeGateway({ givePort: 40001 });
  t.after(() => gw.close());
  mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => mock.timers.reset());

  const mapping = await mapWithPmp({ internalPort: 9443, externalPort: 9443, protocol: 'UDP', gateway: GATEWAY });
  assert.equal(mapping.method, 'nat-pmp');
  assert.equal(mapping.externalIp, '203.0.113.7');
  assert.equal(mapping.externalPort, 40001);
  assert.deepEqual(gw.requests[0], { op: 1, internal: 9443, suggested: 9443, lifetime: 3600 });

  mock.timers.tick(45 * 60_000);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(gw.requests[1], { op: 1, internal: 9443, suggested: 40001, lifetime: 3600 });

  await mapping.close();
  assert.deepEqual(gw.requests.at(-1), { op: 1, internal: 9443, suggested: 0, lifetime: 0 });
});

test('NAT-PMP ignores an answer with the wrong opcode', async (t) => {
  const gw = await fakeGateway({ givePort: 40002, stray: true });
  t.after(() => gw.close());
  const mapping = await mapWithPmp({ internalPort: 8443, externalPort: 8443, protocol: 'TCP', gateway: GATEWAY });
  assert.equal(mapping.externalPort, 40002);
  assert.equal(gw.requests[0].op, 2);
  await mapping.close();
});
