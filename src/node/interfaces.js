// The host's network interfaces, for a Node relay (spec §10.3, §10.4).
//
// os.networkInterfaces() throws on some hosts (sandboxes, some containers: "uv_interface_addresses
// returned Unknown system error 1"). A relay there keeps running as if the host had no LAN address.
import os from 'node:os';

let warned = false;

/** Every interface address, flattened; [] when the host won't list them (§10.3). */
export function listInterfaces({ networkInterfaces = os.networkInterfaces, log = (line) => console.warn(line) } = {}) {
  try {
    return Object.values(networkInterfaces() || {}).flat().filter(Boolean);
  } catch (error) {
    if (!warned) {
      warned = true;
      log(`[node-relay] this host's network interfaces can't be listed (${error?.message || error}); running without LAN addresses`);
    }
    return [];
  }
}

/** Whether HOST binds the relay to this machine only (§10.4). */
export function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** For tests only. */
export function resetInterfacesWarningForTests() { warned = false; }

/** Whether this host lets its interfaces be listed at all (§10.3). */
export function canListInterfaces({ networkInterfaces = os.networkInterfaces } = {}) {
  try { networkInterfaces(); return true; } catch { return false; }
}
