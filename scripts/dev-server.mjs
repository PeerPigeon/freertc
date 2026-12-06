#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { generateRandomPair } from 'unsea';
import { encodeRelayIdentitySecret } from '../src/relay-identity.js';
import { resolveWranglerCommand } from './project-bootstrap.mjs';

const ROOT = process.cwd();
const LOCAL_SECRETS_FILE = path.join(ROOT, '.dev.vars');

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
    ...options
  });
}



function fail(message) {
  console.error(`\n[dev-setup] ${message}`);
  process.exit(1);
}




function resolveWranglerArgs() {
  const localConfig = path.join(ROOT, 'wrangler.jsonc');
  const workersDevConfig = path.join(ROOT, 'wrangler.workers-dev.jsonc');

  if (fs.existsSync(localConfig)) {
    return {
      args: ['dev'],
      configArgs: [],
      configPath: localConfig
    };
  }
  if (fs.existsSync(workersDevConfig)) {
    return {
      args: ['dev', '--config', 'wrangler.workers-dev.jsonc'],
      configArgs: ['--config', 'wrangler.workers-dev.jsonc'],
      configPath: workersDevConfig
    };
  }

  fail('No Wrangler config found. Create wrangler.jsonc or keep wrangler.workers-dev.jsonc.');
}

export async function ensureLocalRelayIdentity(filePath = LOCAL_SECRETS_FILE) {
  const ignorePath = path.join(path.dirname(filePath), '.gitignore');
  const ignoreEntry = path.basename(filePath);
  const ignoreText = fs.existsSync(ignorePath) ? fs.readFileSync(ignorePath, 'utf8') : '';
  if (!ignoreText.split(/\r?\n/).includes(ignoreEntry)) {
    const separator = ignoreText && !ignoreText.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(ignorePath, `${separator}${ignoreEntry}\n`, 'utf8');
  }

  const current = fs.existsSync(filePath)
    ? fs.readFileSync(filePath, 'utf8')
    : '';
  if (/^\s*(RELAY_IDENTITY_SECRET|RELAY_SIGNING_PRIVATE_KEY)\s*=/m.test(current)) return;

  const pair = await generateRandomPair();
  const secret = encodeRelayIdentitySecret(pair.pub, pair.priv);
  const separator = current && !current.endsWith('\n') ? '\n' : '';
  const line = `${separator}RELAY_IDENTITY_SECRET='${secret}'\n`;
  if (fs.existsSync(filePath)) {
    fs.appendFileSync(filePath, line, 'utf8');
  } else {
    fs.writeFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
  }
  console.log('[dev-setup] Generated a private relay identity in the ignored .dev.vars file.');
}


async function main() {
  const resolved = resolveWranglerArgs();
  const wrangler = resolveWranglerCommand(ROOT);


  await ensureLocalRelayIdentity();
  console.log('[dev-setup] Applying local D1 migrations...');
  const migrated = run(wrangler.command, [
    ...wrangler.baseArgs,
    'd1', 'migrations', 'apply', 'DB', '--local', ...resolved.configArgs,
  ]);
  if (migrated.status !== 0) fail('Failed to apply local D1 migrations.');

  const started = run(wrangler.command, [...wrangler.baseArgs, ...resolved.args]);
  process.exit(started.status ?? 1);
}

const entrypointUrl = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (import.meta.url === entrypointUrl) {
  await main();
}
