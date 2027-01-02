/* global process */
// Autonomous project memory pipeline (scripts/auto-memory.mjs) with a fake claude binary (OMC_CLAUDE_CHILD_BIN): the real
// claude is never started. The fake records its arguments and environment and answers with the text given in the environment.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { condense } from '../../scripts/auto-memory.mjs';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { closeEvents, deleteSessionSummary, insertSummary, openEvents, sessionSummaryAccess, sessionSummaryRows, summaryRows } from '../../scripts/lib/observation-store.mjs';

const PIPELINE = fileURLToPath(new URL('../../scripts/auto-memory.mjs', import.meta.url));

describe('auto memory transcript and private tags', () => {
  it('leaves a private block out of the condensed transcript, with or without OMC_PRIVATE_TAGS', () => {
    const entries = [{ kind: 'user', text: 'Deploy <private>secret plan</private> now.' }];
    const previous = process.env.OMC_PRIVATE_TAGS;
    try {
      delete process.env.OMC_PRIVATE_TAGS;
      expect(condense(entries)).not.toContain('secret plan');
      process.env.OMC_PRIVATE_TAGS = '0';
      expect(condense(entries)).not.toContain('secret plan');
    } finally {
      if (previous === undefined) delete process.env.OMC_PRIVATE_TAGS;
      else process.env.OMC_PRIVATE_TAGS = previous;
    }
  });

  it('keeps the text after a private block whose closing tag lies beyond the clip limit', () => {
    const entries = [
      { kind: 'user', text: `<private>${'x'.repeat(2500)}</private> visible after the block` },
      { kind: 'user', text: 'later line' },
    ];
    const previous = process.env.OMC_PRIVATE_TAGS;
    try {
      process.env.OMC_PRIVATE_TAGS = '1';
      const condensed = condense(entries);
      expect(condensed).not.toContain('xxxxxxxxxx');
      expect(condensed).toContain('visible after the block');
      expect(condensed).toContain('later line');
    } finally {
      if (previous === undefined) delete process.env.OMC_PRIVATE_TAGS;
      else process.env.OMC_PRIVATE_TAGS = previous;
    }
  });

  it('removes a block that crosses the cut of a transcript longer than the condensed limit', () => {
    const filler = Array.from({ length: 80 }, () => ({ kind: 'text', text: 'filler '.repeat(120) }));
    const entries = [
      { kind: 'user', text: '<private>' },
      ...filler,
      { kind: 'user', text: 'SECRET-BODY</private> visible-tail' },
    ];
    const previous = process.env.OMC_PRIVATE_TAGS;
    try {
      process.env.OMC_PRIVATE_TAGS = '1';
      const condensed = condense(entries);
      expect(condensed).not.toContain('SECRET-BODY');
      expect(condensed).toContain('visible-tail');
    } finally {
      if (previous === undefined) delete process.env.OMC_PRIVATE_TAGS;
      else process.env.OMC_PRIVATE_TAGS = previous;
    }
  });

  it('hides the rest of the transcript after an unclosed private tag, and strips private tool results', () => {
    const entries = [
      { kind: 'user', text: 'before <private>hidden' },
      { kind: 'user', text: 'after-line' },
      { kind: 'tool_result', text: '<private>token-value</private> out' },
    ];
    const previous = process.env.OMC_PRIVATE_TAGS;
    try {
      process.env.OMC_PRIVATE_TAGS = '1';
      const condensed = condense(entries);
      expect(condensed).toContain('before');
      expect(condensed).not.toContain('hidden');
      expect(condensed).not.toContain('after-line');
      expect(condensed).not.toContain('token-value');
    } finally {
      if (previous === undefined) delete process.env.OMC_PRIVATE_TAGS;
      else process.env.OMC_PRIVATE_TAGS = previous;
    }
  });
});
const HOUR = 60 * 60 * 1000;

const FAKE = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
let stdin = '';
try { stdin = fs.readFileSync(0, 'utf8'); } catch { stdin = ''; }
const phase = stdin.startsWith('[OMC AUTO MEMORY SUMMARY]') ? 'summary' : 'extract';
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({
  phase,
  argv: process.argv.slice(2),
  disableOmc: process.env.DISABLE_OMC ?? null,
  anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
  prompt: stdin,
}) + '\\n');
if (process.env.FAKE_FAIL_ON && stdin.includes(process.env.FAKE_FAIL_ON)) process.exit(1);
if (process.env.FAKE_STEAL_LEASE) fs.writeFileSync(process.env.FAKE_STEAL_LEASE, JSON.stringify({ owner: 'other', expiresAt: Date.now() + 3600000 }));
if (process.env.FAKE_SLEEP_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_SLEEP_MS));
const result = phase === 'summary'
  ? (process.env.FAKE_SUMMARY ?? 'Summary line.')
  : (process.env.FAKE_EXTRACT ?? 'Decision: keep tabs. Key sk-ant-abc123def456');
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result, total_cost_usd: 0.25 }) + '\\n');
if (process.env.FAKE_SWITCH_SID && phase === 'extract') {
  // The user switches another session off-record while this run is going on: its trace and its marker are written.
  for (const name of ['off-record-seen', 'off-record']) {
    fs.mkdirSync(require('node:path').join(process.env.OMC_JEV_LOG_DIR, name), { recursive: true });
    fs.writeFileSync(require('node:path').join(process.env.OMC_JEV_LOG_DIR, name, process.env.FAKE_SWITCH_SID), '');
  }
}
if (process.env.FAKE_DONE) fs.writeFileSync(process.env.FAKE_DONE, 'done');
`;

const boxes = [];

// A sandbox: HOME, the Claude config directory, a fake binary, a project without git, and the call log.
function sandbox() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'auto-memory-pipeline-')));
  boxes.push(root);
  const bin = join(root, 'claude-fake.cjs');
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  const project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  return { root, home: join(root, 'home'), cfg: join(root, 'claude'), project, bin, log: join(root, 'calls.jsonl') };
}

afterAll(() => {
  for (const root of boxes) rmSync(root, { recursive: true, force: true });
});

// The Claude Code transcript directory of a project: the real path with every non-alphanumeric character as "-".
function transcriptDir(box, project) {
  return join(box.cfg, 'projects', realpathSync(project).replace(/[^A-Za-z0-9]/g, '-'));
}

function writeSession(box, project, sid, { idleMs, firstUser = 'Fix the build.' }) {
  const dir = transcriptDir(box, project);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sid}.jsonl`);
  const stamp = new Date().toISOString();
  writeFileSync(file, [
    JSON.stringify({ type: 'user', timestamp: stamp, cwd: realpathSync(project), message: { role: 'user', content: firstUser } }),
    JSON.stringify({ type: 'assistant', timestamp: stamp, cwd: realpathSync(project), message: { role: 'assistant', content: [{ type: 'text', text: 'Done: the build uses tabs.' }] } }),
  ].join('\n') + '\n');
  const at = new Date(Date.now() - idleMs);
  utimesSync(file, at, at);
  return file;
}

// The store of a project without git: <home>/.omc/auto-memory/<name>-<sha256(realpath) first 16 hex>/.
function storeOf(box, project) {
  const hash = createHash('sha256').update(realpathSync(project)).digest('hex').slice(0, 16);
  return join(box.home, '.omc', 'auto-memory', `${basename(project)}-${hash}`);
}

function run(box, args, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: box.home,
    USERPROFILE: box.home,
    CLAUDE_CONFIG_DIR: box.cfg,
    OMC_AUTO_MEMORY: '1',
    OMC_CLAUDE_CHILD_BIN: box.bin,
    FAKE_LOG: box.log,
    CLAUDE_PLUGIN_ROOT: '',
    OMC_STATE_DIR: '',
    OMC_HOOK_BACKGROUND_CHILD: '',
    ...extraEnv,
  };
  return spawnSync(process.execPath, [PIPELINE, ...args], { cwd: box.project, encoding: 'utf8', env, timeout: 120000 });
}

const rebuild = (box, project, extra = [], env = {}) => run(box, ['--rebuild', '--project', project, ...extra], env);

function calls(box) {
  if (!existsSync(box.log)) return [];
  return readFileSync(box.log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const SESSION_START = fileURLToPath(new URL('../../scripts/session-start.mjs', import.meta.url));

// Records the command and arguments of every process the session start launches, then launches it as it would. It is loaded in the
// start with NODE_OPTIONS=--require, so a rebuild that the start would have launched is visible even when it refuses to run.
const SPAWN_SPY = `'use strict';
const { appendFileSync } = require('node:fs');
const childProcess = require('node:child_process');
const spawn = childProcess.spawn;
childProcess.spawn = function spawnRecorded(command, args) {
  if (process.env.SPAWN_LOG) appendFileSync(process.env.SPAWN_LOG, JSON.stringify([command, ...(Array.isArray(args) ? args : [])]) + '\\n');
  return spawn.apply(this, arguments);
};
require('node:module').syncBuiltinESMExports();
`;

// A sandbox for a session start: the plugin root with the dist stubs the start loads, and the spawn spy.
function sessionBox() {
  const box = sandbox();
  const plugin = join(box.root, 'plugin');
  const hooks = join(plugin, 'dist', 'hooks');
  mkdirSync(join(hooks, 'project-memory'), { recursive: true });
  mkdirSync(join(hooks, 'rules-injector'), { recursive: true });
  writeFileSync(join(plugin, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(hooks, 'project-memory', 'storage.js'), "export async function loadProjectMemory() { return { customNotes: [{ category: 'note', content: 'kept' }] }; }\n");
  writeFileSync(join(hooks, 'project-memory', 'detector.js'), 'export async function detectProjectEnvironment() { return null; }\n');
  writeFileSync(join(hooks, 'project-memory', 'formatter.js'), "export function formatContextSummary() { return 'PROJECT-SUMMARY'; }\nexport function formatContextSummaryWithFrame() { return 'FRAME-TEXT\\n\\nPROJECT-SUMMARY'; }\n");
  writeFileSync(join(hooks, 'rules-injector', 'finder.js'), 'export function findProjectRoot(directory) { return directory; }\n');
  const spy = join(box.root, 'spawn-spy.cjs');
  writeFileSync(spy, SPAWN_SPY);
  return { ...box, plugin, spy, spawns: join(box.root, 'spawns.jsonl') };
}

// One SessionStart of a main session in `cwd`, with the switch on under OMC_MEMORY=1: the memory location decides the store.
function sessionStart(box, cwd, extraEnv = {}) {
  return spawnSync(process.execPath, [SESSION_START], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-memory', cwd }),
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      HOME: box.home,
      USERPROFILE: box.home,
      CLAUDE_CONFIG_DIR: box.cfg,
      CLAUDE_PLUGIN_ROOT: box.plugin,
      OMC_STATE_DIR: '',
      OMC_NOTIFY: '0',
      OMC_HOOK_BACKGROUND_CHILD: '',
      OMC_AUTO_MEMORY: '1',
      OMC_MEMORY: '1',
      OMC_CLAUDE_CHILD_BIN: box.bin,
      FAKE_LOG: box.log,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require "${box.spy.replace(/\\/g, '/')}"`.trim(),
      SPAWN_LOG: box.spawns,
      ...extraEnv,
    },
  });
}

// The rebuilds that the session starts launched so far.
function rebuildSpawns(box) {
  if (!existsSync(box.spawns)) return [];
  return readFileSync(box.spawns, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((argv) => argv.some((arg) => String(arg).endsWith('auto-memory.mjs')));
}

async function waitFor(condition, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await delay(100);
  }
  return condition();
}

describe('auto memory pipeline: switch and selection', () => {
  it('does nothing without OMC_AUTO_MEMORY=1: exit 2, no model call, no store', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    const result = rebuild(box, box.project, [], { OMC_AUTO_MEMORY: '' });
    expect(result.status).toBe(2);
    expect(calls(box)).toHaveLength(0);
    expect(existsSync(join(box.home, '.omc'))).toBe(false);
  });

  it('reads only sessions idle 12 hours to 30 days, never the excluded one, and skips extraction prompts', () => {
    const box = sandbox();
    writeSession(box, box.project, 'current', { idleMs: 0 });
    writeSession(box, box.project, 'young', { idleMs: 2 * HOUR });
    // Idle long enough to be read, but it is the session that starts the rebuild: it must stay out.
    writeSession(box, box.project, 'live', { idleMs: 20 * HOUR });
    writeSession(box, box.project, 'ancient', { idleMs: 31 * 24 * HOUR });
    writeSession(box, box.project, 'extract', { idleMs: 20 * HOUR, firstUser: '[OMC AUTO MEMORY EXTRACTION]\nSummarize.' });
    const first = rebuild(box, box.project, ['--exclude-session', 'live']);
    expect(first.status).toBe(0);
    expect(calls(box)).toHaveLength(0);
    expect(existsSync(join(storeOf(box, box.project), 'raw'))).toBe(false);

    writeSession(box, box.project, 'young', { idleMs: 15 * HOUR });
    const second = rebuild(box, box.project, ['--exclude-session', 'live']);
    expect(second.status).toBe(0);
    expect(readdirSync(join(storeOf(box, box.project), 'raw'))).toEqual(['young.md']);
    expect(calls(box).filter((c) => c.phase === 'extract')).toHaveLength(1);
  }, 120000);

  it('does not read a top-level agent-*.jsonl as a session: a subagent transcript belongs to its session', () => {
    const box = sandbox();
    writeSession(box, box.project, 'agent-old', { idleMs: 20 * HOUR });
    expect(rebuild(box, box.project).status).toBe(0);
    expect(calls(box)).toHaveLength(0);
    expect(existsSync(join(storeOf(box, box.project), 'raw'))).toBe(false);
  });

  it('retries the summary on a later rebuild when the summary call failed, and reports the failure', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    const first = rebuild(box, box.project, [], { FAKE_SUMMARY: '' });
    expect(first.status).toBe(0);
    expect(JSON.parse(first.stdout.trim()).summaryFailed).toBe(true);
    expect(existsSync(join(storeOf(box, box.project), 'memory_summary.md'))).toBe(false);

    // No new session: the summary is still missing, so the second rebuild asks for it again.
    expect(rebuild(box, box.project).status).toBe(0);
    expect(calls(box).filter((c) => c.phase === 'summary')).toHaveLength(2);
    expect(existsSync(join(storeOf(box, box.project), 'memory_summary.md'))).toBe(true);
  }, 120000);

  it('stops at a session whose call fails: three failed runs, then the next run reads the older session', () => {
    const box = sandbox();
    writeSession(box, box.project, 'bad-session', { idleMs: 13 * HOUR, firstUser: 'POISON: the build breaks.' });
    writeSession(box, box.project, 'old-session', { idleMs: 72 * HOUR });
    const env = { FAKE_FAIL_ON: 'POISON' };
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(rebuild(box, box.project, [], env).status).toBe(0);
      expect(calls(box).filter((c) => c.phase === 'extract')).toHaveLength(attempt);
      expect(existsSync(join(storeOf(box, box.project), 'raw', 'old-session.md'))).toBe(false);
    }
    expect(rebuild(box, box.project, [], env).status).toBe(0);
    expect(calls(box).filter((c) => c.phase === 'extract')).toHaveLength(4);
    expect(existsSync(join(storeOf(box, box.project), 'raw', 'old-session.md'))).toBe(true);
    const jobs = JSON.parse(readFileSync(join(storeOf(box, box.project), 'jobs.json'), 'utf8'));
    expect(jobs['bad-session']).toMatchObject({ state: 'failed', attempts: 3 });
  }, 120000);

  it.skipIf(process.getuid?.() === 0)('records a transcript that cannot be read as failed, so the same file time is not read again', () => {
    const box = sandbox();
    const file = writeSession(box, box.project, 'locked', { idleMs: 20 * HOUR });
    chmodSync(file, 0o000);
    try {
      expect(rebuild(box, box.project).status).toBe(0);
      const jobs = JSON.parse(readFileSync(join(storeOf(box, box.project), 'jobs.json'), 'utf8'));
      expect(jobs.locked.state).toBe('failed');
    } finally {
      chmodSync(file, 0o644);
    }
  });

  it('does not start while another process holds the lease', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    const dir = storeOf(box, box.project);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'lease.json'), JSON.stringify({ owner: 'other', expiresAt: Date.now() + HOUR }));
    const result = rebuild(box, box.project);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim()).status).toBe('busy');
    expect(calls(box)).toHaveLength(0);
  });

  it('stops the run when another process takes the lease during a model call: no further call and no summary', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old-1', { idleMs: 20 * HOUR });
    writeSession(box, box.project, 'old-2', { idleMs: 30 * HOUR });
    const lease = join(storeOf(box, box.project), 'lease.json');
    expect(rebuild(box, box.project, [], { FAKE_STEAL_LEASE: lease }).status).toBe(0);
    expect(calls(box).filter((c) => c.phase === 'extract')).toHaveLength(1);
    expect(calls(box).filter((c) => c.phase === 'summary')).toHaveLength(0);
  }, 120000);

  it('leaves a subagent transcript over the size limit out of the extract, and reads the rest of the session', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    const subagents = join(transcriptDir(box, box.project), 'old', 'subagents');
    mkdirSync(subagents, { recursive: true });
    const big = join(subagents, 'agent-big.jsonl');
    writeFileSync(big, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'SUBAGENT-MARKER: the large one.' } }) + '\n');
    truncateSync(big, 64 * 1024 * 1024 + 1);
    expect(rebuild(box, box.project).status).toBe(0);
    const prompts = calls(box).filter((c) => c.phase === 'extract').map((c) => c.prompt);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain('SUBAGENT-MARKER');
  }, 120000);
});

describe('auto memory pipeline: model call and files', () => {
  it('calls the model without --bare and without session persistence, one turn, without the provider address; masks the extract', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    const result = rebuild(box, box.project, [], { ANTHROPIC_BASE_URL: 'https://provider.example/v1' });
    expect(result.status).toBe(0);
    const made = calls(box);
    expect(made.map((c) => c.phase)).toEqual(['extract', 'summary']);
    for (const call of made) {
      expect(call.argv).toContain('--no-session-persistence');
      expect(call.argv).not.toContain('--bare');
      expect(call.argv).toEqual(expect.arrayContaining(['--model', 'haiku', '--max-turns', '1']));
      expect(call.disableOmc).toBe('1');
      expect(call.anthropicBaseUrl).toBeNull();
    }
    const extract = readFileSync(join(storeOf(box, box.project), 'raw', 'old.md'), 'utf8');
    expect(extract).toContain('sk-ant-[REDACTED]');
    expect(extract).not.toContain('abc123def456');
  });

  it('writes memory_summary.md and MEMORY.md for two extracts, and cuts the summary to 1500 characters on a line boundary', () => {
    const box = sandbox();
    writeSession(box, box.project, 'first', { idleMs: 20 * HOUR });
    writeSession(box, box.project, 'second', { idleMs: 25 * HOUR });
    const lines = Array.from({ length: 40 }, (_, i) => `L${String(i).padStart(2, '0')} ${'word '.repeat(10).trimEnd()}`);
    const result = rebuild(box, box.project, [], { FAKE_SUMMARY: lines.join('\n') });
    expect(result.status).toBe(0);
    const dir = storeOf(box, box.project);
    const summary = readFileSync(join(dir, 'memory_summary.md'), 'utf8');
    expect(summary.length).toBeLessThanOrEqual(1500);
    expect(summary.length).toBeGreaterThan(1000);
    expect(summary.trimEnd().split('\n').every((line) => line.length === 53)).toBe(true);
    const index = readFileSync(join(dir, 'MEMORY.md'), 'utf8');
    expect(index).toContain('first');
    expect(index).toContain('second');
  });

  it('a failed model answer writes no extract and the session is not read again for the same file time', () => {
    const box = sandbox();
    writeSession(box, box.project, 'broken', { idleMs: 20 * HOUR });
    const first = rebuild(box, box.project, [], { FAKE_EXTRACT: '' });
    expect(first.status).toBe(0);
    expect(existsSync(join(storeOf(box, box.project), 'raw', 'broken.md'))).toBe(false);
    const second = rebuild(box, box.project);
    expect(second.status).toBe(0);
    expect(calls(box).filter((c) => c.phase === 'extract')).toHaveLength(1);
  });
  it('stops at a call that could not start, records no failure, and the next rebuild reads the session', () => {
    const box = sandbox();
    writeSession(box, box.project, 'waiting', { idleMs: 20 * HOUR });
    expect(rebuild(box, box.project, [], { OMC_CLAUDE_CHILD_BIN: join(box.root, 'no-such-claude') }).status).toBe(0);
    expect(existsSync(join(storeOf(box, box.project), 'jobs.json'))).toBe(false);
    expect(rebuild(box, box.project).status).toBe(0);
    expect(existsSync(join(storeOf(box, box.project), 'raw', 'waiting.md'))).toBe(true);
  });
});

describe('auto memory pipeline: off-record sessions', () => {
  // The marker of a session the switch wrote: <OMC_JEV_LOG_DIR>/off-record/<session id>.
  function markOffRecord(logDir, sid) {
    mkdirSync(join(logDir, 'off-record'), { recursive: true });
    writeFileSync(join(logDir, 'off-record', sid), '');
  }

  it('does not read the transcript of a session switched off-record: no model call, no extract', () => {
    const box = sandbox();
    writeSession(box, box.project, 'secret', { idleMs: 20 * HOUR });
    const logDir = join(box.root, 'jev');
    markOffRecord(logDir, 'secret');
    const result = rebuild(box, box.project, [], { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDir });
    expect(result.status).toBe(0);
    expect(calls(box)).toHaveLength(0);
    expect(existsSync(join(storeOf(box, box.project), 'raw', 'secret.md'))).toBe(false);
  });

  it('does not read a session switched off, used, and switched back on: the trace keeps it out of the memory', () => {
    const box = sandbox();
    const logDir = join(box.root, 'jev');
    const env = { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDir };
    expect(setOffRecord({ sessionId: 'secret', offRecord: true }, env)).toBe(true);
    writeSession(box, box.project, 'secret', { idleMs: 20 * HOUR });
    expect(setOffRecord({ sessionId: 'secret', offRecord: false }, env)).toBe(true);
    expect(existsSync(join(logDir, 'off-record', 'secret'))).toBe(false);
    const result = rebuild(box, box.project, [], env);
    expect(result.status).toBe(0);
    expect(calls(box)).toHaveLength(0);
    expect(existsSync(join(storeOf(box, box.project), 'raw', 'secret.md'))).toBe(false);
  });

  it('does not read a session switched on again, also in a run without the switch', () => {
    const box = sandbox();
    const logDir = join(box.root, 'jev');
    const env = { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDir };
    expect(setOffRecord({ sessionId: 'secret', offRecord: true }, env)).toBe(true);
    writeSession(box, box.project, 'secret', { idleMs: 20 * HOUR });
    expect(setOffRecord({ sessionId: 'secret', offRecord: false }, env)).toBe(true);
    // The trace outlives the switch: a run with OMC_OFF_RECORD unset still skips the session.
    const result = rebuild(box, box.project, [], { OMC_OFF_RECORD: '', OMC_JEV_LOG_DIR: logDir });
    expect(result.status).toBe(0);
    expect(calls(box)).toHaveLength(0);
    expect(existsSync(join(storeOf(box, box.project), 'raw', 'secret.md'))).toBe(false);
  });

  it('skips a session switched off-record during the run, before its transcript is sent to the model', () => {
    const box = sandbox();
    writeSession(box, box.project, 'first', { idleMs: 19 * HOUR });
    writeSession(box, box.project, 'second', { idleMs: 20 * HOUR });
    const logDir = join(box.root, 'jev');
    // The model call for 'first' (the newer session, read first) switches 'second' off-record.
    const result = rebuild(box, box.project, [], { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDir, FAKE_SWITCH_SID: 'second' });
    expect(result.status).toBe(0);
    expect(calls(box).filter((c) => c.phase === 'extract')).toHaveLength(1);
    expect(existsSync(join(storeOf(box, box.project), 'raw', 'first.md'))).toBe(true);
    expect(existsSync(join(storeOf(box, box.project), 'raw', 'second.md'))).toBe(false);
  });

  it('control: the same session is read when it has no marker and the switch is on', () => {
    const box = sandbox();
    writeSession(box, box.project, 'secret', { idleMs: 20 * HOUR });
    const logDir = join(box.root, 'jev');
    mkdirSync(logDir, { recursive: true });
    const result = rebuild(box, box.project, [], { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDir });
    expect(result.status).toBe(0);
    expect(calls(box).filter((c) => c.phase === 'extract')).toHaveLength(1);
    expect(existsSync(join(storeOf(box, box.project), 'raw', 'secret.md'))).toBe(true);
  });

  it('does not read a session whose marker cannot be read', () => {
    const box = sandbox();
    writeSession(box, box.project, 'secret', { idleMs: 20 * HOUR });
    // The state directory is a file, so the marker cannot be read: the session counts as off-record.
    const logFile = join(box.root, 'jev-is-a-file');
    writeFileSync(logFile, '');
    const result = rebuild(box, box.project, [], { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logFile });
    expect(result.status).toBe(0);
    expect(calls(box)).toHaveLength(0);
  });
});

describe('auto memory pipeline: skill drafts and CLI commands', () => {
  it('gives a promoted skill draft the triggers the learner needs to load it', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    const summary = 'Build notes.\nSKILLS:\n## release-checklist\nRun the tests before tagging.\n';
    expect(rebuild(box, box.project, [], { FAKE_SUMMARY: summary }).status).toBe(0);
    expect(run(box, ['skills', 'promote', 'release-checklist', '--project', box.project]).status).toBe(0);
    const promoted = readFileSync(join(box.project, '.omc', 'skills', 'release-checklist.md'), 'utf8');
    expect(promoted).toMatch(/^triggers:\n {2}- 'release-checklist'\n {2}- 'release'\n {2}- 'checklist'$/m);
  });

  it('writes skill drafts to skills/ outside .omc/skills, lists them, promotes one once, and masks the drafts', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    const summary = 'Build notes.\nSKILLS:\n## release-checklist\nRun the tests before tagging, key sk-ant-abc123def456.\n';
    expect(rebuild(box, box.project, [], { FAKE_SUMMARY: summary }).status).toBe(0);

    const dir = storeOf(box, box.project);
    const draft = readFileSync(join(dir, 'skills', 'release-checklist.md'), 'utf8');
    expect(draft).toContain('name: release-checklist');
    expect(draft).toContain('sk-ant-[REDACTED]');
    expect(readFileSync(join(dir, 'memory_summary.md'), 'utf8')).not.toContain('SKILLS');
    expect(existsSync(join(box.project, '.omc', 'skills'))).toBe(false);

    const list = run(box, ['skills', 'list', '--project', box.project]);
    expect(list.status).toBe(0);
    expect(list.stdout).toContain('release-checklist');

    const promoted = run(box, ['skills', 'promote', 'release-checklist', '--project', box.project]);
    expect(promoted.status).toBe(0);
    expect(existsSync(join(box.project, '.omc', 'skills', 'release-checklist.md'))).toBe(true);
    expect(existsSync(join(dir, 'skills', 'release-checklist.md'))).toBe(false);

    const again = run(box, ['skills', 'promote', 'release-checklist', '--project', box.project]);
    expect(again.status).not.toBe(0);
  });

  it('keeps the script off the multi-repo path gate whitelist: its skill promotion builds no raw .omc path', () => {
    const gate = readFileSync(fileURLToPath(new URL('../../scripts/ci/check-multirepo-paths.mjs', import.meta.url)), 'utf8');
    expect(gate).not.toContain("'scripts/auto-memory.mjs'");
    expect(readFileSync(PIPELINE, 'utf8')).not.toContain("'.omc'");
  });

  it('view prints the summary; clear removes only the store of the project it is run for', () => {
    const box = sandbox();
    const other = join(box.root, 'other');
    mkdirSync(other, { recursive: true });
    writeSession(box, box.project, 'a', { idleMs: 20 * HOUR });
    writeSession(box, other, 'b', { idleMs: 20 * HOUR });
    expect(rebuild(box, box.project, [], { FAKE_SUMMARY: 'Project A summary.' }).status).toBe(0);
    expect(rebuild(box, other, [], { FAKE_SUMMARY: 'Project B summary.' }).status).toBe(0);
    expect(existsSync(storeOf(box, box.project))).toBe(true);
    expect(existsSync(storeOf(box, other))).toBe(true);

    const view = run(box, ['view', '--project', box.project]);
    expect(view.stdout).toContain('Project A summary.');

    const cleared = run(box, ['clear', '--project', box.project]);
    expect(cleared.status).toBe(0);
    expect(existsSync(storeOf(box, box.project))).toBe(false);
    expect(existsSync(storeOf(box, other))).toBe(true);
    expect(run(box, ['view', '--project', other]).stdout).toContain('Project B summary.');
  }, 120000);
});

describe('condense masks a secret before it cuts the text', () => {
  const token = 'AKIAIOSFODNN7EXAMPLE';

  it('a secret across the 2000-character cut of one user line is masked, not kept as a fragment', () => {
    // The token starts at 1989: the cut at 2000 keeps its first eleven characters, which the mask cannot match alone.
    const out = condense([{ kind: 'user', text: `${'ok '.repeat(663)}${token}` }]);
    expect(out).not.toContain('IOSFOD');
  });

  it('a secret across the start of the newest 60000-character window is masked, not kept as a fragment', () => {
    // The token starts at 1005 of the joined text, which is 61009 characters long, so the window starts at 1009: the fifth
    // character of the token.
    const entries = [{ kind: 'user', text: `${'ok '.repeat(333)}${token}` }];
    for (let index = 0; index < 59; index += 1) entries.push({ kind: 'user', text: `${'ok '.repeat(333)}o` });
    entries.push({ kind: 'user', text: 'ok '.repeat(188) });
    const out = condense(entries);
    expect(out.length).toBeLessThanOrEqual(60000);
    expect(out).not.toContain('IOSFOD');
  });
});

describe('auto memory consent per project and private blocks', () => {
  // git in a fixture repository, with a fixed identity for the commits.
  const git = (cwd, args) => {
    const result = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
  };

  it('another project without consent runs nothing; the subdirectory and the linked worktree of a consented repository share its day', () => {
    const box = sandbox();
    const repo = box.project;
    git(repo, ['init', '-q']);
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'init']);
    const sub = join(repo, 'sub');
    mkdirSync(sub);
    const worktree = join(box.root, 'worktree');
    git(repo, ['worktree', 'add', '-q', worktree, '-b', 'side']);
    const other = join(box.root, 'other');
    mkdirSync(other);
    writeSession(box, other, 'other-old', { idleMs: 20 * HOUR });
    writeSession(box, sub, 'sub-old', { idleMs: 20 * HOUR });

    expect(rebuild(box, other, [], { OMC_AUTO_MEMORY: '' }).status).toBe(2);
    expect(calls(box)).toHaveLength(0);

    expect(run(box, ['consent', 'on', '--project', repo]).status).toBe(0);
    const first = rebuild(box, sub, ['--daily'], { OMC_AUTO_MEMORY: '' });
    expect(first.status).toBe(0);
    expect(JSON.parse(first.stdout).status).toBe('ok');
    const afterFirst = calls(box).length;
    expect(afterFirst).toBeGreaterThan(0);

    expect(JSON.parse(rebuild(box, worktree, ['--daily'], { OMC_AUTO_MEMORY: '' }).stdout).status).toBe('today');
    expect(JSON.parse(rebuild(box, repo, ['--daily'], { OMC_AUTO_MEMORY: '' }).stdout).status).toBe('today');
    expect(calls(box)).toHaveLength(afterFirst);
    expect(rebuild(box, other, [], { OMC_AUTO_MEMORY: '' }).status).toBe(2);
  }, 120000);

  it('OMC_AUTO_MEMORY=0 or false turns the rebuild off even with the consent of the project', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    expect(run(box, ['consent', 'on', '--project', box.project]).status).toBe(0);
    for (const value of ['0', 'false']) {
      expect(rebuild(box, box.project, [], { OMC_AUTO_MEMORY: value }).status).toBe(2);
    }
    expect(calls(box)).toHaveLength(0);
  }, 120000);

  it('private blocks never reach the model, with or without OMC_PRIVATE_TAGS', () => {
    const box = sandbox();
    writeSession(box, box.project, 'secret', { idleMs: 20 * HOUR, firstUser: 'Fix the build. <private>SECRET-PLAN-42</private>' });
    const result = rebuild(box, box.project, [], { OMC_PRIVATE_TAGS: '' });
    expect(result.status).toBe(0);
    const logged = JSON.stringify(calls(box));
    expect(logged).toContain('Fix the build');
    expect(logged).not.toContain('SECRET-PLAN-42');
  }, 120000);
});

describe('auto memory daily run and consent', () => {
  it('--daily runs once a local day: a second daily run finds the day marked and reads nothing; a manual rebuild has no daily limit', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    const first = rebuild(box, box.project, ['--daily']);
    expect(first.status).toBe(0);
    expect(JSON.parse(first.stdout).status).toBe('ok');
    writeSession(box, box.project, 'later', { idleMs: 20 * HOUR });
    const second = rebuild(box, box.project, ['--daily']);
    expect(second.status).toBe(0);
    expect(JSON.parse(second.stdout).status).toBe('today');
    expect(existsSync(join(storeOf(box, box.project), 'raw', 'later.md'))).toBe(false);
    const manual = rebuild(box, box.project);
    expect(JSON.parse(manual.stdout).status).toBe('ok');
    expect(existsSync(join(storeOf(box, box.project), 'raw', 'later.md'))).toBe(true);
  }, 120000);

  it('consent turns the rebuild on for its project; without consent and without the variable it exits with 2 and reads nothing', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    const off = rebuild(box, box.project, [], { OMC_AUTO_MEMORY: '' });
    expect(off.status).toBe(2);
    expect(calls(box)).toHaveLength(0);
    run(box, ['consent', 'on', '--project', box.project]);
    const on = rebuild(box, box.project, [], { OMC_AUTO_MEMORY: '' });
    expect(on.status).toBe(0);
    expect(calls(box).length).toBeGreaterThan(0);
  }, 120000);
});

describe('auto memory under OMC_MEMORY=1: the store follows the memory location', () => {
  const memory = { OMC_MEMORY: '1' };
  // The store of a project under omcRoot: <omcRoot>/auto-memory/<basename>-<sha256(realpath) first 16 hex characters>.
  const storeIn = (omcRoot, project) => {
    const hash = createHash('sha256').update(realpathSync(project)).digest('hex').slice(0, 16);
    return join(omcRoot, 'auto-memory', `${basename(project)}-${hash}`);
  };
  const git = (cwd, args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  };
  const jobsOf = (store) => JSON.parse(readFileSync(join(store, 'jobs.json'), 'utf8'));
  // The registry of a store with the working directory of one session taken out, as an earlier version wrote it.
  const withoutCwd = (store, sid) => {
    const jobs = jobsOf(store);
    delete jobs[sid].cwd;
    writeFileSync(join(store, 'jobs.json'), JSON.stringify(jobs, null, 2));
  };
  // The summary call among the calls made from index `from` on.
  const summaryCallFrom = (box, from) => calls(box).slice(from).find((call) => call.phase === 'summary');

  it('keeps the store in <folder>/.omc for a folder that is no repository, not in the home state root', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    const built = rebuild(box, box.project, [], memory);
    expect(built.status).toBe(0);
    expect(JSON.parse(built.stdout.trim()).extracted).toBe(1);
    expect(existsSync(join(storeIn(join(box.project, '.omc'), box.project), 'raw', 'old.md'))).toBe(true);
    expect(existsSync(storeOf(box, box.project))).toBe(false);
    expect(run(box, ['view', '--project', box.project], memory).stdout).toContain('Summary line.');
  }, 120000);

  it('shares the store of a repository with its linked worktree: a rebuild in the worktree is viewed from the main checkout', () => {
    const box = sandbox();
    const repo = join(box.root, 'repo');
    const worktree = join(box.root, 'linked');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-q', '--allow-empty', '-m', 'init']);
    git(repo, ['worktree', 'add', '-q', '-b', 'linked', worktree]);
    writeSession(box, worktree, 'old', { idleMs: 20 * HOUR });
    const built = rebuild(box, worktree, [], memory);
    expect(built.status).toBe(0);
    expect(JSON.parse(built.stdout.trim()).extracted).toBe(1);
    expect(run(box, ['view', '--project', repo], memory).stdout).toContain('Summary line.');
    expect(run(box, ['view', '--project', worktree], memory).stdout).toContain('Summary line.');
  }, 120000);

  it('reads the sessions of every checkout of a repository, each from the directory it ran in, and names each session once', () => {
    const box = sandbox();
    const repo = join(box.root, 'repo');
    const worktree = join(box.root, 'linked');
    const sub = join(repo, 'sub');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-q', '--allow-empty', '-m', 'init']);
    git(repo, ['worktree', 'add', '-q', '-b', 'linked', worktree]);
    mkdirSync(sub);
    writeSession(box, repo, 'main-old', { idleMs: 20 * HOUR });
    writeSession(box, worktree, 'linked-old', { idleMs: 20 * HOUR });
    writeSession(box, sub, 'sub-old', { idleMs: 20 * HOUR });
    expect(run(box, ['gaps', '--project', repo], memory).stdout.split('\n').filter(Boolean).sort()).toEqual(['linked-old', 'main-old', 'sub-old']);
    const built = rebuild(box, sub, [], memory);
    expect(built.status).toBe(0);
    expect(JSON.parse(built.stdout.trim()).extracted).toBe(3);
    expect(run(box, ['gaps', '--project', repo], memory).stdout.trim()).toBe('');
  }, 120000);

  it('a bare repository reads the sessions of its worktrees; its own entry in the listing is no checkout', () => {
    const box = sandbox();
    const repo = join(box.root, 'repo');
    const bare = join(box.root, 'bare.git');
    const worktree = join(box.root, 'linked');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-q', '--allow-empty', '-m', 'init']);
    git(box.root, ['clone', '-q', '--bare', repo, bare]);
    git(bare, ['worktree', 'add', '-q', '-b', 'linked', worktree]);
    writeSession(box, worktree, 'linked-old', { idleMs: 20 * HOUR });
    const built = rebuild(box, bare, [], memory);
    expect(built.status).toBe(0);
    expect(JSON.parse(built.stdout.trim()).extracted).toBe(1);
    expect(run(box, ['gaps', '--project', bare], memory).stdout.trim()).toBe('');
  }, 120000);

  it('under OMC_MEMORY=1 a promoted draft goes into the worktree the command runs in, not into the main checkout', () => {
    const box = sandbox();
    const repo = join(box.root, 'repo');
    const worktree = join(box.root, 'linked');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-q', '--allow-empty', '-m', 'init']);
    git(repo, ['worktree', 'add', '-q', '-b', 'linked', worktree]);
    writeSession(box, worktree, 'old', { idleMs: 20 * HOUR });
    const summary = 'Build notes.\nSKILLS:\n## release-checklist\nRun the tests before tagging.\n';
    expect(rebuild(box, worktree, [], { ...memory, FAKE_SUMMARY: summary }).status).toBe(0);
    expect(run(box, ['skills', 'list', '--project', worktree], memory).stdout).toContain('release-checklist');
    const promoted = run(box, ['skills', 'promote', 'release-checklist', '--project', worktree], memory);
    expect(promoted.status, promoted.stderr).toBe(0);
    expect(existsSync(join(worktree, '.omc', 'skills', 'release-checklist.md'))).toBe(true);
    expect(existsSync(join(repo, '.omc', 'skills', 'release-checklist.md'))).toBe(false);
  }, 120000);

  it('the security switch in the main checkout refuses a remote endpoint for a rebuild that runs in a linked worktree', () => {
    const box = sandbox();
    const repo = join(box.root, 'repo');
    const worktree = join(box.root, 'linked');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-q', '--allow-empty', '-m', 'init']);
    git(repo, ['worktree', 'add', '-q', '-b', 'linked', worktree]);
    mkdirSync(join(repo, '.claude'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const endpoints = join(box.root, 'endpoints.jsonc');
    writeFileSync(endpoints, JSON.stringify({ primary: 'main', profiles: { main: { baseUrl: 'https://example.test/v1', model: 'm1', keySlots: [1], remoteOk: true } } }));
    writeSession(box, worktree, 'old', { idleMs: 20 * HOUR });
    const result = rebuild(box, worktree, [], { ...memory, OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: endpoints, OMC_ENDPOINT_KEY_1: 'k1' });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('security.disableExternalLLM');
    expect(calls(box)).toHaveLength(0);
    expect(existsSync(join(repo, '.omc', 'auto-memory'))).toBe(false);
  }, 120000);

  it('a lean worker start outside a workspace leaves the memory block out; the same start without the lean mode shows it', () => {
    const box = sessionBox();
    const store = storeIn(join(box.project, '.omc'), box.project);
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, 'memory_summary.md'), 'Remembered decision.\n');
    const plain = sessionStart(box, box.project);
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout).toContain('[AUTO MEMORY]');
    const lean = sessionStart(box, box.project, { OMC_TEAM_WORKER: '1', OMC_WORKER_LEAN_START: '1' });
    expect(lean.status, lean.stderr).toBe(0);
    expect(lean.stdout).not.toContain('[AUTO MEMORY]');
  }, 120000);

  it('reads a session started in a deep subdirectory, and leaves out a neighbour with a similar name and a nested repository with its own memory', () => {
    const box = sandbox();
    const repo = join(box.root, 'repo');
    const deep = join(repo, 'a', 'b');
    const neighbour = join(box.root, 'repo-2');
    const nested = join(repo, 'vendor', 'lib');
    mkdirSync(deep, { recursive: true });
    mkdirSync(neighbour, { recursive: true });
    mkdirSync(nested, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-q', '--allow-empty', '-m', 'init']);
    git(nested, ['init', '-q']);
    writeSession(box, deep, 'deep-old', { idleMs: 20 * HOUR });
    writeSession(box, neighbour, 'neighbour-old', { idleMs: 20 * HOUR });
    writeSession(box, nested, 'nested-old', { idleMs: 20 * HOUR });
    expect(run(box, ['gaps', '--project', repo], memory).stdout.split('\n').filter(Boolean)).toEqual(['deep-old']);
    const built = rebuild(box, repo, [], memory);
    expect(built.status).toBe(0);
    expect(JSON.parse(built.stdout.trim()).extracted).toBe(1);
    expect(run(box, ['gaps', '--project', repo], memory).stdout.trim()).toBe('');
  }, 120000);

  it('a transcript directory shared by two projects whose paths encode to one name yields only the sessions of this project', () => {
    const box = sandbox();
    const own = join(box.root, 'a-b');
    const other = join(box.root, 'a', 'b');
    mkdirSync(own, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeSession(box, other, 'aaa-other', { idleMs: 20 * HOUR });
    writeSession(box, own, 'zzz-own', { idleMs: 20 * HOUR });
    expect(run(box, ['gaps', '--project', own], memory).stdout.split('\n').filter(Boolean)).toEqual(['zzz-own']);
    const built = rebuild(box, own, [], memory);
    expect(built.status).toBe(0);
    expect(JSON.parse(built.stdout.trim()).extracted).toBe(1);
    expect(existsSync(join(storeIn(join(own, '.omc'), own), 'raw', 'aaa-other.md'))).toBe(false);
  }, 120000);

  it('a session file without any cwd is left out, and the sessions after it in the same directory are still read', () => {
    const box = sandbox();
    writeSession(box, box.project, 'zzz-own', { idleMs: 20 * HOUR });
    const bare = join(transcriptDir(box, box.project), 'aaa-nocwd.jsonl');
    writeFileSync(bare, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'Fix the build.' } }) + '\n');
    const at = new Date(Date.now() - 20 * HOUR);
    utimesSync(bare, at, at);
    expect(run(box, ['gaps', '--project', box.project], memory).stdout.split('\n').filter(Boolean)).toEqual(['zzz-own']);
    const built = rebuild(box, box.project, [], memory);
    expect(built.status).toBe(0);
    expect(JSON.parse(built.stdout.trim()).extracted).toBe(1);
  }, 120000);

  it('a first line over 64 KiB that names its cwd after that limit still counts: the session is read', () => {
    const box = sandbox();
    const dir = transcriptDir(box, box.project);
    mkdirSync(dir, { recursive: true });
    // The head is ASCII, so its length is its byte length. The two-byte character starts at byte 65535 and ends after the first 64 KiB.
    const head = '{"type":"user","message":{"role":"user","content":"';
    const text = `${'a'.repeat(64 * 1024 - 1 - head.length)}${'ż'.repeat(40000)}`;
    const line = `${head}${text}"},"cwd":${JSON.stringify(realpathSync(box.project))}}`;
    const file = join(dir, 'long-first.jsonl');
    writeFileSync(file, `${line}\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Done.' } })}\n`);
    const at = new Date(Date.now() - 20 * HOUR);
    utimesSync(file, at, at);
    const built = rebuild(box, box.project, [], memory);
    expect(built.status).toBe(0);
    expect(JSON.parse(built.stdout.trim()).extracted).toBe(1);
    expect(existsSync(join(storeIn(join(box.project, '.omc'), box.project), 'raw', 'long-first.md'))).toBe(true);
  }, 120000);

  it('an old extract of a session in a subdirectory with the security switch is not summarized: the run goes on for a remote endpoint', () => {
    const box = sandbox();
    const repo = join(box.root, 'repo');
    const deep = join(repo, 'a', 'b');
    mkdirSync(deep, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-q', '--allow-empty', '-m', 'init']);
    writeSession(box, deep, 'deep-old', { idleMs: 20 * HOUR });
    expect(rebuild(box, repo, [], memory).status).toBe(0);
    expect(calls(box)).toHaveLength(2);
    // Outside the idle window: the session is not read again, only its extract is summarized.
    const file = join(transcriptDir(box, deep), 'deep-old.jsonl');
    const old = new Date(Date.now() - 40 * 24 * HOUR);
    utimesSync(file, old, old);
    mkdirSync(join(deep, '.claude'), { recursive: true });
    writeFileSync(join(deep, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const endpoints = join(box.root, 'endpoints.jsonc');
    writeFileSync(endpoints, JSON.stringify({ primary: 'main', profiles: { main: { baseUrl: 'https://example.test/v1', model: 'm1', keySlots: [1], remoteOk: true } } }));
    const store = storeIn(join(repo, '.omc'), repo);
    rmSync(join(store, 'memory_summary.md'));
    const result = rebuild(box, repo, [], { ...memory, OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: endpoints, OMC_ENDPOINT_KEY_1: 'k1' });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({ extracted: 0, summaryFailed: false, unavailable: false });
    expect(result.stderr).not.toContain('security.disableExternalLLM');
    expect(calls(box)).toHaveLength(2);
    expect(existsSync(join(store, 'memory_summary.md'))).toBe(false);
  }, 120000);

  it('an extract whose transcript is gone keeps the working directory its registry entry names, and a later summary still reads it', () => {
    const box = sandbox();
    writeSession(box, box.project, 'gone-old', { idleMs: 20 * HOUR });
    expect(rebuild(box, box.project, [], memory).status).toBe(0);
    const store = storeIn(join(box.project, '.omc'), box.project);
    expect(jobsOf(store)['gone-old'].cwd).toBe(realpathSync(box.project));
    rmSync(join(transcriptDir(box, box.project), 'gone-old.jsonl'));
    writeSession(box, box.project, 'fresh-new', { idleMs: 20 * HOUR });
    const before = calls(box).length;
    const again = rebuild(box, box.project, [], memory);
    expect(again.status).toBe(0);
    expect(JSON.parse(again.stdout.trim()).extracted).toBe(1);
    const summary = summaryCallFrom(box, before);
    expect(summary.prompt).toContain('<extract name="gone-old">');
    expect(summary.prompt).toContain('<extract name="fresh-new">');
  }, 120000);

  it('on the claude backend an extract whose transcript is gone and whose registry entry names no cwd is still summarized', () => {
    const box = sandbox();
    writeSession(box, box.project, 'gone-old', { idleMs: 20 * HOUR });
    expect(rebuild(box, box.project, [], memory).status).toBe(0);
    const store = storeIn(join(box.project, '.omc'), box.project);
    expect(existsSync(join(store, 'raw', 'gone-old.md'))).toBe(true);
    withoutCwd(store, 'gone-old');
    rmSync(join(transcriptDir(box, box.project), 'gone-old.jsonl'));
    rmSync(join(store, 'memory_summary.md'));
    const before = calls(box).length;
    const again = rebuild(box, box.project, [], memory);
    expect(again.status).toBe(0);
    expect(summaryCallFrom(box, before).prompt).toContain('<extract name="gone-old">');
    expect(existsSync(join(store, 'memory_summary.md'))).toBe(true);
  }, 120000);

  it('on the claude backend an extract of a session that names no cwd stays in the summary when a later session is summarized', () => {
    const box = sandbox();
    const dir = transcriptDir(box, box.project);
    mkdirSync(dir, { recursive: true });
    const bare = join(dir, 'nocwd-old.jsonl');
    writeFileSync(bare, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fix the build.' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done: the build uses tabs.' }] } }),
    ].join('\n') + '\n');
    const at = new Date(Date.now() - 20 * HOUR);
    utimesSync(bare, at, at);
    const off = { OMC_MEMORY: '' };
    expect(rebuild(box, box.project, [], off).status).toBe(0);
    writeSession(box, box.project, 'fresh', { idleMs: 20 * HOUR });
    const before = calls(box).length;
    expect(rebuild(box, box.project, [], off).status).toBe(0);
    const summary = summaryCallFrom(box, before);
    expect(summary.prompt).toContain('<extract name="nocwd-old">');
    expect(summary.prompt).toContain('<extract name="fresh">');
  }, 120000);

  it('a session whose worktree is removed keeps its extract in the summary while its transcript is there', () => {
    const box = sandbox();
    const repo = join(box.root, 'repo');
    const sibling = join(box.root, 'repo-x');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-q', '--allow-empty', '-m', 'init']);
    git(repo, ['worktree', 'add', '-q', '-b', 'sibling', sibling]);
    writeSession(box, sibling, 'sibling-old', { idleMs: 20 * HOUR });
    const transcript = join(transcriptDir(box, sibling), 'sibling-old.jsonl');
    expect(rebuild(box, repo, [], memory).status).toBe(0);
    const store = storeIn(join(repo, '.omc'), repo);
    expect(existsSync(join(store, 'raw', 'sibling-old.md'))).toBe(true);
    git(repo, ['worktree', 'remove', sibling]);
    expect(existsSync(sibling)).toBe(false);
    expect(existsSync(transcript)).toBe(true);
    rmSync(join(store, 'memory_summary.md'));
    const before = calls(box).length;
    expect(rebuild(box, repo, [], memory).status).toBe(0);
    expect(summaryCallFrom(box, before).prompt).toContain('<extract name="sibling-old">');
    expect(existsSync(join(store, 'memory_summary.md'))).toBe(true);
  }, 120000);

  it('an extract whose transcript is gone is not sent when its kept directory has the security switch: the run goes on for a remote endpoint', () => {
    const box = sandbox();
    const repo = join(box.root, 'repo');
    const deep = join(repo, 'a', 'b');
    mkdirSync(deep, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-q', '--allow-empty', '-m', 'init']);
    writeSession(box, deep, 'deep-gone', { idleMs: 20 * HOUR });
    expect(rebuild(box, repo, [], memory).status).toBe(0);
    rmSync(join(transcriptDir(box, deep), 'deep-gone.jsonl'));
    mkdirSync(join(deep, '.claude'), { recursive: true });
    writeFileSync(join(deep, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const endpoints = join(box.root, 'endpoints.jsonc');
    writeFileSync(endpoints, JSON.stringify({ primary: 'main', profiles: { main: { baseUrl: 'https://example.test/v1', model: 'm1', keySlots: [1], remoteOk: true } } }));
    const store = storeIn(join(repo, '.omc'), repo);
    rmSync(join(store, 'memory_summary.md'));
    const before = calls(box).length;
    const result = rebuild(box, repo, [], { ...memory, OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: endpoints, OMC_ENDPOINT_KEY_1: 'k1' });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({ extracted: 0, summaryFailed: false, unavailable: false });
    expect(result.stderr).not.toContain('security.disableExternalLLM');
    expect(calls(box)).toHaveLength(before);
    expect(existsSync(join(store, 'memory_summary.md'))).toBe(false);
  }, 120000);

  it('an entry written before the working directory was kept gets it from its transcript while the transcript is there', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old-entry', { idleMs: 20 * HOUR });
    expect(rebuild(box, box.project, [], memory).status).toBe(0);
    const store = storeIn(join(box.project, '.omc'), box.project);
    withoutCwd(store, 'old-entry');
    rmSync(join(store, 'memory_summary.md'));
    expect(rebuild(box, box.project, [], memory).status).toBe(0);
    expect(jobsOf(store)['old-entry'].cwd).toBe(realpathSync(box.project));
    rmSync(join(transcriptDir(box, box.project), 'old-entry.jsonl'));
    rmSync(join(store, 'memory_summary.md'));
    const before = calls(box).length;
    expect(rebuild(box, box.project, [], memory).status).toBe(0);
    expect(summaryCallFrom(box, before).prompt).toContain('<extract name="old-entry">');
  }, 120000);

  it('without OMC_MEMORY the shared transcript directory is read whole, as before: every session in it is listed, with or without a cwd', () => {
    const box = sandbox();
    const own = join(box.root, 'a-b');
    const other = join(box.root, 'a', 'b');
    mkdirSync(own, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeSession(box, other, 'aaa-other', { idleMs: 20 * HOUR });
    writeSession(box, own, 'zzz-own', { idleMs: 20 * HOUR });
    const bare = join(transcriptDir(box, own), 'mmm-nocwd.jsonl');
    writeFileSync(bare, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'Fix the build.' } }) + '\n');
    const at = new Date(Date.now() - 20 * HOUR);
    utimesSync(bare, at, at);
    const off = { OMC_MEMORY: '' };
    expect(run(box, ['gaps', '--project', own], off).stdout.split('\n').filter(Boolean).sort()).toEqual(['aaa-other', 'mmm-nocwd', 'zzz-own']);
    const built = rebuild(box, own, [], off);
    expect(built.status).toBe(0);
    expect(JSON.parse(built.stdout.trim()).extracted).toBe(3);
  }, 120000);

  it('a session in a subdirectory with the security switch is not read: the run goes on for a remote endpoint', () => {
    const box = sandbox();
    const repo = join(box.root, 'repo');
    const deep = join(repo, 'a', 'b');
    mkdirSync(deep, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-q', '--allow-empty', '-m', 'init']);
    mkdirSync(join(deep, '.claude'), { recursive: true });
    writeFileSync(join(deep, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const endpoints = join(box.root, 'endpoints.jsonc');
    writeFileSync(endpoints, JSON.stringify({ primary: 'main', profiles: { main: { baseUrl: 'https://example.test/v1', model: 'm1', keySlots: [1], remoteOk: true } } }));
    writeSession(box, deep, 'deep-old', { idleMs: 20 * HOUR });
    const result = rebuild(box, repo, [], { ...memory, OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: endpoints, OMC_ENDPOINT_KEY_1: 'k1' });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({ extracted: 0, summaryFailed: false, unavailable: false });
    expect(result.stderr).not.toContain('security.disableExternalLLM');
    expect(calls(box)).toHaveLength(0);
    expect(existsSync(join(storeIn(join(repo, '.omc'), repo), 'raw'))).toBe(false);
  }, 120000);

  it('names an earlier store of a folder without reading or removing it: view and clear print its path', () => {
    const box = sandbox();
    const earlier = storeOf(box, box.project);
    mkdirSync(earlier, { recursive: true });
    writeFileSync(join(earlier, 'memory_summary.md'), 'Earlier summary.\n');
    const viewed = run(box, ['view', '--project', box.project], memory);
    expect(viewed.status).toBe(0);
    expect(viewed.stdout).toContain(earlier);
    expect(viewed.stdout).not.toContain('Earlier summary.');
    const cleared = run(box, ['clear', '--project', box.project], memory);
    expect(cleared.status).toBe(0);
    expect(cleared.stdout).toContain(earlier);
    expect(readFileSync(join(earlier, 'memory_summary.md'), 'utf8')).toBe('Earlier summary.\n');
  });

  it('refuses a home directory: nothing is read, written or started, and the command says why', () => {
    const box = sandbox();
    mkdirSync(box.home, { recursive: true });
    writeSession(box, box.home, 'old', { idleMs: 20 * HOUR });
    const rebuilt = rebuild(box, box.home, [], memory);
    expect(rebuilt.status).toBe(2);
    expect(rebuilt.stderr).toContain('did not run');
    expect(calls(box)).toHaveLength(0);
    expect(existsSync(join(box.home, '.omc'))).toBe(false);
    const viewed = run(box, ['view', '--project', box.home], memory);
    expect(viewed.status).toBe(2);
    expect(viewed.stderr).toContain('did not run');
  });

  it('a session start in a refused home directory launches no rebuild, while the same start in a folder launches one', async () => {
    const box = sessionBox();
    mkdirSync(box.home, { recursive: true });
    writeSession(box, box.home, 'old', { idleMs: 20 * HOUR });
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    const atHome = sessionStart(box, box.home);
    expect(atHome.status, atHome.stderr).toBe(0);
    expect(rebuildSpawns(box)).toHaveLength(0);
    expect(existsSync(join(box.home, '.omc', 'auto-memory'))).toBe(false);
    expect(calls(box)).toHaveLength(0);

    const inFolder = sessionStart(box, box.project);
    expect(inFolder.status, inFolder.stderr).toBe(0);
    expect(rebuildSpawns(box)).toHaveLength(1);
    expect(await waitFor(() => existsSync(join(storeIn(join(box.project, '.omc'), box.project), 'memory_summary.md')), 60000)).toBe(true);
  }, 120000);

  it('two session starts on one day make one refresh in the memory store', async () => {
    const box = sessionBox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    const store = storeIn(join(box.project, '.omc'), box.project);
    expect(sessionStart(box, box.project).status).toBe(0);
    expect(await waitFor(() => existsSync(join(store, 'memory_summary.md')), 60000)).toBe(true);
    // The day mark sits in the store the rebuild wrote, so the second start on the same day launches no rebuild.
    expect(sessionStart(box, box.project).status).toBe(0);
    await delay(1500);
    expect(rebuildSpawns(box)).toHaveLength(1);
    const phases = calls(box).map((call) => call.phase);
    expect(phases.filter((phase) => phase === 'extract')).toHaveLength(1);
    expect(phases.filter((phase) => phase === 'summary')).toHaveLength(1);
  }, 120000);
});

describe('auto memory pipeline: one record per session, off-record, clear and the events database', () => {
  const MEMORY = { OMC_MEMORY: '1' };
  const OFF = { OMC_MEMORY: '' };
  // The store of a folder that is no repository under OMC_MEMORY=1: <folder>/.omc/auto-memory/<name>-<sha256(realpath) first 16 hex characters>.
  const storeAt = (box) => {
    const hash = createHash('sha256').update(realpathSync(box.project)).digest('hex').slice(0, 16);
    return join(box.project, '.omc', 'auto-memory', `${basename(box.project)}-${hash}`);
  };
  const logDirOf = (box) => join(box.root, 'jev');
  // The marker a switch to off-record writes for a session (see off-record-gate.mjs).
  const markOffRecord = (box, sid) => {
    mkdirSync(join(logDirOf(box), 'off-record'), { recursive: true });
    writeFileSync(join(logDirOf(box), 'off-record', sid), '');
  };
  // An observer batch in the events database of the memory location, written as the observer writes it.
  const seedObserver = (box, sid, text) => {
    const db = openEvents(join(box.project, '.omc'));
    try {
      expect(insertSummary(db, sid, Date.now() - HOUR, { investigated: text, learned: '', completed: '', notes: '' }, box.project)).not.toBeNull();
    } finally {
      closeEvents(db);
    }
  };
  const extractCalls = (box) => calls(box).filter((call) => call.phase === 'extract');
  const summaryCalls = (box) => calls(box).filter((call) => call.phase === 'summary');

  it('an observer session is not sent to the model, and its batches go into the summary instead', () => {
    const box = sandbox();
    writeSession(box, box.project, 'observed', { idleMs: 20 * HOUR, firstUser: 'OBSERVED-TRANSCRIPT' });
    writeSession(box, box.project, 'plain', { idleMs: 21 * HOUR, firstUser: 'PLAIN-TRANSCRIPT' });
    seedObserver(box, 'observed', 'OBSERVER-BATCH-TEXT');
    const result = rebuild(box, box.project, [], MEMORY);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({ extracted: 1, skipped: 1 });
    expect(extractCalls(box)).toHaveLength(1);
    expect(extractCalls(box)[0].prompt).toContain('PLAIN-TRANSCRIPT');
    expect(extractCalls(box)[0].prompt).not.toContain('OBSERVED-TRANSCRIPT');
    expect(summaryCalls(box)).toHaveLength(1);
    expect(summaryCalls(box)[0].prompt).toContain('OBSERVER-BATCH-TEXT');
    expect(existsSync(join(storeAt(box), 'raw', 'observed.md'))).toBe(false);
    expect(readFileSync(join(storeAt(box), 'MEMORY.md'), 'utf8')).toContain('- observed: OBSERVER-BATCH-TEXT');
    const db = openEvents(join(box.project, '.omc'), { create: false });
    try {
      expect(sessionSummaryAccess(db, 'observed', 'extract')).toMatchObject({ allowed: false, owner: 'observer' });
    } finally {
      closeEvents(db);
    }
  }, 120000);

  it('an observer session older than 30 days stays in the summary, from its batches, when the next extract is summarized', () => {
    const box = sandbox();
    writeSession(box, box.project, 'observed', { idleMs: 20 * HOUR, firstUser: 'OBSERVED-TRANSCRIPT' });
    writeSession(box, box.project, 'plain', { idleMs: 21 * HOUR, firstUser: 'PLAIN-TRANSCRIPT' });
    seedObserver(box, 'observed', 'OBSERVER-LONG-LIVED');
    expect(rebuild(box, box.project, [], MEMORY).status).toBe(0);
    expect(summaryCalls(box).at(-1).prompt).toContain('OBSERVER-LONG-LIVED');
    // The transcript is 40 days old now: out of the window, while the observer still owns the session.
    const old = new Date(Date.now() - 40 * 24 * HOUR);
    utimesSync(join(transcriptDir(box, box.project), 'observed.jsonl'), old, old);
    writeSession(box, box.project, 'next', { idleMs: 13 * HOUR, firstUser: 'NEXT-TRANSCRIPT' });
    const summariesBefore = summaryCalls(box).length;
    const result = rebuild(box, box.project, [], MEMORY);
    expect(result.status, result.stderr).toBe(0);
    expect(extractCalls(box).some((call) => call.prompt.includes('NEXT-TRANSCRIPT'))).toBe(true);
    expect(summaryCalls(box)).toHaveLength(summariesBefore + 1);
    expect(summaryCalls(box).at(-1).prompt).toContain('OBSERVER-LONG-LIVED');
    expect(readFileSync(join(storeAt(box), 'MEMORY.md'), 'utf8')).toContain('- observed: OBSERVER-LONG-LIVED');
  }, 120000);

  it('a session switched off-record while its model call runs is not written, and no summary is built from it', () => {
    const box = sandbox();
    writeSession(box, box.project, 'switching', { idleMs: 20 * HOUR });
    const result = rebuild(box, box.project, [], { ...MEMORY, OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDirOf(box), FAKE_SWITCH_SID: 'switching' });
    expect(result.status, result.stderr).toBe(0);
    expect(extractCalls(box)).toHaveLength(1);
    expect(existsSync(join(storeAt(box), 'raw', 'switching.md'))).toBe(false);
    expect(summaryCalls(box)).toHaveLength(0);
    expect(existsSync(join(storeAt(box), 'memory_summary.md'))).toBe(false);
  }, 120000);

  it('a session switched off-record after the summary was written is cut out at the next rebuild, without a new extract', () => {
    const box = sandbox();
    writeSession(box, box.project, 'first', { idleMs: 19 * HOUR });
    writeSession(box, box.project, 'second', { idleMs: 20 * HOUR });
    expect(rebuild(box, box.project, [], OFF).status).toBe(0);
    const store = storeOf(box, box.project);
    expect(readFileSync(join(store, 'MEMORY.md'), 'utf8')).toContain('- second:');
    markOffRecord(box, 'second');
    const again = rebuild(box, box.project, [], { ...OFF, OMC_JEV_LOG_DIR: logDirOf(box) });
    expect(again.status, again.stderr).toBe(0);
    const index = readFileSync(join(store, 'MEMORY.md'), 'utf8');
    expect(index).toContain('- first:');
    expect(index).not.toContain('second');
    expect(readFileSync(join(store, 'memory_summary.md'), 'utf8')).toContain('Summary line.');
    expect(extractCalls(box)).toHaveLength(2);
    expect(summaryCalls(box)).toHaveLength(2);
  }, 120000);

  it('when the last extract goes off-record, the summary and its index go too, without the memory switch', () => {
    const box = sandbox();
    writeSession(box, box.project, 'only', { idleMs: 20 * HOUR });
    expect(rebuild(box, box.project, [], OFF).status).toBe(0);
    const store = storeOf(box, box.project);
    expect(existsSync(join(store, 'MEMORY.md'))).toBe(true);
    markOffRecord(box, 'only');
    expect(rebuild(box, box.project, [], { ...OFF, OMC_JEV_LOG_DIR: logDirOf(box) }).status).toBe(0);
    expect(existsSync(join(store, 'memory_summary.md'))).toBe(false);
    expect(existsSync(join(store, 'MEMORY.md'))).toBe(false);
    expect(summaryCalls(box)).toHaveLength(1);
  }, 120000);

  it('a deleted session that was the only input leaves neither the summary nor its index behind', () => {
    const box = sandbox();
    writeSession(box, box.project, 'observed', { idleMs: 20 * HOUR, firstUser: 'OBSERVED-TRANSCRIPT' });
    seedObserver(box, 'observed', 'OBSERVER-DELETED-TEXT');
    expect(rebuild(box, box.project, [], MEMORY).status).toBe(0);
    expect(readFileSync(join(storeAt(box), 'MEMORY.md'), 'utf8')).toContain('- observed: OBSERVER-DELETED-TEXT');
    const db = openEvents(join(box.project, '.omc'));
    try {
      deleteSessionSummary(db, 'observed');
    } finally {
      closeEvents(db);
    }
    const summariesBefore = summaryCalls(box).length;
    const result = rebuild(box, box.project, [], MEMORY);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({ extracted: 0, skipped: 0 });
    expect(summaryCalls(box)).toHaveLength(summariesBefore);
    expect(existsSync(join(storeAt(box), 'memory_summary.md'))).toBe(false);
    expect(existsSync(join(storeAt(box), 'MEMORY.md'))).toBe(false);
  }, 120000);

  it('clear under the memory switch removes the extracts of the project from the events database and keeps the observer batches', () => {
    const box = sandbox();
    writeSession(box, box.project, 'extracted', { idleMs: 20 * HOUR });
    writeSession(box, box.project, 'observed', { idleMs: 21 * HOUR });
    seedObserver(box, 'observed', 'OBSERVER-KEPT');
    expect(rebuild(box, box.project, [], MEMORY).status).toBe(0);
    expect(existsSync(join(storeAt(box), 'raw', 'extracted.md'))).toBe(true);
    const cleared = run(box, ['clear', '--project', box.project], MEMORY);
    expect(cleared.status, cleared.stderr).toBe(0);
    expect(cleared.stdout).toContain('stay');
    expect(existsSync(storeAt(box))).toBe(false);
    const db = openEvents(join(box.project, '.omc'), { create: false });
    try {
      expect(sessionSummaryAccess(db, 'extracted', 'extract').deleted).toBe(true);
      expect(summaryRows(db).map((row) => row.session)).toEqual(['observed']);
      const observed = sessionSummaryRows(db).find((row) => row.session === 'observed');
      expect(observed.batches.map((batch) => batch.investigated)).toEqual(['OBSERVER-KEPT']);
    } finally {
      closeEvents(db);
    }
  }, 120000);

  it('clear deletes only the extract of a session, keeps its observer batches, and refuses a later import of that extract', () => {
    const box = sandbox();
    writeSession(box, box.project, 'both', { idleMs: 20 * HOUR });
    expect(rebuild(box, box.project, [], MEMORY).status).toBe(0);
    const omcRoot = join(box.project, '.omc');
    // The writers never give a batch to a session the extract producer owns, so the batch is written to the table directly.
    const seeded = openEvents(omcRoot, { create: false });
    try {
      expect(sessionSummaryAccess(seeded, 'both', 'extract')).toMatchObject({ owner: 'extract' });
      seeded.prepare('INSERT INTO summaries (session, ts, investigated, learned, completed, notes) VALUES (?, ?, ?, ?, ?, ?)')
        .run('both', Date.now() - HOUR, 'BATCH-KEPT', '', '', '');
    } finally {
      closeEvents(seeded);
    }
    const cleared = run(box, ['clear', '--project', box.project], MEMORY);
    expect(cleared.status, cleared.stderr).toBe(0);
    const db = openEvents(omcRoot, { create: false });
    try {
      expect(sessionSummaryAccess(db, 'both', 'extract')).toMatchObject({ owner: 'extract', deleted: true });
      expect(db.prepare('SELECT extract FROM session_summaries WHERE session = ?').get('both').extract).toBe('');
      expect(summaryRows(db).map((row) => row.investigated)).toEqual(['BATCH-KEPT']);
    } finally {
      closeEvents(db);
    }
    // The raw file of the deleted extract is found again: the import refuses it, and the record stays without an extract.
    const store = storeAt(box);
    mkdirSync(join(store, 'raw'), { recursive: true });
    writeFileSync(join(store, 'raw', 'both.md'), 'RESTORED-EXTRACT\n');
    const extractCallsBefore = extractCalls(box).length;
    const again = rebuild(box, box.project, [], MEMORY);
    expect(again.status, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout.trim()).imported).toBe(0);
    expect(extractCalls(box)).toHaveLength(extractCallsBefore);
    const after = openEvents(omcRoot, { create: false });
    try {
      expect(after.prepare('SELECT extract FROM session_summaries WHERE session = ?').get('both').extract).toBe('');
      expect(sessionSummaryAccess(after, 'both', 'extract').deleted).toBe(true);
      expect(summaryRows(after).map((row) => row.investigated)).toEqual(['BATCH-KEPT']);
    } finally {
      closeEvents(after);
    }
  }, 120000);

  it('a query of the events database that fails before a model call: no model call, the report names the error', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    // The file still opens, but the session records lose a column that the reads of the queue need, so the first read fails.
    const db = openEvents(join(box.project, '.omc'));
    try {
      db.exec('ALTER TABLE session_summaries DROP COLUMN deleted_at');
    } finally {
      closeEvents(db);
    }
    const broken = rebuild(box, box.project, [], MEMORY);
    expect(broken.status, broken.stderr).toBe(0);
    const report = JSON.parse(broken.stdout.trim());
    expect(report).toMatchObject({ unavailable: true, extracted: 0 });
    expect(report.importError).toEqual(expect.any(String));
    expect(calls(box)).toHaveLength(0);
  }, 120000);

  it('a database that cannot be opened: no model call, the report names the error, and the next run imports once the database works', () => {
    const box = sandbox();
    writeSession(box, box.project, 'old', { idleMs: 20 * HOUR });
    const file = join(box.project, '.omc', 'state', 'observations', 'events.db');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'not a database');
    const broken = rebuild(box, box.project, [], MEMORY);
    expect(broken.status, broken.stderr).toBe(0);
    const brokenReport = JSON.parse(broken.stdout.trim());
    expect(brokenReport).toMatchObject({ unavailable: true });
    expect(brokenReport.importError).toEqual(expect.any(String));
    expect(calls(box)).toHaveLength(0);
    rmSync(file, { force: true });
    const fixed = rebuild(box, box.project, [], MEMORY);
    expect(fixed.status, fixed.stderr).toBe(0);
    const fixedReport = JSON.parse(fixed.stdout.trim());
    expect(fixedReport.importError).toBeUndefined();
    expect(fixedReport.imported).toBe(1);
    expect(extractCalls(box)).toHaveLength(1);
  }, 120000);

  it('view shows no summary that names a session switched off-record, before any rebuild runs again', () => {
    const box = sandbox();
    writeSession(box, box.project, 'only', { idleMs: 20 * HOUR });
    expect(rebuild(box, box.project, [], OFF).status).toBe(0);
    expect(run(box, ['view', '--project', box.project], OFF).stdout).toContain('Summary line.');
    markOffRecord(box, 'only');
    const viewed = run(box, ['view', '--project', box.project], { ...OFF, OMC_JEV_LOG_DIR: logDirOf(box) });
    expect(viewed.status, viewed.stderr).toBe(0);
    expect(viewed.stdout).not.toContain('Summary line.');
    expect(viewed.stdout).toContain('no autonomous memory summary');
  }, 120000);
});

describe('auto memory git calls and the summary index', () => {
  const memory = { OMC_MEMORY: '' };
  // Counts the git calls of the pipeline process: the git helpers of the scripts run through execFileSync or spawnSync.
  const GIT_COUNTER = `'use strict';
const { appendFileSync } = require('node:fs');
const childProcess = require('node:child_process');
for (const name of ['execFileSync', 'spawnSync']) {
  const original = childProcess[name];
  childProcess[name] = function countedGit(command, ...rest) {
    if (command === 'git' && process.env.GIT_COUNT_LOG) appendFileSync(process.env.GIT_COUNT_LOG, 'git\\n');
    return original.call(this, command, ...rest);
  };
}
require('node:module').syncBuiltinESMExports();
`;
  const git = (cwd, args) => {
    const result = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  };

  // A repository with `count` sessions in its root, each idle for 20 hours or more.
  function repoWithSessions(count) {
    const box = sandbox();
    const repo = join(box.root, 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q']);
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'init']);
    for (let index = 0; index < count; index += 1) writeSession(box, repo, `git-${index}`, { idleMs: (20 + index) * HOUR });
    return { box, repo };
  }

  // The pipeline run with the git counter preloaded: its result and the number of git calls it made.
  function runCountingGit(box, args, extraEnv) {
    const preload = join(box.root, 'git-counter.cjs');
    writeFileSync(preload, GIT_COUNTER);
    const log = join(box.root, 'git-calls.log');
    rmSync(log, { force: true });
    const result = run(box, args, { ...extraEnv, NODE_OPTIONS: `--require "${preload.replace(/\\/g, '/')}"`, GIT_COUNT_LOG: log });
    const count = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0;
    return { result, count };
  }

  it('without the memory switch and with no remote address, the sessions of one directory make no git call', () => {
    const counted = [1, 4].map((count) => {
      const { box, repo } = repoWithSessions(count);
      const { result, count: gitCalls } = runCountingGit(box, ['--rebuild', '--project', repo], memory);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout.trim()).extracted).toBe(count);
      return gitCalls;
    });
    expect(counted[1]).toBe(counted[0]);
  }, 120000);

  it('with a remote address, the git calls of a run do not grow with the sessions of one directory', () => {
    const counted = [1, 4].map((count) => {
      const { box, repo } = repoWithSessions(count);
      const endpoints = join(box.root, 'endpoints.jsonc');
      writeFileSync(endpoints, JSON.stringify({ primary: 'main', profiles: { main: { baseUrl: 'https://example.test/v1', model: 'm1', keySlots: [1], remoteOk: true } } }));
      const { result, count: gitCalls } = runCountingGit(box, ['--rebuild', '--project', repo], { ...memory, OMC_BACKGROUND_BACKEND: 'endpoint', OMC_ENDPOINT_PROFILES_FILE: endpoints, OMC_ENDPOINT_KEY_1: 'k1' });
      expect(result.status).toBe(0);
      return gitCalls;
    });
    // The remote run reads the git top level of its directory, so a zero count would mean the counter saw nothing.
    expect(counted[0]).toBeGreaterThan(0);
    expect(counted[1]).toBe(counted[0]);
  }, 120000);

  it('a summary answer with no summary text leaves the index as it was, so the next rebuild asks for the summary again', () => {
    const box = sandbox();
    writeSession(box, box.project, 'first-a', { idleMs: 20 * HOUR });
    expect(rebuild(box, box.project, [], memory).status).toBe(0);
    const store = storeOf(box, box.project);
    expect(readFileSync(join(store, 'MEMORY.md'), 'utf8')).toContain('first-a');
    writeSession(box, box.project, 'fresh-b', { idleMs: 20 * HOUR });
    const blank = rebuild(box, box.project, [], { ...memory, FAKE_SUMMARY: 'SKILLS:' });
    expect(blank.status).toBe(0);
    expect(JSON.parse(blank.stdout.trim()).extracted).toBe(1);
    expect(readFileSync(join(store, 'MEMORY.md'), 'utf8')).toContain('first-a');
    expect(readFileSync(join(store, 'MEMORY.md'), 'utf8')).not.toContain('fresh-b');
    expect(rebuild(box, box.project, [], memory).status).toBe(0);
    expect(readFileSync(join(store, 'MEMORY.md'), 'utf8')).toContain('fresh-b');
  }, 120000);
});
