// spec §10.2: a NAT64 twin of each public IPv4 candidate of the other side, for a device on an IPv6-only
// network (T-Mobile in the US gives phones no IPv4; its translator uses the well-known prefix
// 64:ff9b::/96, RFC 6052). Through the prefix such a device reaches the server's IPv4 address and port;
// elsewhere the twin doesn't answer and the IPv4 candidate is used. Twins go on this client's own
// connection only, never on the wire.

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Whether an IPv4 address is public: not RFC 1918, loopback, link-local, RFC 6598, 192.0.0.0/24 or the like. */
export function isPublicIPv4(address) {
  const m = IPV4.exec(String(address));
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n > 255)) return false;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // RFC 6598 shared address space (carrier NAT)
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 (464XLAT's own addresses)
  if (a === 198 && (b === 18 || b === 19)) return false;
  return true;
}

/** "203.0.113.9" → "64:ff9b::cb00:7109"; null when not a public IPv4 address. */
export function nat64Address(ipv4) {
  if (!isPublicIPv4(ipv4)) return null;
  const [a, b, c, d] = String(ipv4).split('.').map(Number);
  const hex = (x, y) => ((x << 8) | y).toString(16);
  return `64:ff9b::${hex(a, b)}:${hex(c, d)}`;
}

/**
 * The twin of one candidate line ("candidate:…" or "a=candidate:…"): the same, with the NAT64 address,
 * its own foundation and a lower priority. null when it has none (not UDP, not a public IPv4 address).
 */
export function nat64TwinLine(line) {
  const text = String(line ?? '');
  const prefix = text.startsWith('a=') ? 'a=' : '';
  const parts = text.slice(prefix.length).trim().split(/\s+/);
  // candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> …
  if (parts.length < 8 || !/^candidate:/.test(parts[0]) || parts[2].toLowerCase() !== 'udp') return null;
  const twin = nat64Address(parts[4]);
  if (!twin) return null;
  const priority = Math.max(1, Math.floor(Number(parts[3]) / 2) || 1);
  return `${prefix}${[`candidate:6${parts[0].slice('candidate:'.length)}`, parts[1], parts[2], String(priority), twin, ...parts.slice(5)].join(' ')}`;
}

/** The twin of an RTCIceCandidate(Init), or null. */
export function nat64TwinCandidate(candidate) {
  const line = typeof candidate === 'string' ? candidate : candidate?.candidate;
  const twin = nat64TwinLine(line);
  if (!twin) return null;
  if (typeof candidate === 'string') return twin;
  return { candidate: twin, sdpMid: candidate.sdpMid ?? '0', sdpMLineIndex: candidate.sdpMLineIndex ?? 0 };
}

/** Adds the twin of a candidate to a connection (when it has one); never throws. */
export async function addNat64Twin(pc, candidate) {
  const twin = nat64TwinCandidate(candidate);
  if (twin) await pc.addIceCandidate(twin).catch(() => {});
}

/** Adds the twins of every candidate in a session description the connection has just taken. */
export async function addNat64Twins(pc, sdp) {
  for (const line of String(sdp ?? '').split(/\r?\n/)) {
    if (!line.startsWith('a=candidate:')) continue;
    const twin = nat64TwinLine(line.slice(2));
    if (twin) await pc.addIceCandidate({ candidate: twin, sdpMid: '0', sdpMLineIndex: 0 }).catch(() => {});
  }
}
