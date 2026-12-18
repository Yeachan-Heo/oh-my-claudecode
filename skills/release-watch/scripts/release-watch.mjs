#!/usr/bin/env node
/**
 * Release watch: observes one published release for a window (24 hours by default) and reports every surface with
 * its evidence. The state file keeps the schedule between runs, so the window survives a closed session: a sweep that
 * finds its next check overdue reports the window as open, never as clean.
 *
 * The cadence follows the observation schedule of claude-mem's childhood skill (plugin/skills/childhood/SKILL.md,
 * Apache-2.0): 45 s while a surface is unsettled, 180 s in a steady first hour, 1800 s in hours 1 to 6 and 7200 s in
 * hours 6 to 24.
 *
 *   release-watch.mjs start --repo OWNER/REPO --tag TAG [--package NAME] [--probe-json ARGV]... [--window-hours 24]
 *   release-watch.mjs sweep TAG
 *
 * Exit codes: 0 when the sweep printed and no surface failed, 1 when a surface failed or the state cannot be used,
 * 2 for a usage error. Git, gh and custom probes run without a shell. npm runs through a shell only on Windows, and
 * its arguments are validated before they reach it.
 */

import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SCHEMA_VERSION = 1;
const HOUR_S = 3600;
const DEFAULT_WINDOW_HOURS = 24;
const UNSETTLED_DELAY_S = 45;
const STEADY_FIRST_HOUR_DELAY_S = 180;
const HOURS_1_TO_6_DELAY_S = 1800;
const HOURS_6_TO_24_DELAY_S = 7200;
const COMMAND_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 16 * 1024 * 1024;
const HISTORY_LIMIT = 200;
const OK_CONCLUSIONS = new Set(['success', 'skipped', 'neutral']);
const VALUE_OPTIONS = new Set(['--repo', '--tag', '--package', '--probe-json', '--window-hours']);
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PACKAGE_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const USAGE =
  'usage: release-watch.mjs start --repo OWNER/REPO --tag TAG [--package NAME] [--probe-json ARGV]... [--window-hours 1-24]' +
  ' | sweep TAG';

/**
 * Seconds until the next check. A surface that is pending, failing or new keeps the 45 s cadence at any age; a steady
 * release is checked less often as it ages. Pure: the caller supplies the elapsed time and the settled state.
 */
export function nextDelay(elapsedSeconds, state = {}) {
  if (state.unsettled) return UNSETTLED_DELAY_S;
  if (elapsedSeconds < HOUR_S) return STEADY_FIRST_HOUR_DELAY_S;
  if (elapsedSeconds < 6 * HOUR_S) return HOURS_1_TO_6_DELAY_S;
  return HOURS_6_TO_24_DELAY_S;
}

class UsageError extends Error {}

function usage(message) {
  return new UsageError(message);
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function parseOptions(args) {
  const values = new Map();
  const probes = [];
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    if (!VALUE_OPTIONS.has(arg)) throw usage(`unknown option ${arg}`);
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) throw usage(`option ${arg} requires a value`);
    i += 1;
    if (arg === '--probe-json') {
      probes.push(value);
    } else if (values.has(arg)) {
      throw usage(`option ${arg} is given more than once`);
    } else {
      values.set(arg, value);
    }
  }
  return { values, probes, positional };
}

function parseProbe(text) {
  let argv;
  try {
    argv = JSON.parse(text);
  } catch {
    throw usage('--probe-json must be a JSON array of strings');
  }
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((item) => typeof item === 'string' && item.length > 0)) {
    throw usage('--probe-json must be a non-empty JSON array of strings');
  }
  return argv;
}

function parseStart(args) {
  const { values, probes, positional } = parseOptions(args);
  if (positional.length > 0) throw usage(`unexpected argument ${positional[0]}`);
  const repo = values.get('--repo');
  const tag = values.get('--tag');
  if (repo === undefined || !REPO_PATTERN.test(repo)) throw usage('--repo must be OWNER/REPO');
  if (tag === undefined || !TAG_PATTERN.test(tag)) throw usage('--tag must be a release tag such as v1.2.3');
  const packageName = values.get('--package') ?? null;
  const version = SEMVER_PATTERN.test(tag.replace(/^v/, '')) ? tag.replace(/^v/, '') : null;
  if (packageName !== null) {
    if (!PACKAGE_PATTERN.test(packageName)) throw usage('--package must be an npm package name');
    if (version === null) throw usage('--package needs a tag that is a semver version, such as v1.2.3');
  }
  const windowText = values.get('--window-hours');
  const windowHours = windowText === undefined ? DEFAULT_WINDOW_HOURS : Number(windowText);
  if (!Number.isInteger(windowHours) || windowHours < 1 || windowHours > 24) {
    throw usage('--window-hours must be an integer from 1 to 24');
  }
  return { repo, tag, version, packageName, windowHours, probes: probes.map(parseProbe) };
}

function statePath(tag) {
  return join(process.cwd(), '.omc', 'release-watch', `${tag}.json`);
}

function writeState(tag, state) {
  const path = statePath(tag);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temporary, path);
}

async function start(options) {
  if (existsSync(statePath(options.tag))) {
    throw new Error(`release watch for ${options.tag} already exists; sweep it instead of starting again`);
  }
  const now = Date.now();
  const nextCheckAt = iso(now + UNSETTLED_DELAY_S * 1000);
  const state = {
    schema_version: SCHEMA_VERSION,
    repo: options.repo,
    tag: options.tag,
    version: options.version,
    package: options.packageName,
    window_hours: options.windowHours,
    probes: options.probes,
    started_at: iso(now),
    next_check_at: nextCheckAt,
    last_delay_seconds: UNSETTLED_DELAY_S,
    missed_checks: 0,
    unsettled: false,
    done: false,
    history: [],
  };
  writeState(options.tag, state);
  return {
    tag: options.tag,
    repo: options.repo,
    started_at: state.started_at,
    window_open_until: iso(now + options.windowHours * HOUR_S * 1000),
    next_check_at: nextCheckAt,
  };
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main(argv) {
  const [command, ...args] = argv;
  try {
    if (command === 'start') {
      writeJson(await start(parseStart(args)));
      return 0;
    }
    throw usage(command === undefined ? 'missing command' : `unknown command ${command}`);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`release-watch: ${error.message}\n${USAGE}\n`);
      return 2;
    }
    process.stderr.write(`release-watch: ${error.message}\n`);
    return 1;
  }
}

const isEntry = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntry) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
