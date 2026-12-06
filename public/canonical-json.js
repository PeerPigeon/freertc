// Stable JSON for what is signed or hashed: object keys sorted, nothing undefined, finite numbers only.
// No imports, so a browser page can load it as it is (public/ has a copy).
function encodeCanonical(value, seen) {
  if (value === null) return 'null';

  const type = typeof value;
  if (type === 'string' || type === 'boolean') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Canonical JSON only supports finite numbers');
    return JSON.stringify(value);
  }
  if (type !== 'object') throw new TypeError(`Canonical JSON does not support ${type}`);
  if (seen.has(value)) throw new TypeError('Canonical JSON does not support circular values');

  seen.add(value);
  let result;
  if (Array.isArray(value)) {
    result = `[${value.map((item) => encodeCanonical(item, seen)).join(',')}]`;
  } else {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${encodeCanonical(value[key], seen)}`);
    result = `{${entries.join(',')}}`;
  }
  seen.delete(value);
  return result;
}

/** Stable JSON encoding used for signatures and routing-key derivation. */
export function canonicalJson(value) {
  return encodeCanonical(value, new Set());
}
