#!/usr/bin/env node
/* global process, setTimeout, clearTimeout */
/**
 * Hook probe: runs one hook command with a sample event on stdin and prints one JSON report, so a hook can be checked before
 * it is registered. Local only: no network, no state files; the hook runs with this process's environment.
 *
 *   node scripts/hook-probe.mjs --event <name> [--tool <name> [--input <json object>]] [--timeout <seconds>] -- <command> [args...]
 *
 * The event is {session_id, cwd, hook_event_name} plus, with --tool, {tool_name, tool_input}; --input is the tool input and
 * defaults to {}. The command is run with its arguments and no shell, so give it as argv: `-- node ./guard.mjs`.
 * Classes follow the host's exit codes: 0 allow, 2 block (on events that can block), any other code (or a signal)
 * non_blocking_error. A hook that runs past --timeout (default 30 s, a limit of the probe, not of the host) is killed with
 * the children it spawned and reported with timedOut true.
 * Exit status: 0 after a run, whatever the hook answered; 2 for a usage error, with the message on stderr.
 */
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const DEFAULT_TIMEOUT_SECONDS = 30;
const IS_POSIX = process.platform !== 'win32';
// How long a hook's output may still arrive after the hook exits or is killed. A child the hook left behind can hold the
// output pipes open, so the run cannot wait for them to close.
const OUTPUT_GRACE_MS = 200;
const USAGE =
  'usage: node scripts/hook-probe.mjs --event <name> [--tool <name> [--input <json object>]] [--timeout <seconds>] -- <command> [args...]\n';
const RECOGNIZED_TOP_LEVEL = ['continue', 'suppressOutput', 'decision', 'reason', 'systemMessage', 'stopReason', 'hookSpecificOutput'];
const RECOGNIZED_SPECIFIC = [
  'hookEventName',
  'permissionDecision',
  'permissionDecisionReason',
  'updatedInput',
  'additionalContext',
  'updatedToolOutput',
  'updatedMCPToolOutput',
  'decision',
  'retry',
  'watchPaths',
  'sessionTitle',
  'initialUserMessage',
];

class UsageError extends Error {}

const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function parseArgs(argv) {
  const separator = argv.indexOf('--');
  const options = separator === -1 ? argv : argv.slice(0, separator);
  const command = separator === -1 ? [] : argv.slice(separator + 1);
  const parsed = { event: undefined, tool: undefined, input: undefined, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS };
  for (let i = 0; i < options.length; i += 2) {
    const flag = options[i];
    const value = options[i + 1];
    if (value === undefined) throw new UsageError(`${flag} needs a value`);
    if (flag === '--event') parsed.event = value;
    else if (flag === '--tool') parsed.tool = value;
    else if (flag === '--input') parsed.input = value;
    else if (flag === '--timeout') parsed.timeoutSeconds = Number(value);
    else throw new UsageError(`unknown option ${flag}`);
  }
  if (!parsed.event) throw new UsageError('--event is required');
  if (command.length === 0) throw new UsageError('a hook command is required after --');
  if (!(parsed.timeoutSeconds > 0) || !Number.isFinite(parsed.timeoutSeconds)) throw new UsageError('--timeout must be a positive number of seconds');
  if (parsed.input !== undefined && parsed.tool === undefined) throw new UsageError('--input needs --tool');
  let toolInput;
  if (parsed.tool !== undefined) {
    try {
      toolInput = JSON.parse(parsed.input ?? '{}');
    } catch {
      throw new UsageError('--input is not JSON');
    }
    if (!isPlainObject(toolInput)) throw new UsageError('--input must be a JSON object');
  }
  return { event: parsed.event, tool: parsed.tool, toolInput, timeoutMs: parsed.timeoutSeconds * 1000, command };
}

function sampleEvent({ event, tool, toolInput }) {
  const data = { session_id: 'hook-probe', cwd: process.cwd(), hook_event_name: event };
  if (tool !== undefined) {
    data.tool_name = tool;
    data.tool_input = toolInput;
  }
  return data;
}

// Ends the process tree of a Windows pid with taskkill /T. Windows has no process groups, and a direct kill would leave the
// children the hook spawned running. taskkill is run by its absolute path under SystemRoot and without a console window.
function taskkillTree(pid) {
  const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  const result = spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
  return !result.error && result.status === 0;
}

/**
 * Kills the hook and the children it spawned: on POSIX the hook leads its own process group (see runHook), on Windows taskkill
 * ends its tree. When taskkill fails, the direct child is still killed.
 */
function killHook(child) {
  if (IS_POSIX && child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // the group is already gone; the direct child is checked below
    }
  } else if (!IS_POSIX && child.pid && taskkillTree(child.pid)) {
    return;
  }
  child.kill('SIGKILL');
}

/**
 * Runs the command with `stdinText` on stdin. Settles OUTPUT_GRACE_MS after the hook exits or is killed, or when its output
 * closes, whichever comes first. A run that settles with output still open stops reading it and kills what the hook left
 * running: its process group on POSIX, its process tree on Windows.
 */
function runHook(command, stdinText, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let exit = null;
    let spawnError = null;
    let closed = false;
    let settled = false;
    let timer;
    let grace;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      if (!closed) {
        killHook(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      resolve({ exit, timedOut, spawnError, stdout, stderr, durationMs: Date.now() - started });
    };
    const settleSoon = () => {
      clearTimeout(grace);
      grace = setTimeout(finish, OUTPUT_GRACE_MS);
    };
    const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], detached: IS_POSIX });
    timer = setTimeout(() => {
      timedOut = true;
      killHook(child);
      settleSoon();
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    // A hook may exit before it reads its event; the broken pipe is then the hook's own business.
    child.stdin.on('error', () => {});
    child.stdin.end(stdinText);
    child.on('error', (error) => {
      spawnError = error.message;
      finish();
    });
    child.on('exit', (code, signal) => {
      exit = { code, signal };
      settleSoon();
    });
    child.on('close', (code, signal) => {
      closed = true;
      exit = { code, signal };
      finish();
    });
  });
}

function classify(run) {
  if (run.exit === null || run.exit.code === null) return 'non_blocking_error';
  if (run.exit.code === 0) return 'allow';
  if (run.exit.code === 2) return 'block';
  return 'non_blocking_error';
}

function report(run, options) {
  const trimmed = run.stdout.trim();
  let parsed;
  let stdoutJson = false;
  if (trimmed !== '') {
    try {
      parsed = JSON.parse(trimmed);
      stdoutJson = isPlainObject(parsed);
    } catch {
      stdoutJson = false;
    }
  }
  const recognizedFields = [];
  const warnings = [];
  const exitCode = run.exit ? run.exit.code : null;
  if (stdoutJson) {
    for (const key of Object.keys(parsed)) {
      if (RECOGNIZED_TOP_LEVEL.includes(key)) recognizedFields.push(key);
      else warnings.push(`unrecognized field ${key}: not in the probe's known list; check the hooks reference`);
    }
    if (isPlainObject(parsed.hookSpecificOutput)) {
      for (const key of Object.keys(parsed.hookSpecificOutput)) {
        if (RECOGNIZED_SPECIFIC.includes(key)) recognizedFields.push(key);
        else warnings.push(`unrecognized hookSpecificOutput field ${key}: not in the probe's known list; check the hooks reference`);
      }
    }
  }
  if (exitCode === 2) warnings.push(`exit 2 blocks only on events that can block; check the hooks reference for ${options.event}`);
  if (exitCode === 2 && stdoutJson) warnings.push('exit 2: the JSON on stdout is ignored; the reason must be on stderr');
  if (exitCode === 0 && trimmed !== '' && !stdoutJson) warnings.push('exit 0: stdout is not JSON; only some events read plain text from stdout');
  if (run.timedOut) warnings.push(`timed out after ${options.timeoutMs / 1000} s; the hook was killed`);
  else if (run.exit && run.exit.signal) warnings.push(`ended by signal ${run.exit.signal}`);
  if (run.spawnError) warnings.push(`the command could not start: ${run.spawnError}`);
  return {
    event: options.event,
    exitCode,
    signal: run.exit ? run.exit.signal : null,
    class: run.spawnError ? 'non_blocking_error' : classify(run),
    timedOut: run.timedOut,
    durationMs: run.durationMs,
    stdout: run.stdout,
    stderr: run.stderr,
    stdoutJson,
    recognizedFields,
    warnings,
  };
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`hook-probe: ${error.message}\n${USAGE}`);
    return 2;
  }
  const run = await runHook(options.command, JSON.stringify(sampleEvent(options)), options.timeoutMs);
  process.stdout.write(`${JSON.stringify(report(run, options))}\n`);
  return 0;
}

// Both sides are realpath'd: Node gives the main module its real path, while argv[1] keeps a symlink the user started it by.
function isMain() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exitCode = await main(process.argv.slice(2));
}
