// Bash command rewrite through rtk (OMC_RTK=1, read by pre-tool-enforcer.mjs). The rtk binary decides the rewrite: `rtk rewrite -- <command>`
// prints the command to run instead, and the hook passes it on through updatedInput, so the output the model reads is shorter.
//
// Exit codes of `rtk rewrite` (rtk embedding guide): 0 and 3 print the rewritten command; 1 means rtk has no equivalent; 2 means a
// Claude Code rule denies the command, and then the original command runs. Anything else, a missing binary, a timeout or an empty
// output leaves the original command. rtk must be 0.25.0 or newer. Its version is probed at most once per PROBE_TTL_MS, cached in
// the state directory, because each hook run is a new process.
//
// Every `rtk rewrite` call runs with RTK_REWRITE_HOST=claude, in place of any value the parent set. An rtk that reads the variable
// (rtk-ai/rtk#4646) leaves a command that one of the user's ask rules decides unrewritten, so Claude Code still prompts on the
// original command. An older rtk ignores the variable and keeps rewriting such a command, so an ask rule on the original command can
// be bypassed there. MIN_VERSION is not raised for this, because the first release that reads the variable is not confirmed.
//
// Exports:
//   classifyWithRtk(command, { run, env }) -> { code, rewritten }: the exit code of `rtk rewrite`, or null when rtk cannot run, and the
//     printed command, or null when it printed nothing. No OMC_RTK gate and no version probe.
//   rewriteBashCommand(command, { stateDir, env, run }) -> the rewritten command text, or null to keep the original.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const MIN_VERSION = [0, 25, 0];
const RUN_TIMEOUT_MS = 2000;
const PROBE_TTL_MS = 10 * 60 * 1000;
const PROBE_FILE = 'rtk-probe.json';
const SECRET_PLACEHOLDER = '{{omc-secret:';
const REWRITE_EXIT_CODES = new Set([0, 3]);

// Runs rtk with the given arguments. Resolves to { status, stdout }, or null when rtk cannot run (missing, timed out, too large).
function defaultRun(args, env) {
  try {
    const stdout = execFileSync('rtk', args, {
      encoding: 'utf8',
      env,
      timeout: RUN_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    return { status: 0, stdout };
  } catch (error) {
    if (typeof error.status !== 'number') return null;
    return { status: error.status, stdout: typeof error.stdout === 'string' ? error.stdout : '' };
  }
}

function readProbe(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// True when the rtk on PATH is 0.25.0 or newer. The answer, positive or not, is cached for PROBE_TTL_MS.
function rtkUsable(stateDir, env, run) {
  const file = join(stateDir, PROBE_FILE);
  const now = Date.now();
  const cached = readProbe(file);
  if (cached && typeof cached.checkedAt === 'number' && cached.checkedAt <= now && now - cached.checkedAt < PROBE_TTL_MS) {
    return cached.usable === true;
  }
  const result = run(['--version'], env);
  const match = result && result.status === 0 ? /(\d+)\.(\d+)\.(\d+)/.exec(result.stdout) : null;
  const version = match ? match.slice(1, 4).map(Number) : null;
  const usable = version !== null && compareVersions(version, MIN_VERSION) >= 0;
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(file, JSON.stringify({ checkedAt: now, usable, version: match ? match[0] : null }));
  } catch {
    // The cache is an optimisation: without it the next hook run probes again.
  }
  return usable;
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

// Classifies a command with `rtk rewrite -- <command>`: the exit code (null when rtk cannot run) and the printed command (null when the
// output is empty). The caller decides what an exit code means.
export function classifyWithRtk(command, { run = defaultRun, env = process.env } = {}) {
  const result = run(['rewrite', '--', command], { ...env, RTK_REWRITE_HOST: 'claude' });
  if (!result) return { code: null, rewritten: null };
  const rewritten = result.stdout.replace(/\r?\n$/, '');
  return { code: result.status, rewritten: rewritten.trim() === '' ? null : rewritten };
}

// The rewritten command, or null when the original must run: opt-in off, rtk disabled or unusable, a command rtk does not rewrite,
// a command already run through rtk, or a command that carries a secret placeholder.
export function rewriteBashCommand(command, { stateDir, env = process.env, run = defaultRun } = {}) {
  if (env.OMC_RTK !== '1') return null;
  if (env.RTK_DISABLED) return null;
  if (typeof command !== 'string' || command.trim() === '') return null;
  if (/^\s*rtk(\s|$)/.test(command)) return null;
  if (command.includes(SECRET_PLACEHOLDER)) return null;
  if (!rtkUsable(stateDir, env, run)) return null;

  const { code, rewritten } = classifyWithRtk(command, { run, env });
  if (!REWRITE_EXIT_CODES.has(code) || rewritten === null || rewritten === command) return null;
  return rewritten;
}
