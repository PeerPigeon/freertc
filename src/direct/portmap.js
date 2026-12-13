// Ask the home router to forward a port to this machine: UDP for browsers'
// direct connections, TCP for other relays' calls. No configuration: UPnP
// IGD first (most home routers), then NAT-PMP (Apple and some others). No
// dependencies.
//
// Returns { externalIp, externalPort, protocol, method, close() } or null when
// no router answers or it refuses. The mapping is renewed while it is held and
// removed by close().

import { createSocket } from 'node:dgram';
import { execFile } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { readFile } from 'node:fs/promises';

const SSDP_ADDRESS = '239.255.255.250';
const SSDP_PORT = 1900;
const SEARCH_MS = 3_000;
const LEASE_SECONDS = 3_600;
// Renewed well inside the lease, and found again when the router has forgotten it: a home router's UPnP
// service that restarts (some do when asked for many forwards at once) drops every forward and comes back
// on another control port, so a renewal sent where it was before fails and the forward stays gone.
const RENEW_MS = Number(process.env.FREERTC_UPNP_RENEW_MS) || 10 * 60_000;
const WAN_SERVICES = [
  'urn:schemas-upnp-org:service:WANIPConnection:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
];

function lanAddressFor(gatewayHost) {
  const prefix = String(gatewayHost).split('.').slice(0, 3).join('.');
  let fallback = null;
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      if (address.address.startsWith(`${prefix}.`)) return address.address;
      fallback ??= address.address;
    }
  }
  return fallback;
}

/** SSDP search: the LOCATION URLs of internet gateway devices on this network. */
function ssdpSearch(timeoutMs = SEARCH_MS) {
  return new Promise((resolve) => {
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    const found = new Set();
    const done = () => { try { socket.close(); } catch {} resolve([...found]); };
    socket.on('message', (message) => {
      const location = /^location:\s*(\S+)/im.exec(message.toString())?.[1];
      if (location) found.add(location);
    });
    socket.on('error', done);
    socket.bind(0, () => {
      for (const target of ['urn:schemas-upnp-org:device:InternetGatewayDevice:1', 'urn:schemas-upnp-org:device:InternetGatewayDevice:2', ...WAN_SERVICES]) {
        const search = Buffer.from([
          'M-SEARCH * HTTP/1.1', `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}`, 'MAN: "ssdp:discover"', 'MX: 2', `ST: ${target}`, '', '',
        ].join('\r\n'));
        socket.send(search, SSDP_PORT, SSDP_ADDRESS);
      }
      setTimeout(done, timeoutMs).unref?.();
    });
  });
}

async function fetchText(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(5_000) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${response.status}: ${(/<errorDescription>([^<]*)/.exec(text) || [])[1] || text.slice(0, 120)}`);
  return text;
}

/** The WAN connection service of the gateway described at `location`: { controlUrl, serviceType }. */
async function wanService(location) {
  const xml = await fetchText(location);
  for (const block of xml.split(/<service>/i).slice(1)) {
    const serviceType = /<serviceType>\s*([^<\s]+)\s*<\/serviceType>/i.exec(block)?.[1];
    const control = /<controlURL>\s*([^<\s]+)\s*<\/controlURL>/i.exec(block)?.[1];
    if (serviceType && control && WAN_SERVICES.includes(serviceType)) {
      return { controlUrl: new URL(control, location).toString(), serviceType };
    }
  }
  return null;
}

function soapCall({ controlUrl, serviceType }, action, args = {}) {
  const body = `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${serviceType}">${
    Object.entries(args).map(([key, value]) => `<${key}>${String(value).replace(/[<&>]/g, '')}</${key}>`).join('')
  }</u:${action}></s:Body></s:Envelope>`;
  return fetchText(controlUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${serviceType}#${action}"` },
    body,
  });
}

/** The router's UPnP control service, found once and shared by every forward; null to look again. */
let upnpFound = null;
async function findUpnp() {
  upnpFound ??= (async () => {
    for (const location of await (searchForTests ?? ssdpSearch)()) {
      let service;
      try { service = await wanService(location); } catch { continue; }
      if (!service) continue;
      const gatewayHost = new URL(location).hostname;
      const internalClient = lanAddressFor(gatewayHost);
      if (internalClient) return { service, gatewayHost, internalClient };
    }
    return null;
  })();
  const found = await upnpFound;
  if (!found) upnpFound = null;
  return found;
}
let searchForTests = null;
/** For tests: where the router is found (instead of an SSDP search), and forgetting the one found. */
export function upnpSearchForTests(search) { searchForTests = search; upnpFound = null; }

async function mapWithUpnp({ internalPort, externalPort, description, protocol, log }) {
  const found = await findUpnp();
  if (!found) return null;
  let { service, gatewayHost, internalClient } = found;
  const add = () => soapCall(service, 'AddPortMapping', {
    NewRemoteHost: '',
    NewExternalPort: externalPort,
    NewProtocol: protocol,
    NewInternalPort: internalPort,
    NewInternalClient: internalClient,
    NewEnabled: 1,
    NewPortMappingDescription: description,
    NewLeaseDuration: LEASE_SECONDS,
  });
  try {
    const ipXml = await soapCall(service, 'GetExternalIPAddress');
    const externalIp = /<NewExternalIPAddress>\s*([^<\s]*)\s*</i.exec(ipXml)?.[1];
    await add();
    // Renewed; when the router no longer answers where it was (its UPnP service restarted), it is found
    // again and the forward asked for anew there.
    const renew = setInterval(() => {
      add().catch(async (error) => {
        if (upnpFound && (await upnpFound.catch(() => null))?.service?.controlUrl === service.controlUrl) upnpFound = null;
        const again = await findUpnp().catch(() => null);
        if (!again) { log(`UPnP renewal failed: ${error.message}; no router answered`); return; }
        ({ service, gatewayHost, internalClient } = again);
        await add().then(() => log(`UPnP: the router had forgotten ${protocol} ${externalPort}; asked again`))
          .catch((e) => log(`UPnP renewal failed: ${e.message}`));
      });
    }, RENEW_MS);
    renew.unref?.();
    return {
      method: 'upnp',
      externalIp,
      externalPort,
      internalClient,
      protocol,
      async close() {
        clearInterval(renew);
        await soapCall(service, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: externalPort, NewProtocol: protocol }).catch(() => {});
      },
    };
  } catch (error) {
    log(`UPnP gateway ${gatewayHost} refused the mapping: ${error.message}`);
    // A router that stopped answering where it was: looked for again next time.
    upnpFound = null;
  }
  return null;
}

async function defaultGateway() {
  if (process.platform === 'linux') {
    try {
      for (const line of (await readFile('/proc/net/route', 'utf8')).split('\n').slice(1)) {
        const [, destination, gateway] = line.trim().split(/\s+/);
        if (destination === '00000000' && gateway && gateway !== '00000000') {
          return gateway.match(/../g).reverse().map((h) => parseInt(h, 16)).join('.');
        }
      }
    } catch {}
    return null;
  }
  if (process.platform === 'darwin' || process.platform.endsWith('bsd')) {
    return new Promise((resolve) => execFile('route', ['-n', 'get', 'default'], { timeout: 3_000 }, (error, stdout) => {
      resolve(error ? null : (/gateway:\s*(\d+\.\d+\.\d+\.\d+)/.exec(stdout)?.[1] ?? null));
    }));
  }
  return null;
}

// An answer counts only from the gateway's NAT-PMP port and for the opcode asked (RFC 6886: the answer's
// opcode is 128 + the request's); anything else on the socket is ignored, not taken as the answer.
function pmpRequest(gateway, request, timeoutMs = 2_000) {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4');
    const done = (fn, value) => { clearTimeout(timer); try { socket.close(); } catch {} fn(value); };
    const timer = setTimeout(() => done(reject, new Error('NAT-PMP: no answer')), timeoutMs);
    socket.on('message', (message, from) => {
      if (from.address !== gateway || from.port !== 5351) return;
      if (message.length < 4 || message[0] !== 0 || message[1] !== 128 + request[1]) return;
      done(resolve, message);
    });
    socket.on('error', (error) => done(reject, error));
    socket.send(request, 5351, gateway);
  });
}

/** NAT-PMP alone; `gateway` is for tests (else the default route's). */
export async function mapWithPmp({ internalPort, externalPort, protocol, log = () => {}, gateway: given }) {
  const gateway = given ?? await defaultGateway();
  if (!gateway) return null;
  try {
    const ipAnswer = await pmpRequest(gateway, Buffer.from([0, 0]));
    if (ipAnswer.length < 12 || ipAnswer.readUInt16BE(2) !== 0) return null;
    const externalIp = [...ipAnswer.subarray(8, 12)].join('.');
    // The router may give another external port than the one asked for: renewals ask for the one it
    // gave (RFC 6886 3.3), and a mapping is removed by its internal port with lifetime 0 and suggested
    // external port 0 (3.4).
    const map = async (lifetime, suggestedPort) => {
      const request = Buffer.alloc(12);
      request[0] = 0; request[1] = protocol === 'TCP' ? 2 : 1; // version 0, map UDP (1) or TCP (2)
      request.writeUInt16BE(internalPort, 4);
      request.writeUInt16BE(suggestedPort, 6);
      request.writeUInt32BE(lifetime, 8);
      const answer = await pmpRequest(gateway, request);
      if (answer.length < 16 || answer.readUInt16BE(2) !== 0) throw new Error(`NAT-PMP refused (result ${answer.readUInt16BE(2)})`);
      return answer.readUInt16BE(10);
    };
    const mapping = { method: 'nat-pmp', externalIp, externalPort: await map(LEASE_SECONDS, externalPort), protocol };
    const renew = setInterval(() => {
      map(LEASE_SECONDS, mapping.externalPort).then((port) => {
        if (port !== mapping.externalPort) log(`NAT-PMP renewal moved the mapping from port ${mapping.externalPort} to ${port}`);
        mapping.externalPort = port;
      }).catch((error) => log(`NAT-PMP renewal failed: ${error.message}`));
    }, RENEW_MS);
    renew.unref?.();
    mapping.close = async () => { clearInterval(renew); await map(0, 0).catch(() => {}); };
    return mapping;
  } catch (error) {
    log(`NAT-PMP gateway ${gateway}: ${error.message}`);
    return null;
  }
}

/** Forward externalPort (protocol 'UDP' or 'TCP') on the router to internalPort here. */
export async function mapPort({ internalPort, externalPort = internalPort, protocol = 'UDP', description = 'freertc relay', log = () => {} }) {
  return (await mapWithUpnp({ internalPort, externalPort, description, protocol, log }))
    ?? (await mapWithPmp({ internalPort, externalPort, protocol, log }));
}

export const mapUdpPort = (options) => mapPort({ ...options, protocol: 'UDP' });
export const mapTcpPort = (options) => mapPort({ ...options, protocol: 'TCP' });

/** True for an address that is not reachable from the internet (private, CGNAT, loopback, link-local). */
export function isNonPublicIPv4(ip) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(String(ip));
  if (!m) return true;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}
