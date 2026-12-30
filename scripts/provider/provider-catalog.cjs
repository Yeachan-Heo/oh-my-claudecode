#!/usr/bin/env node
/* global process, require, module, URL */
'use strict';
// Provider catalog: the entries that a profile extends with `extends: "catalog:<id>"`, stored in <stateDir>/catalog/ next to the
// model catalog. Addresses must be https; a file or the built-in copy (examples/provider/catalog.json) needs no network.
// Exit codes: 0 done, 1 the content or the fetch was refused, 2 bad configuration or arguments.
//
//   provider-catalog.cjs update [URL|PATH|embedded] [--profile NAME] [--file FILE]
//   provider-catalog.cjs show [--profile NAME] [--file FILE]
//   provider-catalog.cjs status [--json] [--profile NAME] [--file FILE]
//   provider-catalog.cjs accept <id> [--profile NAME] [--file FILE]
//
// `update` without an argument reads OMC_PROVIDER_CATALOG_URL. `accept` pins the current host of a provider whose address changed.

const { resolve } = require('node:path');
const { ProfileError, profileStateDir } = require('./lib/profile.cjs');
const catalog = require('./lib/model-catalog.cjs');
const { loadUserSwitches } = require('./lib/user-switches.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');

hardenWindowsExeSearch();

const DAY_MS = 24 * 3600 * 1000;
const USAGE = 'usage: provider-catalog.cjs update [URL|PATH|embedded] | show | status [--json] | accept <id> [--profile NAME] [--file FILE]';

const nonEmpty = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const isUrl = (text) => /^[a-z][a-z0-9+.-]*:\/\//i.test(text);

// Flags with a value, --json, and the positional arguments.
function parseArgs(argv) {
  const args = { json: false, positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      args.json = true;
    } else if ((arg === '--profile' || arg === '--file') && typeof argv[i + 1] === 'string') {
      args[arg.slice(2)] = argv[++i];
    } else if (arg.startsWith('--')) {
      throw new ProfileError('config', `unknown argument: ${arg}`);
    } else {
      args.positional.push(arg);
    }
  }
  return args;
}

// The state of the stored catalog for `status`, or null when there is none. A catalog older than 24 h is stale.
function statusOf(stateDir, now = Date.now()) {
  const stored = catalog.readProviderCatalog(stateDir);
  if (!stored) return null;
  const meta = catalog.readProviderMeta(stateDir) ?? {};
  const pins = catalog.readPins(stateDir);
  const providers = {};
  for (const [id, entry] of Object.entries(stored.providers)) {
    providers[id] = { wireApi: entry.wireApi, host: new URL(entry.baseUrl).host, models: entry.models.length, pinned: pins[id] ?? null };
  }
  return {
    fetchedAt: meta.fetchedAt ?? null,
    source: meta.source ?? null,
    sha256: meta.sha256 ?? null,
    etag: meta.etag ?? null,
    stale: !(now - Date.parse(meta.fetchedAt) < DAY_MS),
    providers,
  };
}

async function main(argv, env, now = Date.now()) {
  const [command, ...rest] = argv;
  try {
    const args = parseArgs(rest);
    const stateDir = () => profileStateDir(env, { name: args.profile, file: args.file });
    if (command === 'update') {
      const source = args.positional[0] ?? nonEmpty(env.OMC_PROVIDER_CATALOG_URL);
      if (!source) throw new ProfileError('config', 'update needs a URL, a file or "embedded", or OMC_PROVIDER_CATALOG_URL');
      const dir = stateDir();
      if (source === 'embedded') {
        const count = catalog.installProviderCatalog(dir, { file: catalog.EMBEDDED_PROVIDER_CATALOG, source: 'embedded', now });
        process.stdout.write(`updated: ${count} providers (embedded)\n`);
        return 0;
      }
      if (isUrl(source)) {
        if (!catalog.isHttpsUrl(source)) throw new ProfileError('config', 'the provider catalog address must be https');
        const result = await catalog.refreshProviderCatalog({ stateDir: dir, url: source, force: true, now });
        if (result.status === 'failed') {
          process.stderr.write(`provider-catalog: ${result.reason}\n`);
          return 1;
        }
        process.stdout.write(result.status === 'revalidated' ? 'unchanged\n' : `updated: ${result.providers} providers\n`);
        return 0;
      }
      const file = resolve(source);
      const count = catalog.installProviderCatalog(dir, { file, source: file, now });
      process.stdout.write(`updated: ${count} providers (file)\n`);
      return 0;
    }
    if (command === 'show') {
      const stored = catalog.readProviderCatalog(stateDir());
      if (!stored) {
        process.stderr.write('provider-catalog: no provider catalog; run update\n');
        return 1;
      }
      process.stdout.write(`${JSON.stringify(stored, null, 2)}\n`);
      return 0;
    }
    if (command === 'status') {
      const state = statusOf(stateDir(), now);
      if (args.json) {
        process.stdout.write(`${JSON.stringify(state ?? { present: false })}\n`);
      } else if (!state) {
        process.stdout.write('no provider catalog\n');
      } else {
        process.stdout.write(`source: ${state.source}\nfetched: ${state.fetchedAt}${state.stale ? ' (stale)' : ''}\n`);
        for (const [id, entry] of Object.entries(state.providers)) {
          process.stdout.write(`${id}: ${entry.wireApi} ${entry.host} models=${entry.models} pinned=${entry.pinned ?? 'no'}\n`);
        }
      }
      return 0;
    }
    if (command === 'accept') {
      const id = args.positional[0];
      if (!id) throw new ProfileError('config', 'accept needs a provider id');
      const host = catalog.acceptProviderHost(stateDir(), id);
      process.stdout.write(`accepted ${id}: host ${host}\n`);
      return 0;
    }
    throw new ProfileError('config', USAGE);
  } catch (error) {
    if (error instanceof ProfileError) {
      process.stderr.write(`provider-catalog: ${error.message}\n`);
      return error.exit;
    }
    process.stderr.write(`provider-catalog: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  // The switches of the user's settings.json go into the environment before main reads it.
  loadUserSwitches(process.env);
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { main, statusOf, parseArgs };
