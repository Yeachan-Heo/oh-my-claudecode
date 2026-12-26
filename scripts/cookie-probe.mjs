#!/usr/bin/env node
/* global process, console, Buffer */
/**
 * Format probe for scripts/cookie-export.mjs, run by the owner on a dedicated test profile.
 *
 *   OMC_COOKIE_EXPORT=1 node scripts/cookie-probe.mjs --browser <firefox|chromium> --profile <dir> --domain <domain> --name <cookie>
 *
 * It decrypts one cookie with the same reader as the export and prints its length and the first 16
 * hex digits of its SHA-256, never the value. Compare that digest with the value the browser shows:
 *
 *   printf '%s' '<value shown by the browser>' | sha256sum | cut -c1-16
 *
 * Equal digests: the reader matches the browser for that cookie. A different digest, or
 * unsupported_encryption, means the Chromium scheme changed: keep Chromium on the CDP attach path.
 * Exit codes: 0 found, 1 not found or failure, 2 usage, 3 refused by the reader.
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CookieExportError, readCookies } from './cookie-export.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const FLAGS = new Map([['--browser', 'browser'], ['--profile', 'profile'], ['--domain', 'domain'], ['--name', 'name']]);

function parseArgs(argv) {
  const options = { browser: undefined, profile: undefined, domain: undefined, name: undefined };
  for (let index = 0; index < argv.length; index++) {
    const key = FLAGS.get(argv[index]);
    if (!key || argv[index + 1] === undefined) throw new Error(`usage: ${argv[index]} needs a known flag and a value`);
    options[key] = argv[++index];
  }
  if (!options.browser || !options.profile || !options.domain || !options.name) {
    throw new Error('usage: --browser, --profile, --domain and --name are required');
  }
  return options;
}

export function main(argv, { env = process.env, out = (line) => console.log(line), err = (line) => console.error(line) } = {}) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    err(`cookie-probe: ${error.message}`);
    return 2;
  }
  try {
    const cookie = readCookies({ browser: options.browser, profileDir: options.profile, domain: options.domain, env })
      .find((entry) => entry.name === options.name);
    if (!cookie) {
      err(`cookie-probe: no cookie named ${options.name} for ${options.domain}`);
      return 1;
    }
    const digest = createHash('sha256').update(Buffer.from(cookie.value, 'latin1')).digest('hex').slice(0, 16);
    out(`cookie-probe: ${options.name} length=${cookie.value.length} sha256_16=${digest}`);
    return 0;
  } catch (error) {
    if (!(error instanceof CookieExportError)) {
      err(`cookie-probe: failed: ${error.message}`);
      return 1;
    }
    err(`cookie-probe: ${error.code}: ${error.message}`);
    return error.exitCode;
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH;
if (invokedDirectly) {
  hardenWindowsExeSearch();
  process.exitCode = main(process.argv.slice(2));
}
