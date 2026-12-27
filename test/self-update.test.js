import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  changedFiles,
  compareVersions,
  mergeWranglerConfig,
  parseJsonc,
  prepareSelfUpdate,
} from '../scripts/self-update.mjs';
import { PACKAGE_ROOT } from '../scripts/project-bootstrap.mjs';

const REFERENCE = `{
  "name": "freertc-worker-dev",
  "main": "src/index.js",
  "assets": { "directory": "public" },
  "d1_databases": [{ "binding": "DB", "database_name": "x", "database_id": "0", "migrations_dir": "migrations" }],
  "durable_objects": { "bindings": [
    { "name": "RELAY_COORDINATOR", "class_name": "RelayCoordinator" },
    { "name": "RELAY_TUNNEL", "class_name": "RelayTunnel" }
  ] },
  "migrations": [
    { "tag": "relay-coordinator-v1", "new_sqlite_classes": ["RelayCoordinator"] },
    { "tag": "relay-tunnel-v1", "new_sqlite_classes": ["RelayTunnel"] }
  ]
}`;

const PROJECT_CONFIG = `{
  // The button wrote this copy's own name and database here.
  "name": "my-relay",
  "main": "src/index.js", /* kept */
  "vars": { "KADEMLIA_BOOTSTRAP_URLS": "wss://example.org/ws // not a comment", },
  "d1_databases": [{ "binding": "DB", "database_name": "my-db", "database_id": "abc", }],
  "durable_objects": { "bindings": [{ "name": "RELAY_COORDINATOR", "class_name": "RelayCoordinator" }] },
  "migrations": [{ "tag": "relay-coordinator-v1", "new_sqlite_classes": ["RelayCoordinator"] }],
}`;

/** A copy of the repository at `version`, and releases to "download": { version: { file: text } }. */
function scene({ version = '1.0.0', latest = '1.0.1', files = { 'src/index.js': 'one' }, releases = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'freertc-self-update-test-'));
  const write = (dir, name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  const project = path.join(root, 'project');
  write(project, 'package.json', JSON.stringify({ name: 'my-relay', version }));
  write(project, 'wrangler.jsonc', PROJECT_CONFIG);
  for (const [name, text] of Object.entries(files)) write(project, name, text);
  const calls = [];
  const tools = {
    latestPublishedVersion: () => latest,
    fetchRelease(wanted, into) {
      calls.push(`fetch ${wanted}`);
      if (!releases[wanted]) return null;
      const dir = path.join(into, 'package');
      write(dir, 'package.json', JSON.stringify({ name: 'freertc', version: wanted }));
      write(dir, 'wrangler.workers-dev.jsonc', REFERENCE);
      for (const [name, text] of Object.entries(releases[wanted])) write(dir, name, text);
      return dir;
    },
    installDependencies: (dir) => { calls.push(`install ${path.basename(path.dirname(dir))}`); return true; },
  };
  const prepare = (env, args = []) => prepareSelfUpdate({ projectRoot: project, args, env, tools, tempRoot: root });
  return { root, project, calls, prepare, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('a config with comments and trailing commas is read as Wrangler reads it', () => {
  const config = parseJsonc(PROJECT_CONFIG);
  assert.equal(config.name, 'my-relay');
  assert.equal(config.vars.KADEMLIA_BOOTSTRAP_URLS, 'wss://example.org/ws // not a comment');
  assert.deepEqual(parseJsonc('{ "a": "x,}", "b": [1, 2, /* c */ ], // d\n }'), { a: 'x,}', b: [1, 2] });
  for (const file of ['wrangler.jsonc', 'wrangler.workers-dev.jsonc', 'wrangler.template.jsonc']) {
    assert.equal(typeof parseJsonc(fs.readFileSync(path.join(PACKAGE_ROOT, file), 'utf8')).main, 'string', file);
  }
});

test('versions are compared as numbers, and only plain release versions are compared', () => {
  assert.equal(compareVersions('0.6.9', '0.6.10'), -1);
  assert.equal(compareVersions('0.6.12', '0.6.12'), 0);
  assert.equal(compareVersions('1.0.0', '0.9.9'), 1);
  assert.equal(compareVersions('0.6.12-dev', '0.6.12'), null);
  assert.equal(compareVersions(undefined, '0.6.12'), null);
});

test("the merged config keeps the copy's own name, variables and database and adds what the release needs", () => {
  const merged = mergeWranglerConfig(parseJsonc(PROJECT_CONFIG), parseJsonc(REFERENCE));
  assert.equal(merged.name, 'my-relay');
  assert.deepEqual(merged.vars, { KADEMLIA_BOOTSTRAP_URLS: 'wss://example.org/ws // not a comment' });
  assert.deepEqual(merged.d1_databases, [
    { binding: 'DB', database_name: 'my-db', database_id: 'abc', migrations_dir: 'migrations' },
  ]);
  assert.deepEqual(merged.durable_objects.bindings.map((binding) => binding.name), ['RELAY_COORDINATOR', 'RELAY_TUNNEL']);
  assert.deepEqual(merged.migrations.map((migration) => migration.tag), ['relay-coordinator-v1', 'relay-tunnel-v1']);
  assert.deepEqual(merged.assets, { directory: 'public' });
  // Merging again changes nothing.
  assert.deepEqual(mergeWranglerConfig(merged, parseJsonc(REFERENCE)), merged);
});

test('a named environment with its own Durable Object bindings gets the new ones too', () => {
  const project = { name: 'r', env: { production: { durable_objects: { bindings: [{ name: 'RELAY_COORDINATOR', class_name: 'RelayCoordinator' }] } }, staging: {} } };
  const merged = mergeWranglerConfig(project, parseJsonc(REFERENCE));
  assert.deepEqual(merged.env.production.durable_objects.bindings.map((binding) => binding.name), ['RELAY_COORDINATOR', 'RELAY_TUNNEL']);
  assert.deepEqual(merged.env.staging, {});
});

test('outside Workers Builds a deploy never looks for a release', () => {
  const s = scene({ releases: { '1.0.0': { 'src/index.js': 'one' }, '1.0.1': { 'src/index.js': 'two' } } });
  try {
    assert.deepEqual(s.prepare({}), { update: false, reason: null });
    assert.deepEqual(s.calls, []);
  } finally { s.cleanup(); }
});

test('in Workers Builds an unchanged copy that is behind deploys the latest release with its own config', () => {
  const s = scene({ releases: { '1.0.0': { 'src/index.js': 'one' }, '1.0.1': { 'src/index.js': 'two', 'src/new.js': 'new' } } });
  try {
    const before = fs.readFileSync(path.join(s.project, 'wrangler.jsonc'), 'utf8');
    const plan = s.prepare({ WORKERS_CI: '1' });
    assert.equal(plan.update, true);
    assert.equal(plan.from, '1.0.0');
    assert.equal(plan.to, '1.0.1');
    assert.equal(fs.readFileSync(path.join(plan.dir, 'src/index.js'), 'utf8'), 'two');
    const config = JSON.parse(fs.readFileSync(path.join(plan.dir, 'wrangler.jsonc'), 'utf8'));
    assert.equal(config.name, 'my-relay');
    assert.equal(config.d1_databases[0].database_id, 'abc');
    assert.deepEqual(config.durable_objects.bindings.map((binding) => binding.name), ['RELAY_COORDINATOR', 'RELAY_TUNNEL']);
    assert.deepEqual(s.calls, ['fetch 1.0.0', 'fetch 1.0.1', 'install latest']);
    // The copy itself is left exactly as it was.
    assert.equal(fs.readFileSync(path.join(s.project, 'wrangler.jsonc'), 'utf8'), before);
    assert.equal(fs.readFileSync(path.join(s.project, 'src/index.js'), 'utf8'), 'one');
  } finally { s.cleanup(); }
});

test('a copy that is at the latest release, or ahead of it, deploys itself', () => {
  for (const version of ['1.0.1', '1.1.0']) {
    const s = scene({ version, releases: { '1.0.1': { 'src/index.js': 'two' } } });
    try {
      const plan = s.prepare({ WORKERS_CI: '1' });
      assert.equal(plan.update, false);
      assert.match(plan.reason, /latest release is 1\.0\.1/);
      assert.deepEqual(s.calls, []);
    } finally { s.cleanup(); }
  }
});

test('a copy that has been changed deploys itself, and says how to take the release instead', () => {
  const s = scene({
    files: { 'src/index.js': 'one, edited', 'public/extra.html': 'mine' },
    releases: { '1.0.0': { 'src/index.js': 'one' }, '1.0.1': { 'src/index.js': 'two' } },
  });
  try {
    const plan = s.prepare({ WORKERS_CI: '1' });
    assert.equal(plan.update, false);
    assert.match(plan.reason, /differs from release 1\.0\.0 \(public\/extra\.html, src\/index\.js\)/);
    assert.match(plan.reason, /FREERTC_AUTO_UPDATE=on/);
    assert.deepEqual(s.calls, ['fetch 1.0.0']);
    // "on" takes the release even so, in any run.
    const forced = s.prepare({ FREERTC_AUTO_UPDATE: 'on' });
    assert.equal(forced.update, true);
    assert.equal(forced.to, '1.0.1');
  } finally { s.cleanup(); }
});

test('FREERTC_AUTO_UPDATE=off, a deploy with its own --config, or npm not answering: the copy deploys itself', () => {
  const releases = { '1.0.0': { 'src/index.js': 'one' }, '1.0.1': { 'src/index.js': 'two' } };
  let s = scene({ releases });
  try {
    assert.match(s.prepare({ WORKERS_CI: '1', FREERTC_AUTO_UPDATE: 'off' }).reason, /is off/);
    assert.match(s.prepare({ WORKERS_CI: '1' }, ['--config', 'other.jsonc']).reason, /own config file/);
    assert.deepEqual(s.calls, []);
  } finally { s.cleanup(); }
  s = scene({ latest: null, releases });
  try {
    assert.match(s.prepare({ WORKERS_CI: '1' }).reason, /npm did not answer/);
  } finally { s.cleanup(); }
  // Its own release cannot be downloaded (never published): nothing to compare with, so no update.
  s = scene({ releases: { '1.0.1': { 'src/index.js': 'two' } } });
  try {
    assert.match(s.prepare({ WORKERS_CI: '1' }).reason, /release 1\.0\.0 could not be downloaded/);
  } finally { s.cleanup(); }
});

test('changed files are found in both directions', () => {
  const s = scene({ files: { 'src/a.js': 'a', 'migrations/1.sql': 'x' } });
  try {
    const other = path.join(s.root, 'other');
    fs.mkdirSync(path.join(other, 'src'), { recursive: true });
    fs.writeFileSync(path.join(other, 'src/a.js'), 'a');
    fs.writeFileSync(path.join(other, 'src/b.js'), 'b');
    assert.deepEqual(changedFiles(s.project, other), ['migrations/1.sql', 'src/b.js']);
  } finally { s.cleanup(); }
});

test('the self-update script ships in the package and in npm-installed projects, and the deploy script uses it', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  assert.ok(packageJson.files.includes('scripts/self-update.mjs'));
  assert.match(fs.readFileSync(path.join(PACKAGE_ROOT, 'scripts/project-bootstrap.mjs'), 'utf8'), /'scripts\/self-update\.mjs'/);
  const deploy = fs.readFileSync(path.join(PACKAGE_ROOT, 'scripts/deploy-cloudflare.mjs'), 'utf8');
  assert.match(deploy, /prepareSelfUpdate/);
  // The release's own deploy script must not look for a release again.
  assert.match(deploy, /FREERTC_SELF_UPDATED/);
  // The config the merge reads is in the package.
  assert.ok(packageJson.files.includes('wrangler.workers-dev.jsonc'));
});
