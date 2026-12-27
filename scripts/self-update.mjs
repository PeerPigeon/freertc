// A relay made with the Deploy to Cloudflare button builds from its own copy of this repository, and
// that copy never hears of a later release. So the deploy step looks for one itself: when npm has a
// newer freertc than this copy, the newer release is deployed with this copy's Wrangler config.
// "Retry build" in the Cloudflare dashboard is then enough to bring a relay up to date.
//
// Nothing in the copy is changed: the release is unpacked in a temporary folder and deployed from there.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PACKAGE_NAME = 'freertc';
// What the Worker is built from. A copy whose files here differ from its own release has been changed.
export const DEPLOYED_PATHS = ['src', 'public', 'migrations'];
// The release's own complete config: where a new binding or Durable Object migration is first seen.
const REFERENCE_CONFIG = 'wrangler.workers-dev.jsonc';
const PROJECT_CONFIG = 'wrangler.jsonc';

/** JSON with comments and trailing commas, as Wrangler reads it. */
export function parseJsonc(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      out += char;
      if (char === '\\') { out += text[i + 1] ?? ''; i += 1; } else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; out += char; continue; }
    if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (char === ',') {
      let next = i + 1;
      // A comma followed only by space and comments before a closing bracket is a trailing comma.
      for (;;) {
        while (next < text.length && /\s/.test(text[next])) next += 1;
        if (text[next] === '/' && text[next + 1] === '/') {
          while (next < text.length && text[next] !== '\n') next += 1;
        } else if (text[next] === '/' && text[next + 1] === '*') {
          const end = text.indexOf('*/', next + 2);
          next = end === -1 ? text.length : end + 2;
        } else break;
      }
      if (text[next] === '}' || text[next] === ']') continue;
    }
    out += char;
  }
  return JSON.parse(out);
}

/** -1, 0 or 1 for plain x.y.z versions; null when either is not one. */
export function compareVersions(a, b) {
  const parse = (version) => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? '').trim());
    return match ? match.slice(1).map(Number) : null;
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

function addMissing(list, wanted, key) {
  const have = new Set((list || []).map((item) => item?.[key]));
  return [...(list || []), ...(wanted || []).filter((item) => !have.has(item?.[key]))];
}

/**
 * The project's config, plus what a newer release needs and the project's config does not have yet:
 * Durable Object bindings and their migrations, the D1 migrations folder, the entry point and the page.
 * Everything the project set is kept: its name, routes, variables and database.
 */
export function mergeWranglerConfig(project, reference) {
  const merged = structuredClone(project);
  for (const key of ['main', 'assets', 'compatibility_date']) {
    if (merged[key] === undefined && reference[key] !== undefined) merged[key] = structuredClone(reference[key]);
  }
  const wantedBindings = reference.durable_objects?.bindings || [];
  if (wantedBindings.length) {
    merged.durable_objects = {
      ...(merged.durable_objects || {}),
      bindings: addMissing(merged.durable_objects?.bindings, structuredClone(wantedBindings), 'name'),
    };
  }
  if (reference.migrations?.length) {
    merged.migrations = addMissing(merged.migrations, structuredClone(reference.migrations), 'tag');
  }
  const migrationsDir = reference.d1_databases?.find((db) => db.binding === 'DB')?.migrations_dir;
  const withMigrationsDir = (databases) => (databases || []).map((db) => (
    db.binding === 'DB' && !db.migrations_dir && migrationsDir ? { ...db, migrations_dir: migrationsDir } : db
  ));
  if (merged.d1_databases) merged.d1_databases = withMigrationsDir(merged.d1_databases);
  // A named environment does not inherit Durable Object bindings: one that has its own list gets the new ones too.
  for (const environment of Object.values(merged.env || {})) {
    if (environment?.durable_objects?.bindings && wantedBindings.length) {
      environment.durable_objects.bindings = addMissing(
        environment.durable_objects.bindings, structuredClone(wantedBindings), 'name',
      );
    }
    if (environment?.d1_databases) environment.d1_databases = withMigrationsDir(environment.d1_databases);
  }
  return merged;
}

function fileHashes(root) {
  const hashes = new Map();
  for (const top of DEPLOYED_PATHS) {
    const dir = path.join(root, top);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath ?? entry.path, entry.name);
      const name = path.relative(root, file).split(path.sep).join('/');
      hashes.set(name, createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
    }
  }
  return hashes;
}

/** The deployed files that are not the same in two folders (changed, missing or extra), sorted. */
export function changedFiles(rootA, rootB) {
  const a = fileHashes(rootA);
  const b = fileHashes(rootB);
  const names = new Set([...a.keys(), ...b.keys()]);
  return [...names].filter((name) => a.get(name) !== b.get(name)).sort();
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    stdio: 'pipe',
    // npm is a .cmd file on Windows.
    shell: process.platform === 'win32',
    ...options,
  });
}

/** The latest published version, or null when npm cannot say. */
export function latestPublishedVersion() {
  const result = run('npm', ['view', `${PACKAGE_NAME}@latest`, 'version']);
  const version = (result.stdout || '').trim();
  return result.status === 0 && compareVersions(version, version) === 0 ? version : null;
}

/** Downloads one release and unpacks it. Returns its folder, or null when that version cannot be had. */
export function fetchRelease(version, intoDir) {
  fs.mkdirSync(intoDir, { recursive: true });
  const packed = run('npm', ['pack', `${PACKAGE_NAME}@${version}`, '--pack-destination', intoDir, '--silent']);
  if (packed.status !== 0) return null;
  const tarball = fs.readdirSync(intoDir).find((name) => name.endsWith('.tgz'));
  if (!tarball) return null;
  const unpacked = run('tar', ['-xzf', tarball], { cwd: intoDir });
  const releaseDir = path.join(intoDir, 'package');
  return unpacked.status === 0 && fs.existsSync(path.join(releaseDir, 'package.json')) ? releaseDir : null;
}

function installDependencies(releaseDir) {
  // No install scripts: the Worker needs none, and it keeps a release from running code at install time.
  return run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: releaseDir }).status === 0;
}

/**
 * Decides whether a newer release is deployed instead of this copy, and prepares it.
 *
 * FREERTC_AUTO_UPDATE: unset, a Workers Builds run updates a copy that has not been changed;
 * "off", never; "on", always, in any run, even when the copy has been changed.
 *
 * Returns { update: false, reason } or { update: true, dir, from, to }.
 */
export function prepareSelfUpdate({
  projectRoot,
  args = [],
  env = process.env,
  tools = { latestPublishedVersion, fetchRelease, installDependencies },
  tempRoot = os.tmpdir(),
} = {}) {
  const skip = (reason) => ({ update: false, reason });
  const setting = String(env.FREERTC_AUTO_UPDATE ?? '').trim().toLowerCase();
  if (['off', 'false', '0', 'no'].includes(setting)) return skip('FREERTC_AUTO_UPDATE is off');
  const forced = ['on', 'true', '1', 'yes'].includes(setting);
  if (!forced && env.WORKERS_CI !== '1') return skip(null);
  if (args.some((arg) => arg === '--config' || arg === '-c' || arg.startsWith('--config='))) {
    return skip('this deploy names its own config file');
  }

  const configPath = path.join(projectRoot, PROJECT_CONFIG);
  if (!fs.existsSync(configPath)) return skip(`no ${PROJECT_CONFIG} here`);
  let current;
  let projectConfig;
  try {
    current = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')).version;
    projectConfig = parseJsonc(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    return skip(`this copy's package.json or ${PROJECT_CONFIG} could not be read (${error.message})`);
  }

  const latest = tools.latestPublishedVersion();
  if (!latest) return skip('npm did not answer with the latest version');
  const order = compareVersions(current, latest);
  if (order === null) return skip(`this copy's version (${current}) is not a release version`);
  if (order >= 0) return skip(`this copy is ${current}, and the latest release is ${latest}`);

  const work = fs.mkdtempSync(path.join(tempRoot, 'freertc-update-'));
  if (!forced) {
    const own = tools.fetchRelease(current, path.join(work, 'own'));
    if (!own) return skip(`release ${current} could not be downloaded to compare this copy with`);
    const changed = changedFiles(projectRoot, own);
    if (changed.length) {
      return skip(
        `this copy differs from release ${current} (${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', …' : ''}), `
        + 'so it is deployed as it is. Set the build variable FREERTC_AUTO_UPDATE=on to deploy the latest release instead',
      );
    }
  }

  const dir = tools.fetchRelease(latest, path.join(work, 'latest'));
  if (!dir) return skip(`release ${latest} could not be downloaded`);
  let merged;
  try {
    merged = mergeWranglerConfig(projectConfig, parseJsonc(fs.readFileSync(path.join(dir, REFERENCE_CONFIG), 'utf8')));
  } catch (error) {
    return skip(`release ${latest} has no readable ${REFERENCE_CONFIG} (${error.message})`);
  }
  fs.writeFileSync(path.join(dir, PROJECT_CONFIG), `${JSON.stringify(merged, null, 2)}\n`);
  if (!tools.installDependencies(dir)) return skip(`the dependencies of release ${latest} could not be installed`);
  return { update: true, dir, from: current, to: latest };
}
