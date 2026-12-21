#!/usr/bin/env node
'use strict';
// apiKeyHelper for provider sessions: prints the provider API key on stdout and nothing else.
// The key comes from the key source of an account of the profile (file, env or command): the first
// account, or the one named with --account. For tests, the
// OMC_PROVIDER_API_KEY_FILE variable is read only together with a loopback OMC_PROVIDER_BASE_URL
// (the pair rule of the profile loader). Errors go to stderr without the key
// and without any path. Exit codes: 0 key printed, 1 no usable key, 2 bad configuration.
//
//   provider-key-helper.cjs --profile <name> [--file <profiles file>] [--account <id>]

const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { accountsOf, loadProfile, testBaseUrl, ProfileError, expandHome } = require('./lib/profile.cjs');

const COMMAND_TIMEOUT_MS = 10000;
// A keyless account (apiKey none) has no secret. Claude Code still needs a token value to start, and the endpoint ignores this one.
const NO_KEY_TOKEN = 'provider-no-key';

// Rules: surrounding whitespace is dropped, an empty result or whitespace inside the key is an error.
function clean(text) {
  const key = String(text ?? '').trim();
  if (!key) return { error: 'the key is empty' };
  if (/\s/.test(key)) return { error: 'the key contains whitespace' };
  return { key };
}

function readSource(source, env) {
  if (source.none) return { key: NO_KEY_TOKEN };
  if (source.file) {
    try {
      return clean(readFileSync(expandHome(source.file), 'utf8'));
    } catch {
      return { error: 'the key file cannot be read' };
    }
  }
  if (source.env) return clean(env[source.env]);
  if (source.command) {
    const run = spawnSync(expandHome(source.command), [], {
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: COMMAND_TIMEOUT_MS,
    });
    if (run.error || run.status !== 0) return { error: 'the key command failed' };
    return clean(run.stdout);
  }
  return { error: 'the profile has no key source' };
}

// The account named with --account, or the first account when the flag is absent.
function pickAccount(accounts, id) {
  if (id === undefined) return accounts[0];
  const found = accounts.find((entry) => entry.id === id);
  if (!found) throw new ProfileError('config', 'no account of the profile has the given --account id');
  return found;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (['--profile', '--file', '--account'].includes(argv[i]) && typeof argv[i + 1] === 'string') {
      args[argv[i].slice(2)] = argv[i + 1];
      i++;
    } else {
      throw new ProfileError('config', `unknown argument: ${argv[i]}`);
    }
  }
  return args;
}

function main(argv, env) {
  let source;
  try {
    const args = parseArgs(argv);
    const override = typeof env.OMC_PROVIDER_API_KEY_FILE === 'string' && env.OMC_PROVIDER_API_KEY_FILE.trim() !== '';
    let accounts;
    if (override) {
      // Test-only key file: allowed only together with a loopback base URL (same pair rule as the profile loader).
      testBaseUrl(env);
      accounts = [{ id: 'default', key: { file: env.OMC_PROVIDER_API_KEY_FILE } }];
    } else {
      accounts = accountsOf(loadProfile(env, { name: args.profile, file: args.file }).profile);
    }
    source = pickAccount(accounts, args.account).key;
  } catch (error) {
    if (!(error instanceof ProfileError)) throw error;
    process.stderr.write(`provider-key-helper: ${error.message}\n`);
    return error.exit;
  }
  const result = readSource(source, env);
  if (result.error) {
    process.stderr.write(`provider-key-helper: ${result.error}\n`);
    return 1;
  }
  process.stdout.write(result.key);
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2), process.env);
}

module.exports = { clean, readSource, main };
