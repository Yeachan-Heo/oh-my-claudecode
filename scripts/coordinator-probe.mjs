#!/usr/bin/env node
/* global console, process, setTimeout */
// Host probes of the session coordinator. Run them on a machine where Claude Code is logged in:
//   node scripts/coordinator-probe.mjs hooks [--out <dir>]    hooks from a --settings file in a --bg session
//   node scripts/coordinator-probe.mjs timeout [--out <dir>]  hook timeout above 600 s (about 11 minutes)
//   node scripts/coordinator-probe.mjs shapes [--out <dir>] output shapes of claude agents, --bg, --resume, stop and logs
// The probes start real background sessions of the logged-in account and stop them again. The script writes its results
// to --out (default: a new directory in the system temporary directory) and prints a verdict line per probe, which goes
// into docs/COORDINATOR.md. It does not read or write ~/.omc, ~/.claude or any credential file.
// Environment: OMC_COORDINATOR_PROBE_STARTER overrides the command (default `claude`).
import { mkdirSync, mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const STARTER = process.env.OMC_COORDINATOR_PROBE_STARTER || 'claude';
const POLL_MS = 5_000;
const WAIT_MS = 900_000;
// The directory the sessions start in. It must be one claude trusts (a fresh temporary directory is not), so the owner passes it.
let probeCwd = process.cwd();

function parseArgs(argv) {
  const [probe, ...rest] = argv;
  let out = null;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--out') out = rest[++i];
    else if (rest[i] === '--cwd') probeCwd = resolve(rest[++i]);
    else throw new Error(`unknown argument ${rest[i]}`);
  }
  return { probe, out };
}

// A probe says something about the host only when its session started. A refused or failed start is inconclusive, never a 'closed'.
function startProblem(started) {
  if (started.error || started.status !== 0) {
    const trust = /not trusted/i.test(started.output) ? ' (the directory is not trusted: run claude once in it and accept the trust, or pass --cwd)' : '';
    return `no session started (${started.error ?? `exit ${started.status}`})${trust}`;
  }
  return shortIdOf(started.output) ? null : 'no session started (no backgrounded line)';
}

function run(argv, cwd) {
  const result = spawnSync(STARTER, argv, { cwd, encoding: 'utf8', timeout: 120_000 });
  return { status: result.status, output: `${result.stdout || ''}${result.stderr || ''}`, error: result.error?.message ?? null };
}

const shortIdOf = (output) => /backgrounded\s*[·.]\s*([0-9a-f]{6,})\b/i.exec(output)?.[1] ?? null;

// Poll `claude agents --json` until the named session reaches `done`, `blocked`, `failed` or `stopped`, or the wait ends.
async function waitForState(name, { timeoutMs = WAIT_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const listed = run(['agents', '--json'], process.cwd());
    try {
      const data = JSON.parse(listed.output);
      const rows = Array.isArray(data) ? data : (data.agents ?? data.sessions ?? []);
      last = rows.find((row) => row.name === name) ?? last;
      if (last && ['done', 'blocked', 'failed', 'stopped'].includes(last.state)) return last;
    } catch { /* not JSON yet: poll again */ }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return last;
}

function markerScript(dir, file) {
  const path = join(dir, `${file}.marker`);
  return { path, source: `require('node:fs').writeFileSync(${JSON.stringify(path)}, 'ok\\n');\n` };
}

function settingsFor(dir, { timeout = 60, sleepSeconds = 0 } = {}) {
  const pre = markerScript(dir, 'pretool');
  const start = markerScript(dir, 'sessionstart');
  const hookDir = join(dir, 'hooks');
  mkdirSync(hookDir, { recursive: true });
  const preScript = join(hookDir, 'pretool.cjs');
  const startScript = join(hookDir, 'sessionstart.cjs');
  writeFileSync(preScript, sleepSeconds ? `setTimeout(() => {\n${pre.source}}, ${sleepSeconds * 1000});\n` : pre.source);
  writeFileSync(startScript, start.source);
  const settingsPath = join(dir, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: process.execPath, args: [preScript], timeout }] }],
      SessionStart: [{ hooks: [{ type: 'command', command: process.execPath, args: [startScript], timeout }] }],
    },
  }, null, 2) + '\n');
  return { settingsPath, markers: [pre.path, start.path] };
}

async function probeHooks(out) {
  const dir = mkdtempSync(join(tmpdir(), 'omc-probe-hooks-'));
  const { settingsPath, markers } = settingsFor(dir);
  const name = `omc-probe-hooks-${Date.now().toString(36)}`;
  const started = run(['--bg', '--name', name, '--settings', settingsPath, 'uruchom echo probe'], probeCwd);
  writeFileSync(join(out, 'hooks-start.txt'), started.output);
  const problem = startProblem(started);
  if (problem) return { verdict: `inconclusive: ${problem}`, state: null };
  const id = shortIdOf(started.output);
  const row = await waitForState(name);
  if (id) run(['stop', id], probeCwd);
  const seen = markers.filter((m) => existsSync(m));
  const verdict = seen.length === markers.length ? 'hooks open: both markers exist; gates go through --settings' : `hooks closed: ${seen.length}/${markers.length} markers exist; gates go to hooks/hooks.json`;
  return { verdict, state: row?.state ?? null };
}

async function probeTimeout(out) {
  const dir = mkdtempSync(join(tmpdir(), 'omc-probe-timeout-'));
  const { settingsPath, markers } = settingsFor(dir, { timeout: 700, sleepSeconds: 620 });
  const name = `omc-probe-timeout-${Date.now().toString(36)}`;
  const started = run(['--bg', '--name', name, '--settings', settingsPath, 'uruchom echo probe'], probeCwd);
  writeFileSync(join(out, 'timeout-start.txt'), started.output);
  const problem = startProblem(started);
  if (problem) return { verdict: `inconclusive: ${problem}` };
  const id = shortIdOf(started.output);
  await waitForState(name, { timeoutMs: WAIT_MS });
  if (id) run(['stop', id], probeCwd);
  const alive = existsSync(markers[0]);
  return { verdict: alive ? 'timeout open: the host honours a hook timeout above 600 s; gate timeout 3600, own deadline 3590' : 'timeout closed: no marker after 620 s; gate timeout 600, own deadline 590' };
}

async function probeShapes(out) {
  const name = `omc-probe-shapes-${Date.now().toString(36)}`;
  const agents = run(['agents', '--json'], probeCwd);
  writeFileSync(join(out, 'shapes-agents.json'), agents.output);
  const started = run(['--bg', '--name', name, 'uruchom echo probe'], probeCwd);
  writeFileSync(join(out, 'shapes-start.txt'), started.output);
  const problem = startProblem(started);
  if (problem) return { verdict: `inconclusive: ${problem}; the agents output is captured` };
  const id = shortIdOf(started.output);
  const row = await waitForState(name);
  if (row?.sessionId) {
    const resumed = run(['--resume', row.sessionId, '--bg', 'powtorz echo probe'], probeCwd);
    writeFileSync(join(out, 'shapes-resume.txt'), resumed.output);
  }
  writeFileSync(join(out, 'shapes-agents-after.json'), run(['agents', '--json'], probeCwd).output);
  if (id) {
    writeFileSync(join(out, 'shapes-logs.txt'), run(['logs', id], probeCwd).output);
    writeFileSync(join(out, 'shapes-stop.txt'), run(['stop', id], probeCwd).output);
  }
  return { verdict: 'shapes captured: compare them with readClaudeAgents (scripts/lib/jev-pool.mjs) and the line parser of jev-session.mjs' };
}

async function main() {
  const { probe, out: outArg } = parseArgs(process.argv.slice(2));
  const probes = { hooks: probeHooks, timeout: probeTimeout, shapes: probeShapes };
  if (!probes[probe]) {
    console.error('usage: node scripts/coordinator-probe.mjs hooks|timeout|shapes [--out <dir>]');
    return 2;
  }
  const out = resolve(outArg || mkdtempSync(join(tmpdir(), `omc-coordinator-${probe}-`)));
  mkdirSync(out, { recursive: true });
  const result = await probes[probe](out);
  writeFileSync(join(out, 'verdict.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(`${result.verdict}${result.state ? ` (state ${result.state})` : ''}`);
  console.log(`results: ${out}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main());
