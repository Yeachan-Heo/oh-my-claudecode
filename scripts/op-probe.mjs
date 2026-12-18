#!/usr/bin/env node
/* global process, console */
// Owner probe of a 1Password read (E27a-01). It needs the op CLI and a service account, so the owner runs it; the tests never do.
//   1. Put the service account token in .omc/secrets/op-token under the Claude config directory (mode 0600 or narrower).
//   2. node scripts/op-probe.mjs op://VAULT/ITEM/FIELD
//      prints "ok: value of N characters" when op reads the reference, else the failure status. The value is never printed.
// The read runs with the environment of the notification source (secrets.op): PATH, HOME, the token and the two switches that keep
// the desktop app and biometric unlock out of the call.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { runSecretCommand } = require('./lib/secret-command.cjs');

const READ_DEADLINE_MS = 15_000;

function configDir() {
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim();
  return configured ? configured : join(homedir(), '.claude');
}

const ref = process.argv[2];
if (!ref || !/^op:\/\/\S+$/.test(ref)) {
  console.error('usage: op-probe.mjs op://VAULT/ITEM/FIELD');
  process.exitCode = 2;
} else {
  const tokenFile = join(configDir(), '.omc', 'secrets', 'op-token');
  if (!existsSync(tokenFile)) {
    console.log('failed: token-missing');
    process.exitCode = 1;
  } else if (process.platform !== 'win32' && (statSync(tokenFile).mode & 0o077) !== 0) {
    console.log('failed: token-unsafe (the token file must be mode 0600 or narrower)');
    process.exitCode = 1;
  } else {
    const token = readFileSync(tokenFile, 'utf8').trim();
    const run = runSecretCommand(['op', 'read', ref], READ_DEADLINE_MS, {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      OP_SERVICE_ACCOUNT_TOKEN: token,
      OP_LOAD_DESKTOP_APP_SETTINGS: 'false',
      OP_BIOMETRIC_UNLOCK_ENABLED: 'false',
    });
    const value = run.stdout.replace(/\r?\n$/, '');
    if (!run.ok) {
      console.log(`failed: ${run.timedOut ? 'timeout' : 'op read exited with an error'}`);
      process.exitCode = 1;
    } else if (value === '') {
      console.log('failed: op read printed nothing');
      process.exitCode = 1;
    } else {
      console.log(`ok: value of ${value.length} characters`);
    }
  }
}
