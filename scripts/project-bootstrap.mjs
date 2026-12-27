import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

export const PACKAGE_ROOT = path.resolve(SCRIPT_DIR, '..');
// What a project needs to build and deploy the Worker: its whole source (src/index.js imports most of
// src/), its page, every migration, and the deploy scripts and Wrangler configs. Folders are copied whole.
const PROJECT_FILE_MAPPINGS = [
  ['src', 'src'],
  ['public', 'public'],
  ['migrations', 'migrations'],
  ['scripts/d1-schema.sql', 'scripts/d1-schema.sql'],
  ['scripts/deploy-cloudflare.mjs', 'scripts/deploy-cloudflare.mjs'],
  ['scripts/project-bootstrap.mjs', 'scripts/project-bootstrap.mjs'],
  ['scripts/self-update.mjs', 'scripts/self-update.mjs'],
  ['wrangler.template.jsonc', 'wrangler.template.jsonc'],
  ['wrangler.workers-dev.jsonc', 'wrangler.workers-dev.jsonc']
];

/** Every file under a path (the path itself if it is a file), relative to it. */
function filesUnder(sourcePath) {
  if (!fs.statSync(sourcePath).isDirectory()) return [''];
  return fs.readdirSync(sourcePath, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(sourcePath, path.join(entry.parentPath ?? entry.path, entry.name)));
}

function looksLikeProjectRoot(dir) {
  const hasPackage = fs.existsSync(path.join(dir, 'package.json'));
  const hasWranglerConfig = fs.existsSync(path.join(dir, 'wrangler.jsonc'));
  const hasWranglerTemplate = fs.existsSync(path.join(dir, 'wrangler.template.jsonc'));
  return hasPackage && (hasWranglerConfig || hasWranglerTemplate);
}

function findProjectRoot(startDir) {
  let dir = path.resolve(startDir);
  while (true) {
    if (looksLikeProjectRoot(dir)) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

function findNearestPackageRoot(startDir) {
  let dir = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

export function resolveProjectRoot(startDir = process.cwd()) {
  return (
    findProjectRoot(startDir) ||
    findNearestPackageRoot(startDir) ||
    path.resolve(startDir)
  );
}

export function ensureProjectFiles(projectRoot) {
  const targetRoot = path.resolve(projectRoot);
  if (targetRoot === PACKAGE_ROOT) {
    return [];
  }

  const copied = [];

  for (const [sourceRelativePath, targetRelativePath] of PROJECT_FILE_MAPPINGS) {
    const sourceRoot = path.join(PACKAGE_ROOT, sourceRelativePath);
    if (!fs.existsSync(sourceRoot)) {
      continue;
    }
    for (const relative of filesUnder(sourceRoot)) {
      const sourcePath = path.join(sourceRoot, relative);
      const targetPath = path.join(targetRoot, targetRelativePath, relative);
      // A file the project already has is the project's: never overwritten.
      if (fs.existsSync(targetPath)) {
        continue;
      }
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.copyFileSync(sourcePath, targetPath);
      copied.push(path.join(targetRelativePath, relative));
    }
  }

  return copied;
}

export function resolveWranglerCommand(cwd = process.cwd()) {
  const packageBinary = path.join(
    PACKAGE_ROOT,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
  );

  if (fs.existsSync(packageBinary)) {
    const packageCheck = spawnSync(packageBinary, ['--version'], {
      cwd,
      stdio: 'ignore'
    });
    if (packageCheck.status === 0) {
      return { command: packageBinary, baseArgs: [], source: 'package' };
    }
  }

  const globalCheck = spawnSync('wrangler', ['--version'], {
    cwd,
    stdio: 'ignore'
  });
  if (globalCheck.status === 0) {
    return { command: 'wrangler', baseArgs: [], source: 'global' };
  }

  return { command: 'npx', baseArgs: ['wrangler'], source: 'npx' };
}
