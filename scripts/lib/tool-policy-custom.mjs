// Tool policy files outside the catalog: custom files in .omc/tool-policies/ (project root) and ~/.omc/tool-policies/ (user). A file
// runs only while its real path and SHA-256 are recorded in ~/.omc/tool-policy-trust.json, which `omc tool-policy trust` writes.
// Policy code is not sandboxed, so it runs in a worker thread (tool-policy-worker.mjs) under OMC_TOOL_POLICY_TIMEOUT_MS. The worker
// loads the bytes that were hashed, through a data: URL, so the code that runs is the code that was checked.
// The module contract { name, description, events, tools, fn(ctx) } follows failproofai docs-old/custom-policies.mdx (MIT); no code is copied.

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path';
import { fileURLToPath } from 'url';
import { Worker } from 'worker_threads';
import { projectRootOf } from './tool-policy-catalog.mjs';
import { projectOmcDir, userOmcDir } from './state-root.mjs';

export const DEFAULT_TIMEOUT_MS = 3000;

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const trustFilePath = (home = homedir()) => join(userOmcDir(home), 'tool-policy-trust.json');

export const packsRoot = (home = homedir()) => join(userOmcDir(home), 'tool-policy-packs');

// The project directory sits in the project root, like the project switch files (scopePath in tool-policy.mjs).
const customDirs = (cwd, home) => [join(projectOmcDir(projectRootOf(cwd, home)), 'tool-policies'), join(userOmcDir(home), 'tool-policies')];

// The package root: the directory of the nearest package.json at or above moduleDir, or null. moduleDir is this module's directory in the
// source tree (scripts/lib) or in the bundled CLI (bridge/, where import.meta.url names bridge/cli.cjs). Both sit under the same root.
export function packageRootOf(moduleDir) {
  let dir = resolve(moduleDir);
  while (!existsSync(join(dir, 'package.json'))) {
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return dir;
}

// The tool policy worker, <package root>/scripts/lib/tool-policy-worker.mjs. scripts/ ships in the npm package, so it is there in both layouts.
export function toolPolicyWorkerPath(moduleDir = dirname(fileURLToPath(import.meta.url))) {
  const root = packageRootOf(moduleDir);
  const path = root === null ? null : join(root, 'scripts', 'lib', 'tool-policy-worker.mjs');
  if (path === null || !existsSync(path)) throw new Error(`tool policy worker not found from ${moduleDir}`);
  return path;
}

export function policyTimeoutMs(env = process.env) {
  const value = Number.parseInt(env.OMC_TOOL_POLICY_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

// The parsed JSON object in a file, or null when the file is missing or does not read as one.
export function readJsonObject(path) {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return data !== null && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

// A directory's real path, or the resolved path when it does not exist, so a link and its target compare equal.
const realOrResolved = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

// Throws unless the file is a .mjs directly in one of the two directories the hook reads (customDirs). The place is the one the file
// was given, not its real path: the hook lists the file in that directory and then runs the file its real path names.
function assertReadPolicyPlace(path, cwd, home) {
  const dirs = customDirs(cwd, home);
  const dir = realOrResolved(dirname(resolve(path)));
  if (basename(path).endsWith('.mjs') && dirs.some((item) => realOrResolved(item) === dir)) return;
  throw new Error(
    `${path} is not read by the hook: put the .mjs policy file in ${dirs[0]} (the project root) or in ${dirs[1]} (the user directory), then trust it there`,
  );
}

// Records the SHA-256 of a policy file under its real path, so the file runs until its bytes change. The file must sit where the hook
// reads policies for cwd. The trust file is replaced through a temporary file. Throws when the place is wrong or the file cannot be read.
export function trustPolicyFile({ path, cwd, home = homedir() }) {
  assertReadPolicyPlace(path, cwd, home);
  const real = realpathSync(path);
  const digest = sha256(readFileSync(real));
  const file = trustFilePath(home);
  const trust = readJsonObject(file) ?? {};
  trust[real] = digest;
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(trust, null, 2)}\n`);
  renameSync(temp, file);
  return { path: real, sha256: digest };
}

// The SHA256SUMS of a pack directory as a map from file to digest, or null when the file is missing.
export function readSums(dir) {
  let text;
  try {
    text = readFileSync(join(dir, 'SHA256SUMS'), 'utf8');
  } catch {
    return null;
  }
  const sums = new Map();
  for (const line of text.split('\n')) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trimEnd());
    if (match) sums.set(match[2], match[1]);
  }
  return sums;
}

// The path of a file inside a pack directory, or null when the name would lie outside that directory.
export function packFilePath(dir, file) {
  const path = resolve(dir, file);
  const rel = relative(dir, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? path : null;
}

// The policy files of the project directory, then of the user directory, each sorted by name, as { path }. A broken link is not a policy.
// A directory that cannot be read (a file in its place, or no read access) gives { path, error } instead, so the other directory still runs.
export function listCustomPolicyFiles(cwd, home = homedir()) {
  const entries = [];
  for (const dir of customDirs(cwd, home)) {
    if (!existsSync(dir)) continue;
    let names;
    try {
      names = readdirSync(dir).filter((file) => file.endsWith('.mjs')).sort();
    } catch (error) {
      entries.push({ path: dir, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      try {
        if (statSync(path).isFile()) entries.push({ path });
      } catch {
        // Not a policy file.
      }
    }
  }
  return entries;
}

// Runs one policy source for one call under the timeout. Resolves to { status: 'skip' } when the module does not cover the call,
// { status: 'ok', name, decision, reason }, { status: 'error', name, loaded, message } or { status: 'timeout' }. The worker is ended
// as soon as the outcome is known, so a policy that never returns cannot hold the hook.
export function runPolicySource(source, call, timeoutMs) {
  return new Promise((resolve) => {
    // The worker's stdout and stderr are its own streams: console and process.stdout output of a policy does not reach the hook's JSON on
    // stdout. A write to file descriptor 1 is not covered.
    let worker;
    try {
      worker = new Worker(toolPolicyWorkerPath(), { workerData: { ...call, source }, stdout: true, stderr: true });
    } catch (error) {
      resolve({ status: 'error', name: null, loaded: false, message: error.message });
      return;
    }
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    let timer = null;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(outcome);
    };
    timer = setTimeout(() => finish({ status: 'timeout' }), timeoutMs);
    worker.once('message', finish);
    worker.once('error', (error) => finish({ status: 'error', name: null, loaded: false, message: error.message }));
    worker.once('exit', () => finish({ status: 'error', name: null, loaded: false, message: 'the policy worker stopped' }));
  });
}

// The log outcome of one run: a skipped run gives none; ok, timeout and error give the policy name and status.
export function outcomeOf(run, policy) {
  if (run.status === 'skip') return null;
  if (run.status === 'ok') return { policy, status: 'ok', decision: run.decision, reason: run.reason };
  if (run.status === 'timeout') return { policy, status: 'timeout' };
  return { policy, status: 'error', loaded: run.loaded, message: run.message };
}

// The outcome of every custom policy file for one call, in file order. A file without trust at its current SHA-256 gives an
// untrusted outcome and is not loaded; a trusted file runs under the timeout.
export async function evaluateCustomPolicies({ call, cwd, home = homedir(), timeoutMs }) {
  const trust = readJsonObject(trustFilePath(home)) ?? {};
  const outcomes = [];
  for (const entry of listCustomPolicyFiles(cwd, home)) {
    if (entry.error !== undefined) {
      outcomes.push({ policy: entry.path, status: 'error', loaded: false, message: entry.error });
      continue;
    }
    const path = entry.path;
    const file = basename(path);
    let bytes;
    let real;
    try {
      real = realpathSync(path);
      bytes = readFileSync(path);
    } catch (error) {
      outcomes.push({ policy: file, status: 'error', loaded: false, message: error.message });
      continue;
    }
    if (trust[real] !== sha256(bytes)) {
      outcomes.push({ policy: file, status: 'untrusted' });
      continue;
    }
    const run = await runPolicySource(bytes.toString('utf8'), call, timeoutMs);
    const outcome = outcomeOf(run, run.name ?? file);
    if (outcome) outcomes.push(outcome);
  }
  return outcomes;
}

const unavailableReason = (name) =>
  `policy ${name} is unavailable: its file does not load or does not match its checksum; run \`omc tool-policy list\``;

// The enabled policies of installed packs (`pack/policy` names) for one call. A pack policy whose file is missing, does not load,
// or does not match the SHA256SUMS of its pack is unavailable: it denies the tools its manifest declares, and the caller applies the
// mode. A policy that runs past the timeout, or that throws inside fn, does not deny: its outcome is logged and the call goes on.
// The manifest entry of one enabled pack policy (`pack/policy`), with its pack directory and the tools it covers, or null when the
// manifest has no such policy. Reads the manifest only.
function packPolicyEntry(name, home) {
  const [pack, local] = name.split('/');
  const dir = join(packsRoot(home), pack);
  const manifest = readJsonObject(join(dir, 'manifest.json'));
  const entry = Array.isArray(manifest?.policies) ? manifest.policies.find((item) => item?.name === local) : undefined;
  if (entry === undefined) return null;
  return { dir, entry, tools: Array.isArray(entry.tools) ? entry.tools : [] };
}

// The bytes of a pack policy file when they match the SHA256SUMS of its pack, otherwise null.
function verifiedPackBytes(dir, entry) {
  const path = typeof entry.file === 'string' ? packFilePath(dir, entry.file) : null;
  if (path === null) return null;
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    return null;
  }
  return readSums(dir)?.get(entry.file) === sha256(bytes) ? bytes : null;
}

// The state of one enabled pack policy for `omc tool-policy list`: 'ok', 'unavailable' (file missing or checksum mismatch) or 'missing'
// (no manifest entry), with the tools its manifest declares.
export function packPolicyState(name, home = homedir()) {
  const found = packPolicyEntry(name, home);
  if (found === null) return { state: 'missing', tools: [] };
  return { state: verifiedPackBytes(found.dir, found.entry) === null ? 'unavailable' : 'ok', tools: found.tools };
}

export async function evaluatePackPolicies({ names, call, home = homedir(), timeoutMs }) {
  const outcomes = [];
  const unavailable = (name) => ({ policy: name, status: 'unavailable', decision: 'deny', reason: unavailableReason(name) });
  for (const name of names) {
    const found = packPolicyEntry(name, home);
    // A policy with no manifest entry has no declared tools: it is logged as missing and denies nothing.
    if (found === null) {
      outcomes.push({ policy: name, status: 'missing' });
      continue;
    }
    // The manifest declares the tools the policy covers, so the file is not started for any other tool.
    if (!found.tools.includes(call.toolName)) continue;
    const bytes = verifiedPackBytes(found.dir, found.entry);
    if (bytes === null) {
      outcomes.push(unavailable(name));
      continue;
    }
    const run = await runPolicySource(bytes.toString('utf8'), call, timeoutMs);
    if (run.status === 'error' && !run.loaded) {
      outcomes.push(unavailable(name));
      continue;
    }
    const outcome = outcomeOf(run, name);
    if (outcome) outcomes.push(outcome);
  }
  return outcomes;
}

// `omc tool-policy test --file`: one policy file for one call, without trust, since the owner names the file. Resolves to
// { decision, policy, reason, skipped } with decision allow when the file does not refuse the call or does not run. skipped is true
// when the module does not list the call's event and tool, so the file did not look at the call at all.
export async function testPolicyFile({ file, call, timeoutMs }) {
  const policy = basename(file);
  const outcome = outcomeOf(await runPolicySource(readFileSync(file, 'utf8'), call, timeoutMs), policy);
  if (outcome === null) return { decision: 'allow', policy, reason: '', skipped: true };
  if (outcome.status === 'ok') return { decision: outcome.decision, policy, reason: outcome.reason };
  if (outcome.status === 'timeout') return { decision: 'timeout', policy, reason: 'the policy ran past the timeout' };
  return { decision: 'error', policy, reason: outcome.message };
}
