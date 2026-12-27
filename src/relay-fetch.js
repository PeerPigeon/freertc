// How one relay calls another over HTTP.
//
// A relay at a bare public IP (a local relay whose router forwards its TCP
// port, see scripts/node-relay.mjs) is reached with no tunnel. A Cloudflare
// Worker cannot fetch() a bare IP address, but it can open a TCP connection
// to one (cloudflare:sockets), so there this speaks HTTP/1.1 itself. The
// calls carry only signed or public data, so they need no TLS.
//
// Everywhere else (named hosts, and Node) it is plain fetch().

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export function isIpLiteralHost(hostname) {
  return IPV4.test(hostname) || hostname.startsWith('[');
}

function inWorker() {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
}

let socketsModule = null;
async function sockets() {
  socketsModule ??= import('cloudflare:sockets');
  return socketsModule;
}

// freertc spec §13.11. A relay reached only through a cloud relay's tunnel (/t/<node id>/… on a Worker) is not
// called: each call is a request on that cloud relay's Cloudflare daily limit, and on Dec 27 such calls
// (an old freertc that tunnelled by default) used most of it. A relay that answers 429 (a Worker over its
// daily limit: Cloudflare's Error 1027) is not called again for 10 minutes. Both are said in the log once
// each time, with the reason, so the relay's operator sees why it doesn't federate with that relay.
export const TUNNEL_PATH = /^\/t\/[0-9a-f]{64}(\/|$)/;
// The cloud relays (Cloudflare Workers): the public bootstrap relays and any workers.dev host. A tunnel on a
// local relay (a Node relay with an open port, §13.12) costs no Cloudflare request and is called as usual.
const CLOUD_HOSTS = new Set(['peer.ooo', 'decentralize.ooo', 'oooooooooooooooooooooooooooo.ooo']);
/** Whether a relay URL is on a cloud relay (a Cloudflare Worker). */
export function isCloudRelayUrl(url) {
  try { const h = new URL(url).hostname; return CLOUD_HOSTS.has(h) || h.endsWith('.workers.dev'); } catch { return false; }
}
/** More cloud relay hosts (a relay's own bootstrap list). */
export function addCloudRelayHosts(urls) { for (const u of urls) { try { CLOUD_HOSTS.add(new URL(u).hostname); } catch { /* not a URL */ } } }
export const PAUSE_AFTER_429_MS = 10 * 60_000;
const pausedUntil = new Map();
const told = new Set();
let notice = (line) => console.warn(`[freertc] ${line}`);
/** Where the notices go (tests). */
export function setRelayFetchNotice(fn) { notice = fn; }
/** Forget pauses and notices (tests). */
export function resetRelayFetch() { pausedUntil.clear(); told.clear(); }
const refusal = (status, error) => new Response(JSON.stringify({ ok: false, error }), { status, headers: { 'content-type': 'application/json' } });

export async function relayFetch(url, init = {}) {
  const target = new URL(url);
  const tunnel = TUNNEL_PATH.exec(target.pathname) && isCloudRelayUrl(url);
  if (tunnel) {
    const id = target.pathname.slice(3, 11);
    if (!told.has(`t:${id}`)) {
      told.add(`t:${id}`);
      notice(`not federating with relay ${id}: it is reached only through ${target.host}'s tunnel (a freertc from before tunnels became opt-in, or FREERTC_TUNNEL=on), and every call there is a request on ${target.host}'s Cloudflare daily limit`);
    }
    return refusal(410, 'not called: a relay reached only through a cloud tunnel (freertc spec §13.11)');
  }
  const until = pausedUntil.get(target.host) ?? 0;
  if (until > Date.now()) return refusal(429, `not called: ${target.host} answered 429 and is paused until ${new Date(until).toISOString()}`);
  const response = (target.protocol !== 'http:' || !isIpLiteralHost(target.hostname) || !inWorker())
    ? await fetch(url, init)
    : await fetchOverTcp(target, init);
  if (response.status === 429) {
    pausedUntil.set(target.host, Date.now() + PAUSE_AFTER_429_MS);
    notice(`federation with ${target.host} paused for 10 minutes: it answered 429 (a Cloudflare Worker over its daily request limit, Error 1027, which resets at 00:00 UTC)`);
  }
  return response;
}

function indexOfCrlfCrlf(bytes, from = 0) {
  for (let i = from; i + 3 < bytes.length; i += 1) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
  }
  return -1;
}

function concat(chunks, total) {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

/** Decode a chunked transfer-encoded body. */
export function dechunk(bytes) {
  const decoder = new TextDecoder();
  const parts = [];
  let total = 0;
  let i = 0;
  while (i < bytes.length) {
    let lineEnd = i;
    while (lineEnd + 1 < bytes.length && !(bytes[lineEnd] === 13 && bytes[lineEnd + 1] === 10)) lineEnd += 1;
    const size = parseInt(decoder.decode(bytes.subarray(i, lineEnd)).split(';')[0].trim(), 16);
    if (!Number.isFinite(size)) throw new Error('bad chunked body');
    if (size === 0) break;
    const start = lineEnd + 2;
    parts.push(bytes.subarray(start, start + size));
    total += size;
    i = start + size + 2;
  }
  return concat(parts, total);
}

/** Parse a complete HTTP/1.1 response (headers and body, read until close). */
export function parseHttpResponse(bytes) {
  const headerEnd = indexOfCrlfCrlf(bytes);
  if (headerEnd < 0) throw new Error('incomplete HTTP response');
  const lines = new TextDecoder().decode(bytes.subarray(0, headerEnd)).split('\r\n');
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(lines[0])?.[1]);
  if (!status) throw new Error('bad HTTP status line');
  const headers = new Headers();
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  let body = bytes.subarray(headerEnd + 4);
  if (/chunked/i.test(headers.get('transfer-encoding') || '')) body = dechunk(body);
  else if (headers.has('content-length')) body = body.subarray(0, Number(headers.get('content-length')));
  headers.delete('transfer-encoding');
  const nullBody = status === 204 || status === 304 || (status >= 100 && status < 200);
  return new Response(nullBody ? null : body, { status, headers });
}

async function fetchOverTcp(target, init) {
  const { connect } = await sockets();
  const method = String(init.method || 'GET').toUpperCase();
  const body = init.body == null ? null
    : typeof init.body === 'string' ? new TextEncoder().encode(init.body)
      : new Uint8Array(init.body);
  const headers = new Headers(init.headers || {});
  headers.set('Host', target.host);
  headers.set('Connection', 'close');
  headers.set('User-Agent', 'freertc-relay');
  if (body) headers.set('Content-Length', String(body.length));
  let head = `${method} ${target.pathname}${target.search} HTTP/1.1\r\n`;
  for (const [name, value] of headers) head += `${name}: ${value}\r\n`;
  head += '\r\n';

  const socket = connect({ hostname: target.hostname.replace(/^\[|\]$/g, ''), port: Number(target.port || 80) });
  const abort = () => { try { socket.close(); } catch {} };
  if (init.signal?.aborted) { abort(); throw new DOMException('aborted', 'AbortError'); }
  init.signal?.addEventListener?.('abort', abort, { once: true });
  try {
    const writer = socket.writable.getWriter();
    await writer.write(new TextEncoder().encode(head));
    if (body) await writer.write(body);
    writer.releaseLock();

    const reader = socket.readable.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
      if (total > MAX_RESPONSE_BYTES) throw new Error('response too large');
    }
    if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    return parseHttpResponse(concat(chunks, total));
  } finally {
    init.signal?.removeEventListener?.('abort', abort);
    abort();
  }
}
