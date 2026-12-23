#!/usr/bin/env node
// Runs one /boss build task on the Antigravity CLI (agy) and prints one JSON result line.
// Exit 0: agy changed the task's files. Exit 3: ask the user. Exit 2: bad arguments.
// It starts agy and nothing else; falling back to Claude is the lead's step, after the user says yes.
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { spawn, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { lstatSync, readFileSync, readdirSync, readlinkSync } from 'fs';
import { isAbsolute, join, relative, resolve, sep } from 'path';
import { parseArgs } from 'util';
import { buildWorkerArgv, getPromptModeArgs } from '../dist/team/model-contract.js';
import { killProcessTree } from '../dist/platform/process-utils.js';

hardenWindowsExeSearch();

const USAGE = 'Usage: node scripts/boss-agy.mjs --level <hard|normal> --task <brief.md> --files <path> [--files <path> ...]';
const QUESTION = "agy ran out (or failed) on this task. Switch to Claude's own helpers?";
const MIN_REMAINING_FRACTION = 0.1;
const PROBE_TIMEOUT_MS = 60_000;
const TASK_TIMEOUT_MS = Number(process.env.OMC_ANTIGRAVITY_TIMEOUT_MS) > 0
  ? Number(process.env.OMC_ANTIGRAVITY_TIMEOUT_MS)
  : 30 * 60_000;
const MODEL_PATTERNS = {
  hard: /^gemini-(?:[\d.]+-)?neon-high$/,
  normal: /^gemini-(?:[\d.]+-)?helium-high$/,
};
// Only used without git; .omc also holds OMC's own state, which changes during every run.
const SKIPPED_DIRS = new Set(['.git', '.omc', 'node_modules']);

class AskUser extends Error {
  constructor(reason, detail) {
    super(detail);
    this.reason = reason;
  }
}

function finish(code, result) {
  console.log(JSON.stringify(result));
  process.exitCode = code;
}

// The whole tree is killed so nothing keeps editing after this script has reported.
let running;
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => {
    if (running) void killProcessTree(running.pid, 'SIGKILL');
    process.exit(1);
  });
}

function runAgy(argv, timeout) {
  const command = argv[1].startsWith('-') ? 'agy task run' : `agy ${argv[1]}`;
  return new Promise((done, fail) => {
    const child = spawn(argv[0], argv.slice(1), {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    running = child;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(child.pid, 'SIGKILL');
    }, timeout);
    child.on('error', (error) => {
      clearTimeout(timer);
      running = undefined;
      fail(error.code === 'ENOENT'
        ? new AskUser('agy_missing', 'agy is not installed or not on PATH')
        : new AskUser('agy_failed', `${command}: ${error.message}`));
    });
    // A command agy left running (a dev server) would hold the output open, so stop leftovers once agy is done.
    child.on('exit', () => void killProcessTree(child.pid, 'SIGKILL'));
    child.on('close', (status) => {
      clearTimeout(timer);
      running = undefined;
      if (timedOut) fail(new AskUser('timeout', `${command} did not finish within ${timeout} ms`));
      else done({ status, stdout, stderr });
    });
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function checkQuota(binary) {
  const run = await runAgy([binary, 'usage', '--json'], PROBE_TIMEOUT_MS);
  const groups = run.status === 0 ? parseJson(run.stdout)?.command?.data?.groups : undefined;
  const buckets = (Array.isArray(groups) ? groups : [])
    .flatMap((group) => (Array.isArray(group?.buckets) ? group.buckets : []))
    .filter((bucket) => String(bucket?.id).startsWith('gemini-'));
  if (buckets.length === 0 || buckets.some((bucket) => !Number.isFinite(bucket.remaining_fraction))) {
    throw new AskUser('quota_unknown', `agy usage --json gave no readable Gemini quota (exit ${run.status}): ${run.stderr.trim().slice(0, 500)}`);
  }
  const low = buckets.filter((bucket) => bucket.remaining_fraction < MIN_REMAINING_FRACTION);
  if (low.length > 0) {
    throw new AskUser('quota_low', low
      .map((bucket) => `${bucket.id}: ${Math.floor(bucket.remaining_fraction * 100)}% left, resets ${bucket.reset_time ?? 'unknown'}`)
      .join('; '));
  }
}

async function pickModel(binary, level) {
  const run = await runAgy([binary, 'models'], PROBE_TIMEOUT_MS);
  const slugs = run.status === 0 ? run.stdout.split(/\r?\n/).map((line) => line.trim().split(/\s+/)[0]) : [];
  const model = slugs.find((slug) => MODEL_PATTERNS[level].test(slug));
  if (!model) {
    const name = level === 'hard' ? 'Gemini Neon' : 'Gemini Helium';
    throw new AskUser('model_unavailable', `agy models does not list ${name} (High) (exit ${run.status})`);
  }
  return model;
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : walk(join(dir, entry.name));
    return [join(dir, entry.name)];
  });
}

/** Content hash of every project file. In a git repository, ignored files (logs, caches, build output) do not count. */
function snapshot() {
  const root = process.cwd();
  const git = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  const paths = git.status === 0
    ? git.stdout.split('\0').filter((path) => path && !path.startsWith('.omc/')).map((path) => resolve(path))
    : walk(root);
  const hashes = new Map();
  for (const path of paths) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) hashes.set(path, `link:${readlinkSync(path)}`);
    else if (stat?.isFile()) hashes.set(path, createHash('sha256').update(readFileSync(path)).digest('hex'));
  }
  return hashes;
}

/** Changed files, split into the task's own (`changed`) and all others (`outside`). */
function compare(before, owned) {
  const after = snapshot();
  const result = { changed: [], outside: [] };
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    if (before.get(path) === after.get(path)) continue;
    const own = owned.some((file) => path === file || path.startsWith(file.endsWith(sep) ? file : file + sep));
    result[own ? 'changed' : 'outside'].push(relative(process.cwd(), path));
  }
  return result;
}

function readOptions() {
  const { values } = parseArgs({
    options: { level: { type: 'string' }, task: { type: 'string' }, files: { type: 'string', multiple: true } },
  });
  if (!Object.hasOwn(MODEL_PATTERNS, values.level ?? '') || !values.task || !values.files?.length) throw new Error(USAGE);
  const files = values.files.map((file) => resolve(file));
  for (const file of files) {
    const fromRoot = relative(process.cwd(), file);
    if (fromRoot.split(/[\\/]/)[0] === '..' || isAbsolute(fromRoot)) throw new Error(`--files path is outside the project: ${file}`);
  }
  const brief = readFileSync(values.task, 'utf8').trim();
  if (!brief) throw new Error(`Task brief is empty: ${values.task}`);
  return { level: values.level, brief, files };
}

async function main() {
  let options;
  try {
    options = readOptions();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
    return;
  }

  let model;
  let before;
  const changes = () => (before ? compare(before, options.files) : { changed: [], outside: [] });
  try {
    const launch = { teamName: 'boss', workerName: 'agy', cwd: process.cwd() };
    const [binary] = buildWorkerArgv('antigravity', launch);
    await checkQuota(binary);
    model = await pickModel(binary, options.level);
    const argv = [
      ...buildWorkerArgv('antigravity', { ...launch, model, resolvedBinaryPath: binary, extraFlags: ['--output-format', 'json'] }),
      ...getPromptModeArgs('antigravity', options.brief),
    ];
    before = snapshot();
    const run = await runAgy(argv, TASK_TIMEOUT_MS);
    const report = parseJson(run.stdout);
    if (run.status !== 0 || report?.status !== 'SUCCESS') {
      const why = report?.error || run.stderr.trim() || run.stdout.trim() || 'no output';
      throw new AskUser('agy_failed', `exit ${run.status}, status ${report?.status ?? 'none'}: ${String(why).slice(0, 1000)}`);
    }
    const files = changes();
    if (files.changed.length === 0) throw new AskUser('no_changes', 'agy reported success but changed none of the task files');
    finish(0, { outcome: 'accepted', model, ...files, response: String(report.response ?? '').slice(0, 2000) });
  } catch (error) {
    finish(3, {
      outcome: 'ask_user',
      reason: error instanceof AskUser ? error.reason : 'agy_failed',
      detail: error.message,
      model,
      ...changes(),
      question: QUESTION,
    });
  }
}

await main();
