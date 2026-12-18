// Tool policy files outside the catalog: custom files in .omc/tool-policies/ (project) and ~/.omc/tool-policies/ (user). A file
// runs only while its real path and SHA-256 are recorded in ~/.omc/tool-policy-trust.json, which `omc tool-policy trust` writes.
// Policy code is not sandboxed, so it runs in a worker thread (tool-policy-worker.mjs) under OMC_TOOL_POLICY_TIMEOUT_MS. The worker
// loads the bytes that were hashed, through a data: URL, so the code that runs is the code that was checked.
// The module contract { name, description, events, tools, fn(ctx) } follows failproofai docs-old/custom-policies.mdx (MIT); no code is copied.

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, join } from 'path';
import { Worker } from 'worker_threads';

export const DEFAULT_TIMEOUT_MS = 3000;

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const trustFilePath = (home = homedir()) => join(home, '.omc', 'tool-policy-trust.json');

const customDirs = (cwd, home) => [join(cwd, '.omc', 'tool-policies'), join(home, '.omc', 'tool-policies')];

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

// Records the SHA-256 of a policy file under its real path, so the file runs until its bytes change. The trust file is replaced
// through a temporary file. Throws when the file cannot be read.
export function trustPolicyFile({ path, home = homedir() }) {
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

// The policy files of the project directory, then of the user directory, each sorted by name. A broken link is not a policy.
export function listCustomPolicyFiles(cwd, home = homedir()) {
  const files = [];
  for (const dir of customDirs(cwd, home)) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((file) => file.endsWith('.mjs')).sort()) {
      const path = join(dir, name);
      try {
        if (statSync(path).isFile()) files.push(path);
      } catch {
        // Not a policy file.
      }
    }
  }
  return files;
}

// Runs one policy source for one call under the timeout. Resolves to { status: 'skip' } when the module does not cover the call,
// { status: 'ok', name, decision, reason }, { status: 'error', name, loaded, message } or { status: 'timeout' }. The worker is ended
// as soon as the outcome is known, so a policy that never returns cannot hold the hook.
export function runPolicySource(source, call, timeoutMs) {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./tool-policy-worker.mjs', import.meta.url), { workerData: { ...call, source } });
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
  for (const path of listCustomPolicyFiles(cwd, home)) {
    const file = basename(path);
    let bytes;
    try {
      bytes = readFileSync(path);
    } catch (error) {
      outcomes.push({ policy: file, status: 'error', loaded: false, message: error.message });
      continue;
    }
    if (trust[realpathSync(path)] !== sha256(bytes)) {
      outcomes.push({ policy: file, status: 'untrusted' });
      continue;
    }
    const run = await runPolicySource(bytes.toString('utf8'), call, timeoutMs);
    const outcome = outcomeOf(run, run.name ?? file);
    if (outcome) outcomes.push(outcome);
  }
  return outcomes;
}

// `omc tool-policy test --file`: one policy file for one call, without trust, since the owner names the file. Resolves to
// { decision, policy, reason } with decision allow when the file does not refuse the call or does not run.
export async function testPolicyFile({ file, call, timeoutMs }) {
  const policy = basename(file);
  const outcome = outcomeOf(await runPolicySource(readFileSync(file, 'utf8'), call, timeoutMs), policy);
  if (outcome === null || outcome.status !== 'ok') {
    const reason = outcome?.status === 'error' ? outcome.message : outcome?.status === 'timeout' ? 'the policy ran past the timeout' : '';
    return { decision: 'allow', policy, reason };
  }
  return { decision: outcome.decision, policy, reason: outcome.reason };
}
