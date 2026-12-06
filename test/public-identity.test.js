// The demo page loads its peer identity from public/ (a relay serves only its page): the same files as
// src/, kept identical so the page and the client agree on every signature.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

for (const name of ['peer-identity.js', 'canonical-json.js']) {
  test(`public/${name} is src/${name}`, () => {
    assert.equal(readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8'), readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8'),
      `copy src/${name} to public/ (cp src/${name} public/)`);
  });
}
