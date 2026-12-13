// A forward kept on a home router whose UPnP service restarts: it forgets every forward and comes back on
// another control port. Renewal finds it again and asks anew (it used to keep asking the old port, and the
// forward stayed gone until the relay restarted).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

process.env.FREERTC_UPNP_RENEW_MS = '200';
const { mapTcpPort, upnpSearchForTests } = await import('../src/direct/portmap.js');

const SERVICE = 'urn:schemas-upnp-org:service:WANIPConnection:1';
/** A fake router's UPnP service: its forwards, kept until it is stopped. */
function router() {
  const forwards = new Map();
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.method === 'GET') {
        res.end(`<root><device><serviceList><service><serviceType>${SERVICE}</serviceType><controlURL>/ctl</controlURL></service></serviceList></device></root>`);
        return;
      }
      const action = /#(\w+)"?$/.exec(String(req.headers.soapaction))?.[1];
      const get = (k) => new RegExp(`<${k}>([^<]*)<`).exec(body)?.[1];
      if (action === 'GetExternalIPAddress') res.end('<NewExternalIPAddress>203.0.113.9</NewExternalIPAddress>');
      else if (action === 'AddPortMapping') { forwards.set(`${get('NewProtocol')} ${get('NewExternalPort')}`, get('NewInternalClient')); res.end('<ok/>'); }
      else if (action === 'DeletePortMapping') { forwards.delete(`${get('NewProtocol')} ${get('NewExternalPort')}`); res.end('<ok/>'); }
      else { res.statusCode = 500; res.end(); }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    forwards,
    location: `http://127.0.0.1:${server.address().port}/desc.xml`,
    stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  })));
}

test('a forward comes back after the router restarts on another port and forgets it', async () => {
  const first = await router();
  let current = first;
  upnpSearchForTests(async () => [current.location]);
  const logs = [];
  const mapping = await mapTcpPort({ internalPort: 8443, externalPort: 8443, log: (l) => logs.push(l) });
  assert.ok(mapping, 'mapped');
  assert.ok(first.forwards.has('TCP 8443'));

  // The router's UPnP service restarts: every forward gone, another control port.
  await first.stop();
  const second = await router();
  current = second;
  assert.equal(second.forwards.size, 0);
  await new Promise((r) => setTimeout(r, 700));
  assert.ok(second.forwards.has('TCP 8443'), `asked again on the router's new port (log: ${logs.join(' | ')})`);
  await mapping.close();
  assert.equal(second.forwards.has('TCP 8443'), false, 'closing removes it where it now is');
  await second.stop();
  upnpSearchForTests(null);
});

test('many forwards share one search for the router', async () => {
  const r = await router();
  let searches = 0;
  upnpSearchForTests(async () => { searches++; return [r.location]; });
  const maps = [];
  for (let p = 9445; p < 9455; p++) maps.push(await mapTcpPort({ internalPort: p, externalPort: p }));
  assert.equal(maps.filter(Boolean).length, 10);
  assert.equal(searches, 1, 'one search for ten forwards');
  for (const m of maps) await m.close();
  await r.stop();
  upnpSearchForTests(null);
});
