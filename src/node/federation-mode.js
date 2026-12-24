// FREERTC_FEDERATION (spec §13.9): how a local relay takes part in federation.
//   mesh (default, also unset or unknown): no router changes (no UPnP or NAT-PMP), no tunnel; federates
//        only when reachable without them
//   full (also on, true, 1, yes): asks the router to open its ports, federates once reachable
//   off  (also false, 0, no): local only
const FULL = new Set(['full', 'on', 'true', '1', 'yes']);
const OFF = new Set(['off', 'false', '0', 'no']);

/** { mode: 'mesh' | 'full' | 'off', given, unknown } from an environment. */
export function federationMode(env = process.env) {
  const given = String(env.FREERTC_FEDERATION ?? '').trim().toLowerCase();
  if (!given || given === 'mesh') return { mode: 'mesh', given, unknown: false };
  if (FULL.has(given)) return { mode: 'full', given, unknown: false };
  if (OFF.has(given)) return { mode: 'off', given, unknown: false };
  return { mode: 'mesh', given, unknown: true };
}
