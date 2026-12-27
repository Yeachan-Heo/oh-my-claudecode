/* global process, setTimeout, URL */
// provider-task: the doctor smoke test and the task lifecycle (start, status, result, kill, list) on fakes: the fake `omc`
// (OMC_PROVIDER_TASK_OMC_BIN), the fake `provider-team` (OMC_PROVIDER_TASK_TEAM_BIN), the fake `claude` of the doctor
// (OMC_PROVIDER_CLAUDE_BIN), a loopback quota endpoint and a key file. No network beyond loopback, no real key.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLACEHOLDER_KEY, fakeQuotaServer, makeTmp, waitProcessGone, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const SCRIPTS = fileURLToPath(new URL('../../../scripts/provider/', import.meta.url));
const TASK = join(SCRIPTS, 'provider-task.cjs');
const RESULT_MODULE = join(SCRIPTS, 'lib', 'task-result.cjs');
const LOG_MODULE = join(SCRIPTS, 'provider-task-log.cjs');
const STATE_ROOT = require('../../../scripts/lib/state-root.cjs');
const QUOTA_URL = 'https://quota.acme.example/api/monitor/usage/quota/limit';
const KEY = PLACEHOLDER_KEY;
const js = JSON.stringify;
const limit5h = (percentage) => ({ type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage, nextResetTime: Date.now() + 3600_000 });
const limitWeek = (percentage) => ({ type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage, nextResetTime: Date.now() + 3 * 86400_000 });
// check(condition, message): the condition must be true; the message is shown on failure.
const check = (condition, message) => expect(Boolean(condition), typeof message === 'function' ? message() : message).toBe(true);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const waitFor = async (condition, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (condition()) return true; await sleep(50); }
  return condition();
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); } };
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid; // an ended process: its pid is dead
const slugLocal = (t) => { const c = t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, ''); return c.slice(0, 30).replace(/^-|-$/g, '') || 'team-task'; };
const startTimeOf = (pid) => {
  try {
    const t = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(t.slice(t.lastIndexOf(')') + 2).split(' ')[19]);
  } catch { return null; }
};
const livePeer = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 100)'], { stdio: 'ignore' });

// A real answer of `claude -p --output-format json`: no model field at the top level, the model is the key of modelUsage.
const REAL_DOCTOR_ANSWER = { duration_api_ms: 2392, stop_reason: 'end_turn', session_id: '00000000-0000-0000-0000-000000000000', total_cost_usd: 0.01146, usage: { input_tokens: 46, cache_creation_input_tokens: 0, cache_read_input_tokens: 21760, output_tokens: 14, service_tier: 'standard' }, modelUsage: { 'acme-small[1m]': { inputTokens: 46, outputTokens: 14, cacheReadInputTokens: 21760, cacheCreationInputTokens: 0, costUSD: 0.01146, contextWindow: 1000000, maxOutputTokens: 32000, provider: 'firstParty' } }, permission_denials: [], terminal_reason: 'completed', is_error: false, num_turns: 1, subtype: 'success', result: 'ok', type: 'result', duration_ms: 3153 };

describe.skipIf(process.platform === 'win32')('provider-task', () => {
  let tmp;
  let bin;
  let FAKE_OMC;
  let FAKE_TEAM;
  let FAKE_DOCTOR;
  let sharedQuota;
  let savedEnv;
  let nr = 0;

  beforeAll(async () => {
    tmp = makeTmp('provider-task-');
    bin = join(tmp.dir, 'bin');
    mkdirSync(bin, { recursive: true });
    // Fake omc: logs the calls to OMC_FAKE_LOG (JSONL), answers from the scenario file OMC_FAKE_SCENARIO; at shutdown it checks the field killed of the task file.
    FAKE_OMC = join(bin, 'omc-fake.cjs');
    writeFileSync(FAKE_OMC, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (process.env.OMC_FAKE_LOG) fs.appendFileSync(process.env.OMC_FAKE_LOG, JSON.stringify({ ts: Date.now(), argv: args }) + '\\n');
let scenario = {};
try { scenario = JSON.parse(fs.readFileSync(process.env.OMC_FAKE_SCENARIO, 'utf8')); } catch { /* no scenario: empty answers */ }
// No process.exit here: exit can cut a large write to the pipe short; the script then ends by itself (exit code 0).
const print = (o) => { process.stdout.write(JSON.stringify(o) + '\\n'); };
if (args[0] === 'team' && args[1] === 'api' && args[2] === 'list-tasks') {
  if (scenario.listTasksExit) process.exit(scenario.listTasksExit);
  print(scenario.listTasks ?? { ok: true, data: { count: 0, tasks: [] } });
}
if (args[0] === 'team' && args[1] === 'api' && args[2] === 'read-task') {
  const i = args.indexOf('--input');
  const taskId = i >= 0 ? JSON.parse(args[i + 1] || '{}').task_id : null;
  print((scenario.readTask && scenario.readTask[taskId]) ? { ok: true, data: { task: scenario.readTask[taskId] } } : { ok: false, operation: 'read-task', error: { code: 'task_not_found' } });
}
if (args[0] === 'team' && args[1] === 'api' && args[2] === 'read-worker-heartbeat') print({ ok: true, data: { heartbeat: scenario.heartbeat ?? null } });
if (args[0] === 'team' && args[1] === 'api' && args[2] === 'read-worker-status') print({ ok: true, data: { status: scenario.workerStatus ?? null } });
if (args[0] === 'team' && args[1] === 'shutdown') {
  const m = String(args[2] || '').match(/^ptask-([0-9a-f]{8})(?:-|$)/);
  let answer = 'no-id';
  if (m) {
    try { answer = JSON.parse(fs.readFileSync(path.join(process.env.OMC_FAKE_TASKS_DIR, m[1] + '.json'), 'utf8')).killed ? 'killed-set' : 'killed-missing'; } catch { answer = 'no-file'; }
  }
  if (process.env.OMC_FAKE_LOG) fs.appendFileSync(process.env.OMC_FAKE_LOG, JSON.stringify({ shutdown: answer }) + '\\n');
  if (scenario.preserved) { console.error('Team shutdown preserved: ' + (scenario.preservedDetail || 'worktrees_preserved:worker-1')); process.exit(scenario.exit ?? 1); }
  // a real removal deletes the team state root: the fake emulates it when the test provides the root (OMC_FAKE_TEAM_DIR)
  if (process.env.OMC_FAKE_TEAM_DIR && !process.env.OMC_FAKE_KEEP_TEAM) { try { fs.rmSync(path.join(process.env.OMC_FAKE_TEAM_DIR, String(args[2] || '')), { recursive: true, force: true }); } catch { /* ignored */ } }
  process.exit(scenario.exit ?? 0);
}
if (args[0] === 'team' && args[1] === 'status') { console.log('team=' + args[2] + ' phase=executing\\nworker=' + (scenario.worker ?? 'worker-1') + ' working_dir=/x'); process.exit(0); }
`, { mode: 0o755 });
    // Fake provider-team: logs argv, creates the team state directory FAKE_TEAM_DIR/<team name> (ptask-<id>-actual, or -2 with FAKE_TEAM_NAME=2, or the slug of the text with FAKE_TEAM_NAME=slug), by default at once, with FAKE_TEAM_DIR_AFTER_STOP only when the stop file FAKE_TEAM_STOP exists; exits with FAKE_TEAM_EXIT, waits for the stop file FAKE_TEAM_STOP.
    FAKE_TEAM = join(bin, 'team-fake.cjs');
    writeFileSync(FAKE_TEAM, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (process.env.OMC_FAKE_LOG) fs.appendFileSync(process.env.OMC_FAKE_LOG, JSON.stringify({ ts: Date.now(), argv: args, taskModel: process.env.OMC_PROVIDER_TASK_MODEL ?? null }) + '\\n');
if (process.env.FAKE_TEAM_STDERR) console.error(process.env.FAKE_TEAM_STDERR);
const slug = (t) => { const c = String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, ''); return c.slice(0, 30).replace(/^-|-$/g, '') || 'team-task'; };
const m = String(args[2] || '').match(/^ptask-([0-9a-f]{8}) /); // the text is argv[2] (argv[1] is --no-decompose)
const teamDirName = m ? (process.env.FAKE_TEAM_NAME === '2' ? 'ptask-' + m[1] + '-2' : process.env.FAKE_TEAM_NAME === 'slug' ? slug(args[2]) : 'ptask-' + m[1] + '-actual') : null;
if (teamDirName && process.env.FAKE_TEAM_DIR && !process.env.FAKE_TEAM_DIR_AFTER_STOP) {
  try { fs.mkdirSync(path.join(process.env.FAKE_TEAM_DIR, teamDirName), { recursive: true }); } catch { /* ignored */ }
}
const stop = process.env.FAKE_TEAM_STOP;
const waitMs = Number(process.env.FAKE_TEAM_WAIT_MS) || 30000;
const begin = Date.now();
while (stop && !fs.existsSync(stop) && Date.now() - begin < waitMs) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); }
if (teamDirName && process.env.FAKE_TEAM_DIR && process.env.FAKE_TEAM_DIR_AFTER_STOP) {
  try { fs.mkdirSync(path.join(process.env.FAKE_TEAM_DIR, teamDirName), { recursive: true }); } catch { /* ignored */ }
}
// FAKE_TEAM_CONFIG=<lifecycle>: the state of the started team carries a config.json, as the real runtime writes it.
if (teamDirName && process.env.FAKE_TEAM_DIR && process.env.FAKE_TEAM_CONFIG) {
  try { fs.writeFileSync(path.join(process.env.FAKE_TEAM_DIR, teamDirName, 'config.json'), JSON.stringify({ name: teamDirName, task: args[2], lifecycle_state: process.env.FAKE_TEAM_CONFIG }) + '\\n'); } catch { /* ignored */ }
}
const holdMs = Number(process.env.FAKE_TEAM_HOLD_MS) || 0;
if (holdMs > 0) { const held = Date.now(); while (Date.now() - held < holdMs) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } }
process.exit(Number(process.env.FAKE_TEAM_EXIT) || 0);
`, { mode: 0o755 });
    // Fake claude of the doctor: its data come from $HOME/fake-doctor.json (the environment of the child is the allow-list of the executor, test variables do not pass).
    FAKE_DOCTOR = join(bin, 'claude-fake.cjs');
    writeFileSync(FAKE_DOCTOR, `#!${process.execPath}
const fs = require('node:fs');
const conf = JSON.parse(fs.readFileSync(process.env.HOME + '/fake-doctor.json', 'utf8'));
const out = conf.out;
fs.writeFileSync(out + '.argv', process.argv.slice(2).join('\\n') + '\\n');
fs.writeFileSync(out + '.env', Object.keys(process.env).sort().join('\\n') + '\\n');
if (conf.expected && process.env.ANTHROPIC_AUTH_TOKEN === conf.expected) fs.writeFileSync(out + '.auth', 'yes\\n');
const scenarios = {
  ok: ['{"model":"acme-small[1m]"}', 0],
  other: ['{"model":"acme-large"}', 0],
  quota429: ['API Error: 429 {"type":"error"}', 1],
  quota1308: ['{"type":"error","error":{"code":1308}}', 1],
  quota1310: ['{"type":"error","error":{"code":1310}}', 1],
  key: ['{"model":"sk-' + conf.expected + '"}', 0],
  failure: ['Something else went wrong', 7],
};
const [text, code] = conf.scenario === 'real' ? [fs.readFileSync(conf.answerFile, 'utf8'), 0] : (scenarios[conf.scenario] || scenarios.ok);
console.log(text);
process.exit(code);
`, { mode: 0o755 });
    chmodSync(FAKE_OMC, 0o755);
    chmodSync(FAKE_TEAM, 0o755);
    chmodSync(FAKE_DOCTOR, 0o755);
    sharedQuota = await fakeQuotaServer([limit5h(89), limitWeek(34)]);
    // The team state directory is resolved in this process too (the expectation of the name-correction cases): the same environment as the child.
    savedEnv = { OMC_STATE_DIR: process.env.OMC_STATE_DIR, CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT };
  });
  afterAll(async () => {
    await sharedQuota.close();
    tmp.cleanup();
  });

  // The team state directory of a fixture: <omc root>/state/team, as resolved by the child processes.
  const teamDirOf = async (f, cwd = f.cwd) => {
    process.env.OMC_STATE_DIR = f.env.OMC_STATE_DIR;
    delete process.env.CLAUDE_PLUGIN_ROOT;
    try { return join(await STATE_ROOT.resolveOmcStateRoot(cwd), 'state', 'team'); } finally {
      for (const [name, value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
  };

  // One case: a profile with non-default values (16 slots, worker model haiku and effort max, thresholds 96/99), a quota adapter, its own state directory.
  const fixture = (overrides = {}, { quotaUrl = sharedQuota.url } = {}) => {
    const dir = join(tmp.dir, `f${++nr}`);
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const cwd = join(dir, 'p');
    mkdirSync(cwd, { recursive: true });
    const p = writeProfile(dir, { contextWindow: 1000000, quota: { adapter: 'monitor-limits', url: QUOTA_URL }, ...overrides }, { tuned: true });
    const state = join(dir, 'state');
    const tasks = join(state, 'tasks');
    const log = join(dir, 'fake-log.jsonl');
    const env = {
      ...p.env,
      OMC_STATE_DIR: join(dir, 'omc-state'),
      OMC_PROVIDER_TASK_OMC_BIN: FAKE_OMC,
      OMC_PROVIDER_TASK_TEAM_BIN: FAKE_TEAM,
      OMC_PROVIDER_TASK_POLL_MS: '400',
      OMC_PROVIDER_QUOTA_URL: quotaUrl,
      OMC_FAKE_LOG: log,
      OMC_FAKE_TASKS_DIR: tasks,
    };
    let scenarios = 0;
    const scenario = (data) => { const file = join(dir, `scenario-${++scenarios}.json`); writeFileSync(file, JSON.stringify(data)); return file; };
    const task = (id) => { try { return JSON.parse(readFileSync(join(tasks, `${id}.json`), 'utf8')); } catch { return null; } };
    const put = (id, object) => { mkdirSync(tasks, { recursive: true }); writeFileSync(join(tasks, `${id}.json`), js(object)); };
    const rows = (filter = null) => {
      let text = '';
      try { text = readFileSync(log, 'utf8'); } catch { return []; }
      const all = text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      return filter ? all.filter((x) => js(x).includes(filter)) : all;
    };
    const omcCalls = () => rows().filter((x) => Array.isArray(x.argv) && x.argv[0] === 'team');
    const shutdowns = () => omcCalls().filter((x) => x.argv[1] === 'shutdown');
    // Synchronous commands (status, result, kill, list): no quota server is needed. By default the result and journal modules are missing files
    // (the evaluation is off); cases that need them name them in extraEnv.
    const run = (args, scenarioFile, extraEnv = {}) => spawnSync(process.execPath, [TASK, ...args], {
      encoding: 'utf8',
      env: { ...env, OMC_FAKE_SCENARIO: scenarioFile, OMC_PROVIDER_TASK_RESULT_MODULE: join(dir, 'no-result.cjs'), OMC_PROVIDER_TASK_LOG_MODULE: join(dir, 'no-journal.cjs'), ...extraEnv },
    });
    // `start` goes through the quota gate, so the quota server of this process must keep answering: asynchronous spawn.
    const start = (args, scenarioFile, extraEnv = {}) => new Promise((done) => {
      const child = spawn(process.execPath, [TASK, 'start', '--cwd', cwd, ...args], { env: { ...env, OMC_FAKE_SCENARIO: scenarioFile ?? scenario({}), ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('close', (status) => done({ status, stdout, stderr, id: stdout.trim() }));
    });
    return { dir, home, cwd, state, tasks, env, file: p.file, keyFile: p.profile.apiKey.file, scenario, task, put, rows, omcCalls, shutdowns, run, start };
  };

  // ===== doctor =====
  const doctor = (f, extra = {}, args = ['doctor']) => {
    const { FAKE_SCENARIO, FAKE_ANSWER_FILE, ...extraEnv } = extra;
    const out = join(f.dir, `d${++nr}`);
    writeFileSync(join(f.home, 'fake-doctor.json'), JSON.stringify({ out, scenario: FAKE_SCENARIO || 'ok', expected: KEY, answerFile: FAKE_ANSWER_FILE }));
    const env = { PATH: process.env.PATH, HOME: f.home, OMC_PROVIDER_PROFILES_FILE: f.file, OMC_PROVIDER_SHIM_DIR: join(f.dir, 'shims'), OMC_PROVIDER_CLAUDE_BIN: FAKE_DOCTOR, OMC_PROVIDER_API_KEY_FILE: f.keyFile, OMC_PROVIDER_BASE_URL: 'http://127.0.0.1:1', ...extraEnv };
    const r = spawnSync(process.execPath, [TASK, ...args], { encoding: 'utf8', env });
    const read = (x) => (existsSync(`${out}.${x}`) ? readFileSync(`${out}.${x}`, 'utf8') : null);
    return { ...r, called: existsSync(`${out}.argv`), argv: read('argv')?.trim().split('\n'), env: read('env')?.trim().split('\n'), auth: read('auth') !== null };
  };

  it('(1) doctor OK: exit code 0; the fake gets exactly the expected arguments (smoke test, the worker model alias, effort max, no MCP) and the key in the process env; the key nowhere in the output', () => {
    const f = fixture();
    const r = doctor(f, { FAKE_SCENARIO: 'ok' });
    check(r.status === 0 && r.auth, js({ s: r.status, o: r.stdout, e: r.stderr }));
    const i = r.argv.indexOf('--settings');
    check(r.argv.slice(0, 8).join('|') === ['-p', 'Reply with just: ok', '--output-format', 'json', '--model', 'haiku', '--effort', 'max'].join('|'), js(r.argv));
    check(r.argv[i + 1].split('/').at(-1).startsWith('doctor-') && r.argv.includes('--strict-mcp-config') && r.argv[r.argv.indexOf('--mcp-config') + 1] === '{"mcpServers":{}}', js(r.argv));
    check(/OK: model acme-small/.test(r.stdout) && r.stdout.includes('context window 1000000'), js(r.stdout));
    check(!r.stdout.includes(KEY) && !r.stderr.includes(KEY), 'key in the output');
  });

  // The doctor starts claude against the profile's model server: with a local service that does not start, the doctor takes no lease, so
  // the server is not up and claude must not be called; the doctor fails instead.
  it('(D9) doctor against a local model service that does not start: claude is not called and the doctor exits non-zero', () => {
    const f = fixture({ localService: { command: process.execPath, args: ['-e', 'process.exit(1)'], readyTimeoutMs: 1000, idleStopMs: 60000 } });
    const r = doctor(f, { FAKE_SCENARIO: 'ok' });
    check(r.status !== 0 && r.called === false, js({ s: r.status, called: r.called, o: r.stdout.slice(0, 300), e: r.stderr.slice(0, 300) }));
  }, 60000);

  it('(2) the --settings file as for a worker of a provider role: 0600, no mcpServers, subagents on the subagent model, OMC_JEV=off, the test address, PATH with the shims, the Bash guard; the key not in the file', () => {
    const f = fixture();
    const r = doctor(f, { FAKE_SCENARIO: 'ok' });
    check(r.status === 0 && r.argv, js({ s: r.status, e: r.stderr }));
    const file = r.argv[r.argv.indexOf('--settings') + 1];
    const u = JSON.parse(readFileSync(file, 'utf8'));
    check((statSync(file).mode & 0o777) === 0o600 && !('mcpServers' in u) && u.env.CLAUDE_CODE_SUBAGENT_MODEL === 'acme-small[1m]' && u.env.OMC_JEV === 'off', js({ m: statSync(file).mode & 0o777, k: Object.keys(u) }));
    check(u.env.ANTHROPIC_BASE_URL === 'http://127.0.0.1:1' && u.env.OMC_PROVIDER === 'acme' && u.env.PATH.startsWith(`${join(f.dir, 'shims')}:`) && u.hooks.PreToolUse[0].hooks[0].command.includes('provider-bash-guard'), js(u.env));
    check(!('apiKeyHelper' in u) && !JSON.stringify(u).includes(KEY), 'apiKeyHelper or the key in the file');
  });

  it('(3) the environment of the child comes from the executor allow-list: test and sensitive variables removed (ANTHROPIC_API_KEY, the incoming ANTHROPIC_AUTH_TOKEN, the provider variables); the fake token arrives explicitly; only PATH and HOME arrive from the base', () => {
    const f = fixture();
    const r = doctor(f, { FAKE_SCENARIO: 'ok', ANTHROPIC_API_KEY: 'x', ANTHROPIC_AUTH_TOKEN: 'y', GH_TOKEN: 'gh' });
    check(r.status === 0 && r.env.includes('ANTHROPIC_AUTH_TOKEN'), js({ s: r.status, e: r.stderr }));
    check(!['OMC_PROVIDER_CLAUDE_BIN', 'OMC_PROVIDER_API_KEY_FILE', 'OMC_PROVIDER_BASE_URL', 'OMC_PROVIDER_PROFILES_FILE', 'ANTHROPIC_API_KEY', 'GH_TOKEN'].some((z) => r.env.includes(z)), js(r.env?.filter((z) => z.includes('PROVIDER') || z.includes('ANTHROPIC') || z.includes('TOKEN'))));
    const outsideBase = r.env.filter((z) => !['PATH', 'HOME', 'ANTHROPIC_AUTH_TOKEN'].includes(z) && !/^(LC_|OMC_TEAM_)/.test(z) && !['USER', 'LANG', 'TMPDIR', 'TZ', 'DISABLE_AUTOUPDATER', 'DISABLE_ERROR_REPORTING'].includes(z));
    check(outsideBase.length === 0, `outside the allow-list: ${js(outsideBase)}`);
  });

  it('(4) classification of a failure by the failure class: the quota codes 1308 and 1310 give exit code 4 and the pause message (not a configuration error); a plain 429 is throttle (exit code 1, FAILURE, not a pause)', () => {
    const f = fixture({ errorCodes: { quota: [1308, 1310], throttle: [1305] } });
    const a = doctor(f, { FAKE_SCENARIO: 'quota1308' });
    check(a.status === 4 && /QUOTA \(pause\)/.test(a.stdout) && /not a configuration error/.test(a.stdout), js({ s: a.status, o: a.stdout, e: a.stderr }));
    const b = doctor(f, { FAKE_SCENARIO: 'quota1310' });
    check(b.status === 4 && /QUOTA \(pause\)/.test(b.stdout), js({ s: b.status, o: b.stdout }));
    const c = doctor(f, { FAKE_SCENARIO: 'quota429' });
    check(c.status === 1 && /FAILURE \(throttle\)/.test(c.stdout), js({ s: c.status, o: c.stdout }));
  });

  it('(5) another failure of the executor: exit code 1; an answer from another model than the worker model: exit code 2 (bad configuration)', () => {
    const f = fixture();
    const a = doctor(f, { FAKE_SCENARIO: 'failure' });
    check(a.status === 1 && /FAILURE/.test(a.stdout), js({ s: a.status, o: a.stdout }));
    const c = doctor(f, { FAKE_SCENARIO: 'other' });
    check(c.status === 2 && /another model/.test(c.stderr), js({ s: c.status, e: c.stderr }));
  });

  it('(6) bad configuration before the start: a foreign address, a bad model alias, a bad effort (exit code 2, the fake not called); no key: exit code 3; no binary: exit code 127; usage without a subcommand: exit code 2', () => {
    const notCalled = (r) => (!r.called ? '' : 'fake called');
    const f = fixture();
    const a = doctor(f, { OMC_PROVIDER_BASE_URL: 'https://foreign.example' });
    check(a.status === 2 && !a.called, js({ s: a.status, w: notCalled(a), e: a.stderr }));
    const b = doctor(f, { OMC_PROVIDER_WORKER_MODEL: 'a b;rm' });
    check(b.status === 2 && !b.called, js({ s: b.status, w: notCalled(b), e: b.stderr }));
    const b2 = doctor(f, { OMC_PROVIDER_WORKER_EFFORT: 'ultra' });
    check(b2.status === 2 && !b2.called, js({ s: b2.status, w: notCalled(b2), e: b2.stderr }));
    const c = doctor(f, { OMC_PROVIDER_API_KEY_FILE: join(f.dir, 'missing') });
    check(c.status === 3 && !c.called && /no usable provider API key/.test(c.stderr) && !c.stderr.includes(f.dir), js({ s: c.status, e: c.stderr }));
    const d = doctor(f, { OMC_PROVIDER_CLAUDE_BIN: join(f.dir, 'no-such-binary') });
    check(d.status === 127 && !d.called, js({ s: d.status, e: d.stderr }));
    const e0 = doctor(f, {}, []);
    check(e0.status === 2 && /Usage/.test(e0.stderr) && !e0.called, js({ s: e0.status, e: e0.stderr }));
  });

  it('(7) cleanup of the doctor-*.json copies: an old file goes, a foreign one stays, the current one stays; the key from the fake nowhere in any output of the test', () => {
    const f = fixture();
    const dir = join(f.state, 'worker-settings');
    mkdirSync(dir, { recursive: true });
    const longAgo = new Date(Date.now() - 3 * 86400_000);
    writeFileSync(join(dir, 'doctor-old-1.json'), '{}\n');
    utimesSync(join(dir, 'doctor-old-1.json'), longAgo, longAgo);
    writeFileSync(join(dir, 'other.json'), '{}\n');
    const r = doctor(f, { FAKE_SCENARIO: 'ok' });
    const left = readdirSync(dir).sort();
    check(r.status === 0 && !left.includes('doctor-old-1.json') && left.includes('other.json') && left.some((n) => n.startsWith('doctor-')), js(left));
    check(!r.stdout.includes(KEY) && !r.stderr.includes(KEY), 'key in the output');
  });

  it('(8) the executor allow-list for the doctor: 15 sensitive variables of the input do not reach the fake (a key of another service, cloud credentials, OAuth, cloud switches, effort, subagent model, the compaction window); only the explicit ANTHROPIC_AUTH_TOKEN arrives', () => {
    const sensitive = { SERVICE_API_KEY: 'ts', GH_TOKEN: 'gh', GITHUB_TOKEN: 'gt', AWS_ACCESS_KEY_ID: 'ak', AWS_SECRET_ACCESS_KEY: 'sk', AWS_SESSION_TOKEN: 'st', ANTHROPIC_API_KEY: 'ak2', CLAUDE_CODE_OAUTH_TOKEN: 'oauth', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', VERTEX_REGION_ANTHROPIC: 'eu', VERTEX_REGION_CLAUDE: 'eu', CLAUDE_CODE_EFFORT_LEVEL: 'max', CLAUDE_CODE_SUBAGENT_MODEL: 'sub', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500' };
    const f = fixture();
    const r = doctor(f, { FAKE_SCENARIO: 'ok', ...sensitive });
    check(r.status === 0 && r.env, js({ s: r.status, e: r.stderr }));
    check(r.env.includes('ANTHROPIC_AUTH_TOKEN') && !Object.keys(sensitive).some((k) => r.env.includes(k)), js(r.env?.filter((z) => /TOKEN|KEY|AWS|VERTEX|CLAUDE/.test(z))));
  });

  it('(9) redaction in fail(): a model with an echo of the key in the fake answer (scenario key): the "another model" message on stderr has sk-[REDACTED], no key', () => {
    const f = fixture();
    const r = doctor(f, { FAKE_SCENARIO: 'key' });
    check(r.status === 2 && /another model/.test(r.stderr) && r.stderr.includes('sk-[REDACTED]') && !r.stderr.includes(KEY), js({ s: r.status, e: r.stderr }));
  });

  it('(L29) doctor on a real answer (a literal from a measurement: no model field, modelUsage with the model key): exit code 0 and the model from the modelUsage key', () => {
    const f = fixture();
    const answerFile = join(f.dir, 'real-answer.json');
    writeFileSync(answerFile, JSON.stringify(REAL_DOCTOR_ANSWER));
    const r = doctor(f, { FAKE_SCENARIO: 'real', FAKE_ANSWER_FILE: answerFile });
    check(r.status === 0 && /OK: model acme-small\[1m\]/.test(r.stdout), js({ s: r.status, o: r.stdout, e: r.stderr.slice(0, 200) }));
  });

  // ===== start, status, result, kill, list =====
  it('(L1) start: the id within 5 s (8 hex); the text `ptask-<id> ...`; the task file (id, team = slug, start/cwd/brief/text); provider-team with 1:claude:executor; start_exit_code 0; the gate once; omc not called', async () => {
    const quota = await fakeQuotaServer([limit5h(89), limitWeek(34)]);
    try {
      const f = fixture({}, { quotaUrl: quota.url });
      const t0 = Date.now();
      const r = await f.start(['Test the fake task']);
      const took = Date.now() - t0;
      const id = r.id;
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(id) && took < 5000, `exit code ${r.status}, id ${id}, time ${took} ms, err ${r.stderr.slice(0, 300)}`);
      check(!r.stdout.includes(KEY), 'key in the start output');
      check(await waitFor(() => (f.task(id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(id))}`);
      const z = f.task(id);
      const text = `ptask-${id} Test the fake task`;
      check(z.id === id && z.team === slugLocal(text) && z.cwd === f.cwd && z.brief === null && z.text === text, js(z));
      check(!Number.isNaN(Date.parse(z.start)) && z.killed == null && z.start_exit_code === 0, js({ start: Date.parse(z.start), killed: z.killed, start_exit_code: z.start_exit_code }));
      const team = f.rows('1:claude:executor');
      check(team.length === 1 && js(team[0].argv) === js(['1:claude:executor', '--no-decompose', text]), `team: ${js(team)}`);
      check(f.omcCalls().length === 0, `omc called by start: ${js(f.omcCalls())}`);
      check(quota.hits.length === 1, `quota requests ${quota.hits.length}`);
    } finally { await quota.close(); }
  });

  it('(L2) start --brief: the text `ptask-<id> Read <path> in full and carry it out.`; the brief field = an absolute path', async () => {
    const f = fixture();
    const brief = join(f.dir, 'task-brief.md');
    writeFileSync(brief, '# task brief\n');
    const r = await f.start(['--brief', brief]);
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(r.id))}`);
    const z = f.task(r.id);
    const text = `ptask-${r.id} Read ${brief} in full and carry it out.`;
    check(z.brief === brief && z.text === text && z.team === slugLocal(text), js(z));
  });

  it('(L3) start on a quota gate refusal (the 5 h window at 96 %, the PAUSE threshold): exit code 4, the gate message, provider-team not called, no task file', async () => {
    const quota = await fakeQuotaServer([limit5h(96)]);
    try {
      const f = fixture({}, { quotaUrl: quota.url });
      const r = await f.start(['Test the refusal']);
      check(r.status === 4 && /5 h window used at 96% \(threshold 96%\)/.test(r.stderr) && /reset:/.test(r.stderr) && !r.stderr.includes(KEY), js({ status: r.status, err: r.stderr.slice(0, 300) }));
      check(f.rows('1:claude:executor').length === 0, 'provider-team called despite the gate refusal');
      check(!existsSync(f.tasks) || readdirSync(f.tasks).length === 0, `a task file exists despite the refusal: ${existsSync(f.tasks) ? js(readdirSync(f.tasks)) : ''}`);
      check(quota.hits.length === 1, `quota requests ${quota.hits.length}`);
    } finally { await quota.close(); }
  });

  it('(L4) slots without taking one: 16 live (the tuned limit) give exit code 3; a dead and a corrupt one do not count; limit 1 with one live: exit code 3', async () => {
    const slots = (f, count) => {
      const dir = join(f.state, 'slots');
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i < count; i++) writeFileSync(join(dir, `slot-x-${i}.json`), JSON.stringify({ pid: process.pid, ts: Date.now() }));
      return dir;
    };
    const dead = deadPid();
    check(!alive(dead), `a dead pid is alive: ${dead}`);
    const fa = fixture();
    slots(fa, 16);
    const ra = await fa.start(['Test the slots']);
    check(ra.status === 3 && /no free provider session slot \(limit 16/.test(ra.stderr), js({ s: ra.status, e: ra.stderr.slice(0, 200) }));
    check(fa.rows('1:claude:executor').length === 0, 'provider-team called with no free slot');
    const fb = fixture();
    const slotsDir = slots(fb, 15);
    writeFileSync(join(slotsDir, 'slot-dead.json'), JSON.stringify({ pid: dead, ts: Date.now() }));
    writeFileSync(join(slotsDir, 'slot-broken.json'), '{not-json');
    const rb = await fb.start(['Test the dead slots']);
    check(rb.status === 0, `exit code ${rb.status}, err ${rb.stderr.slice(0, 200)}`);
    const fc = fixture({ limits: { maxSessions: 1 } });
    slots(fc, 1);
    const rc = await fc.start(['Test the slot limit']);
    check(rc.status === 3 && /limit 1/.test(rc.stderr), js({ s: rc.status, e: rc.stderr.slice(0, 200) }));
  });

  it('(L5) status on the fake (in_progress): JSON with id, team, status, worker, task; omc called (list-tasks and read-task), the .log file not read', async () => {
    const f = fixture();
    const r = await f.start(['Test the status']);
    check(r.status === 0 && await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start: ${js(f.task(r.id))}`);
    const id = r.id;
    // The OMC task is recognized by the subject `ptask-<id> ...` (the scenario is built after the start, when the id is known).
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${id} Test the status`, status: 'in_progress', owner: 'worker-1' }] } },
      readTask: { 'task-1': { id: 'task-1', status: 'in_progress', owner: 'worker-1', result: null } },
    });
    writeFileSync(join(f.tasks, `${id}.log`), 'secret-task-log\n');
    const rs = f.run(['status', id], scenario);
    check(rs.status === 0, `status exit code ${rs.status}, err ${rs.stderr.slice(0, 200)}`);
    const w = JSON.parse(rs.stdout);
    check(w.id === id && w.team === f.task(id).team && w.status === 'in_progress' && w.worker === 'worker-1', js(w));
    check(w.task && w.task.id === 'task-1' && w.start_exit_code === 0 && !rs.stdout.includes('secret-task-log'), js(w));
    check(f.rows('list-tasks').length === 1 && f.rows('"read-task"').length === 1, `omc calls: ${js(f.rows().map((x) => x.argv))}`);
  });

  it('(L6) a failed start: provider-team exit code 4 gives start_exit_code 4 and the status start_failed (omc not called, .log not read); start_error from stderr through the redaction', async () => {
    const f = fixture();
    const secret = `sk-${'a'.repeat(20)}`;
    const r = await f.start(['Test start_failed'], undefined, { FAKE_TEAM_EXIT: '4', FAKE_TEAM_STDERR: `${secret} secret` });
    check(r.status === 0, `start exit code: ${r.status}`);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 4), `start_exit_code: ${js(f.task(r.id))}`);
    writeFileSync(join(f.tasks, `${r.id}.log`), 'secret-task-log\n');
    const rs = f.run(['status', r.id], f.scenario({}));
    const w = JSON.parse(rs.stdout);
    check(w.status === 'start_failed' && w.start_exit_code === 4 && !rs.stdout.includes('secret-task-log'), js(w));
    const omcBefore = f.omcCalls().length;
    check(f.omcCalls().length === omcBefore, 'omc called for start_failed');
    // start_error: the last stderr line of provider-team through the redaction (the secret sk-... is redacted)
    check(w.start_error === `${secret} secret`.replace(secret, 'sk-[REDACTED]'), js(w));
  });

  it('(L7) result without the result module: JSON { id, team, status, result_raw }; verdict and verdict_ts written to the task file BEFORE printing, the verdict without result_raw', async () => {
    const f = fixture();
    const r = await f.start(['Test result']);
    check(r.status === 0 && await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start: ${js(f.task(r.id))}`);
    const id = r.id;
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${id} Test result`, status: 'completed', owner: 'worker-1' }] } },
      readTask: { 'task-1': { id: 'task-1', status: 'completed', owner: 'worker-1', result: 'Result: done.' } },
    });
    const rr = f.run(['result', id], scenario);
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 200)}`);
    const w = JSON.parse(rr.stdout);
    check(w.id === id && w.team === f.task(id).team && w.status === 'completed' && w.result_raw === 'Result: done.', js(w));
    check(!('cause' in w) && !('handoff' in w), `evaluation without the module: ${js(w)}`);
    const z = f.task(id);
    check(z.verdict && z.verdict.status === 'completed' && !('result_raw' in z.verdict) && !Number.isNaN(Date.parse(z.verdict_ts)), js({ verdict: z.verdict, ts: z.verdict_ts }));
  });

  // A task whose OMC result is `report`, run through its first result: the sweep after it removes the team and the OMC task (a repository with only its base
  // commit: the sweep's leader event holds). Returns the task file after the sweep, and the parsed output of the repeated result, which runs without the OMC task.
  const sweptReport = async (id, report, { extraEnv = {}, prepare = null } = {}) => {
    const f = fixture();
    if (prepare) prepare(f);
    mkdirSync(f.cwd, { recursive: true });
    const git = (args) => spawnSync('git', args, { cwd: f.cwd, encoding: 'utf8' });
    expect(git(['init', '-q']).status).toBe(0);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    writeFileSync(join(f.cwd, 'file.txt'), 'one\n');
    git(['add', 'file.txt']);
    git(['commit', '-q', '-m', 'base']);
    f.put(id, { id, team: `ptask-${id}-x`, start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: `ptask-${id} x` });
    const task = { id: 'task-1', subject: `ptask-${id} x`, status: 'completed', owner: 'worker-1' };
    const first = f.scenario({ listTasks: { ok: true, data: { count: 1, tasks: [task] } }, readTask: { 'task-1': { ...task, result: report } } });
    const rr = f.run(['result', id], first, extraEnv);
    check(rr.status === 0 && JSON.parse(rr.stdout).result_raw === report, `first result: ${js({ s: rr.status, o: rr.stdout.slice(0, 300), e: rr.stderr.slice(0, 200) })}`);
    check(await waitFor(() => typeof (f.task(id) || {}).cleaned === 'string', 10000), `cleaned stamp: ${js(f.task(id))}`);
    const gone = f.scenario({ listTasks: { ok: true, data: { count: 0, tasks: [] } } });
    const again = f.run(['result', id], gone);
    check(again.status === 0, `repeated result: ${js({ s: again.status, o: again.stdout.slice(0, 300), e: again.stderr.slice(0, 200) })}`);
    return { z: f.task(id), out: JSON.parse(again.stdout), f };
  };

  it('(L7b) the opportunistic sweep after the first result removes the OMC task, and a repeated result still prints the report: it is kept in the task file beside the verdict', async () => {
    const id = 'ccc33333';
    const { z, out } = await sweptReport(id, 'REPORT-TEXT');
    const verdict = z.verdict;
    check(verdict && verdict.status === 'completed' && !('result_raw' in verdict), `the verdict: ${js(verdict)}`);
    check(out.result_raw === 'REPORT-TEXT' && z.result_saved === 'REPORT-TEXT', js({ out, saved: z.result_saved }));
  });

  it('(L7c) the report kept after the sweep masks the credential shapes only: a 40-hex commit SHA and a long identifier stay readable, an sk- key is masked', async () => {
    const sha = '3f2a9c1d5e7b8a0c4d6e1f2a3b4c5d6e7f8a9b0c';
    const identifier = 'feature_x-long-identifier-name-here-for-test';
    const report = `committed ${sha} on ${identifier} with key sk-abcdefghijklmnopqrstuvwx`;
    const { z, out } = await sweptReport('ddd44444', report);
    const masked = `committed ${sha} on ${identifier} with key sk-[REDACTED]`;
    check(out.result_raw === masked && z.result_saved === masked, js({ out: out.result_raw, saved: z.result_saved }));
    check(!('result_saved_truncated' in z) && out.result_saved_truncated === undefined, js({ saved: z.result_saved_truncated, out: out.result_saved_truncated }));
  });

  it('(L7d) a report over the cap is kept cut to 262144 characters: the cut is marked in the task file and in the repeated output, and no surrogate pair is split', async () => {
    // 262143 code points of words, then the emoji as the 262144th code point (two UTF-16 units): the cut keeps it whole. The spaces keep the filler clear of the token patterns.
    const kept = `${'ok '.repeat(87381)}\u{1F600}`;
    const { z, out } = await sweptReport('eee55555', `${kept}tail`);
    check(z.result_saved === kept && out.result_raw === kept, js({ len: z.result_saved?.length, out: out.result_raw?.length }));
    check(z.result_saved_truncated === true && out.result_saved_truncated === true, js({ z: z.result_saved_truncated, out: out.result_saved_truncated }));
  });

  it('(L7e) the task file that keeps a report is private to its owner (mode 0600) even in a traversable state directory with umask 022; a long unprefixed credential stays in the readable report but only its owner can read the file', async () => {
    const umaskPreload = join(tmp.dir, 'umask-022.cjs');
    writeFileSync(umaskPreload, 'process.umask(0o022);\n');
    const credential = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';
    const report = `credential ${credential} kept readable`;
    const { z, out, f } = await sweptReport('fff66666', report, {
      extraEnv: { NODE_OPTIONS: `--require=${umaskPreload}` },
      prepare: (f) => {
        chmodSync(tmp.dir, 0o755);
        chmodSync(f.dir, 0o755);
        mkdirSync(f.tasks, { recursive: true });
        chmodSync(f.state, 0o755);
        chmodSync(f.tasks, 0o755);
      },
    });
    const file = join(f.tasks, 'fff66666.json');
    const mode = statSync(file).mode & 0o777;
    check(mode === 0o600, `task file mode: ${mode.toString(8)}`);
    check(z.result_saved === report && out.result_raw === report, js({ saved: z.result_saved, out: out.result_raw }));
  });

  it('(L7f) an exact-cap Unicode report (262144 code points, 262145 UTF-16 units) survives whole and unmarked in the task file and the repeated output', async () => {
    const kept = `${'ok '.repeat(87381)}\u{1F600}`;
    const { z, out } = await sweptReport('eee55556', kept);
    check(z.result_saved === kept && out.result_raw === kept, js({ len: z.result_saved?.length, out: out.result_raw?.length }));
    check(!('result_saved_truncated' in z) && out.result_saved_truncated === undefined, js({ z: z.result_saved_truncated, out: out.result_saved_truncated }));
  });

  it('(L7g) the result line ends when the stdout reader closes mid-write: EPIPE breaks the write loop instead of retrying forever', async () => {
    const f = fixture();
    const id = 'aaa77777';
    const report = 'ok '.repeat(60000);
    f.put(id, { id, team: `ptask-${id}-x`, start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: `ptask-${id} x`, verdict: { status: 'completed', cause: null, gaps: null, required: null, unverified: null, evidence: null, points: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T00:00:01.000Z', result_saved: report });
    const scenario = f.scenario({ listTasks: { ok: true, data: { count: 0, tasks: [] } } });
    const child = spawn(process.execPath, [TASK, 'result', id], {
      env: { ...f.env, OMC_FAKE_SCENARIO: scenario, OMC_PROVIDER_TASK_RESULT_MODULE: join(f.dir, 'no-result.cjs'), OMC_PROVIDER_TASK_LOG_MODULE: join(f.dir, 'no-journal.cjs') },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const ended = new Promise((done) => { child.once('exit', (code) => done(code)); child.once('error', () => done(null)); });
    // The report is larger than the pipe buffer: the write waits on EAGAIN until the reader goes away; EPIPE ends the command.
    await sleep(100);
    child.stdout.destroy();
    const code = await Promise.race([ended, sleep(3000).then(() => 'timeout')]);
    if (code === 'timeout') child.kill('SIGKILL');
    check(code === 0, `the result command did not exit on a closed stdout reader: ${js({ code })}`);
  });

  it('(L7h) a transient EAGAIN and a partial stdout write are retried: the result line stays complete and parseable', () => {
    const f = fixture();
    const id = 'bbb88888';
    const report = 'ok '.repeat(100);
    f.put(id, { id, team: `ptask-${id}-x`, start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: `ptask-${id} x`, verdict: { status: 'completed', cause: null, gaps: null, required: null, unverified: null, evidence: null, points: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T00:00:01.000Z', result_saved: report });
    const writesLog = join(f.dir, 'stdout-writes.log');
    const preload = join(f.dir, 'eagain-write.cjs');
    writeFileSync(preload, `const fs = require('node:fs');
if (String(process.argv[1] || '').endsWith('provider-task.cjs')) {
  const real = fs.writeSync;
  const log = (s) => fs.appendFileSync(process.env.OMC_TEST_WRITE_LOG, s + '\\n');
  let calls = 0;
  fs.writeSync = function (fd, buf, offset, length, position) {
    if (fd !== 1 || !Buffer.isBuffer(buf)) return real.apply(this, arguments);
    calls += 1;
    if (calls === 1 || calls === 3) { log('EAGAIN'); const err = new Error('EAGAIN'); err.code = 'EAGAIN'; throw err; }
    if (calls === 2) { const part = Math.max(1, Math.floor(length / 2)); const n = real.call(fs, fd, buf, offset, part, position); log('PARTIAL:' + n); return n; }
    log('WRITE');
    return real.apply(this, arguments);
  };
}
`);
    const scenario = f.scenario({ listTasks: { ok: true, data: { count: 0, tasks: [] } } });
    const r = f.run(['result', id], scenario, { NODE_OPTIONS: `--require=${preload}`, OMC_TEST_WRITE_LOG: writesLog });
    check(r.status === 0, `result exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
    const out = JSON.parse(r.stdout);
    check(out.result_raw === report, `stdout length: ${r.stdout.length}`);
    const events = readFileSync(writesLog, 'utf8').trim().split('\n');
    check(events.filter((x) => x === 'EAGAIN').length === 2 && events.some((x) => x.startsWith('PARTIAL:')) && events.includes('WRITE'), js(events));
  });

  it('(L8) result with a fake result module (OMC_PROVIDER_TASK_RESULT_MODULE): evaluation fields + result_raw; the verdict written without result_raw; no task journal module: stderr about the journal, the output without header', async () => {
    const f = fixture();
    const r = await f.start(['Test result with the module']);
    check(r.status === 0 && await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start: ${js(f.task(r.id))}`);
    const id = r.id;
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${id} Test result with the module`, status: 'completed', owner: 'worker-1' }] } },
      readTask: { 'task-1': { id: 'task-1', status: 'completed', owner: 'worker-1', result: 'Result: done and checked.' } },
    });
    const fakeModule = join(f.dir, 'fake-result.cjs');
    writeFileSync(fakeModule, "module.exports = { STATUSES: ['success'], evaluateResult: ({ task, taskFile }) => ({ status: 'success', cause: null, gaps: null, required: null, unverified: null, evidence: 'fake evaluation: ' + String(task && task.status) + ' / task file ' + String(taskFile && taskFile.id), points: null, handoff: false, errors: [] }) };\n");
    const rr = f.run(['result', id], scenario, { OMC_PROVIDER_TASK_RESULT_MODULE: fakeModule });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.evidence === `fake evaluation: completed / task file ${id}` && w.result_raw === 'Result: done and checked.', js(w));
    check(w.cause === null && w.handoff === false && js(w.errors) === '[]', js(w));
    check(!('header' in w) && /task journal is unavailable/.test(rr.stderr), `header/stderr: ${js(rr.stderr.slice(0, 200))}`);
    const z = f.task(id);
    check(z.verdict && z.verdict.status === 'success' && z.verdict.evidence === w.evidence && !('result_raw' in z.verdict) && !('header' in z.verdict) && z.verdict_ts, js(z.verdict));
  });

  it('(L8b) result of a named-mode task whose branch has an empty diff, with a valid Status success and no verdict in the task file: the first result is unknown with success_without_changes (not success), and the saved verdict is the same', () => {
    const f = fixture();
    const id = 'e0000040';
    const team = `ptask-${id}-x`;
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
    writeFileSync(join(f.state, 'workers.jsonl'), `${js({ ts: '2026-11-14T10:00:01.000Z', point: 'team-worker', role: 'executor', name: `${team}/executor`, team, session_id: '5e5e5e5e-0000-4000-8000-000000000040', started_with: { model: 'haiku' } })}\n`);
    const gitFake = join(f.dir, 'git-empty-diff.cjs');
    writeFileSync(gitFake, [`#!${process.execPath}`,
      "const args = process.argv.slice(2);",
      "if (args[0] === 'rev-parse') process.exit(0);",
      "if (args[0] === 'merge-base') { console.log('0123456789abcdef0123456789abcdef01234567'); process.exit(0); }",
      "if (args[0] === 'diff') process.exit(0);",
      'process.exit(1);',
    ].join('\n') + '\n', { mode: 0o755 });
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${id} Test the empty diff`, status: 'completed', owner: 'worker-1' }] } },
      readTask: { 'task-1': { id: 'task-1', status: 'completed', owner: 'worker-1', result: 'Summary: nothing to change.\nStatus: success' } },
    });
    const rr = f.run(['result', id], scenario, { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE, OMC_PROVIDER_TASK_LOG_MODULE: LOG_MODULE, OMC_PROVIDER_TASK_GIT_BIN: gitFake });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'unknown' && w.handoff === true && w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(f.task(id).verdict && f.task(id).verdict.status === 'unknown', js(f.task(id).verdict));
  });
  it('(L8c) result of a named-mode task whose worker branch was already merged into HEAD before the first result: the task-start SHA keeps committed work as success (not unknown)', async () => {
    const f = fixture();
    const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const startSha = git('rev-parse', 'HEAD').stdout.trim();
    const r = await f.start(['Test merged branch']);
    check(r.status === 0 && await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start: ${js(f.task(r.id))}`);
    const id = r.id;
    const z = f.task(id);
    check(z.start_sha === startSha, `start_sha: ${js(z)}`);
    const branch = `omc-team/${z.team}/executor`;
    check(git('checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'worker work\n');
    check(git('commit', '-q', '-am', 'worker').status === 0, 'git commit worker failed');
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    check(git('merge', '-q', '--no-ff', '-m', 'merge worker', branch).status === 0, 'git merge failed');
    const sessionId = '5e5e5e5e-0000-4000-8000-000000000041';
    writeFileSync(join(f.state, 'workers.jsonl'), `${js({ ts: '2026-11-14T10:00:01.000Z', point: 'team-worker', role: 'executor', name: `${z.team}/executor`, team: z.team, session_id: sessionId, started_with: { model: 'haiku' } })}\n`);
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${id} Test merged branch`, status: 'completed', owner: 'worker-1' }] } },
      readTask: { 'task-1': { id: 'task-1', status: 'completed', owner: 'worker-1', result: 'Summary: changed a.txt.\nStatus: success' } },
    });
    const rr = f.run(['result', id], scenario, { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE, OMC_PROVIDER_TASK_LOG_MODULE: LOG_MODULE });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
    check(typeof w.header === 'string' && w.header.includes('changes: 1 file(s), +1/-1 lines'), `header: ${js(w.header)}`);
  });
  it('(L8d) start_sha is captured after the start lock is acquired: while a task waits in the start-lock queue, a new HEAD commit is the recorded base', async () => {
    const f = fixture();
    const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const firstSha = git('rev-parse', 'HEAD').stdout.trim();
    const lockDir = join(f.state, 'locks');
    mkdirSync(lockDir, { recursive: true });
    const lockPath = join(lockDir, `start-${createHash('sha1').update(realpathSync(f.cwd)).digest('hex')}.lock`);
    writeFileSync(lockPath, js({ pid: process.pid, ts: Date.now() }));
    const r = await f.start(['Test start lock base']);
    check(r.status === 0, `start exit code ${r.status}, err ${r.stderr.slice(0, 200)}`);
    writeFileSync(join(f.cwd, 'a.txt'), 'lead commit\n');
    check(git('commit', '-q', '-am', 'lead').status === 0, 'git commit lead failed');
    const secondSha = git('rev-parse', 'HEAD').stdout.trim();
    check(secondSha !== firstSha, 'the lead commit did not move HEAD');
    unlinkSync(lockPath);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `the launcher did not end: ${js(f.task(r.id))}`);
    check(f.task(r.id).start_sha === secondSha, `start_sha was not captured after the lock: ${js(f.task(r.id))}`);
  });
  // A named-mode task whose worker branch is unmerged; start_sha is either a valid but different commit or unresolvable.
  // Both must fall back to merge-base(branch, HEAD): base, change count and verdict assert the fallback.
  const unmergedFallback = ({ id, recorded, leadCommit }) => {
    const f = fixture();
    const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add base failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    let forkSha = baseSha;
    if (leadCommit) {
      writeFileSync(join(f.cwd, 'b.txt'), 'lead\n');
      check(git('add', 'b.txt').status === 0, 'git add lead failed');
      check(git('commit', '-q', '-m', 'lead').status === 0, 'git commit lead failed');
      forkSha = git('rev-parse', 'HEAD').stdout.trim();
    }
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const team = `ptask-${id}-x`;
    const branch = `omc-team/${team}/executor`;
    check(git('checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'worker work\n');
    check(git('commit', '-q', '-am', 'worker').status === 0, 'git commit worker failed');
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_sha: recorded === 'invalid' ? 'e'.repeat(40) : baseSha, start_exit_code: 0 });
    writeFileSync(join(f.state, 'workers.jsonl'), `${js({ ts: '2026-11-14T10:00:01.000Z', point: 'team-worker', role: 'executor', name: `${team}/executor`, team, session_id: `5e5e5e5e-0000-4000-8000-0000000000${id.slice(-2)}`, started_with: { model: 'haiku' } })}\n`);
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${id} Test fallback`, status: 'completed', owner: 'worker-1' }] } },
      readTask: { 'task-1': { id: 'task-1', status: 'completed', owner: 'worker-1', result: 'Summary: changed a.txt.\nStatus: success' } },
    });
    const rr = f.run(['result', id], scenario, { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE, OMC_PROVIDER_TASK_LOG_MODULE: LOG_MODULE });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${forkSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  };
  it('(L8e) result with a valid start_sha and an unmerged worker branch: merge-base stays the base, committed work stays success', () => {
    unmergedFallback({ id: 'e0000042', recorded: 'valid', leadCommit: true });
  });
  it('(L8f) result with a present-but-unresolvable start_sha and an unmerged worker branch: the invalid SHA is ignored and committed work stays success', () => {
    unmergedFallback({ id: 'e0000043', recorded: 'invalid', leadCommit: false });
  });
  // Rejected worktree metadata (an unresolvable baseCommit or one outside the branch ancestry): the task-start SHA is
  // the fallback base, change counts come from it and the persisted verdict stays success.
  const metadataRejectedFallback = async ({ id, kind }) => {
    const f = fixture();
    const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const team = `ptask-${id}-x`;
    const branch = `omc-team/${team}/executor`;
    check(git('checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'worker work\n');
    check(git('commit', '-q', '-am', 'worker').status === 0, 'git commit worker failed');
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    let metadataBase = 'e'.repeat(40);
    if (kind === 'non-ancestor') {
      writeFileSync(join(f.cwd, 'b.txt'), 'lead\n');
      check(git('add', 'b.txt').status === 0, 'git add lead failed');
      check(git('commit', '-q', '-m', 'lead').status === 0, 'git commit lead failed');
      metadataBase = git('rev-parse', 'HEAD').stdout.trim();
    }
    check(git('merge', '-q', '--no-ff', '-m', 'merge worker', branch).status === 0, 'git merge failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_sha: baseSha, start_exit_code: 0 });
    writeFileSync(join(f.state, 'workers.jsonl'), `${js({ ts: '2026-11-14T10:00:01.000Z', point: 'team-worker', role: 'executor', name: `${team}/executor`, team, session_id: `5e5e5e5e-0000-4000-8000-0000000000${id.slice(-2)}`, started_with: { model: 'haiku' } })}\n`);
    const metaDir = join(await teamDirOf(f), team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: metadataBase }]));
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${id} Test rejected metadata`, status: 'completed', owner: 'worker-1' }] } },
      readTask: { 'task-1': { id: 'task-1', status: 'completed', owner: 'worker-1', result: 'Summary: changed a.txt.\nStatus: success' } },
    });
    const rr = f.run(['result', id], scenario, { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE, OMC_PROVIDER_TASK_LOG_MODULE: LOG_MODULE });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  };
  it('(L8g) result with an unresolvable worktree baseCommit: the task-start SHA is the fallback base and the verdict stays success', async () => {
    await metadataRejectedFallback({ id: 'e0000044', kind: 'unresolvable' });
  });
  it('(L8h) result with a worktree baseCommit outside the worker branch ancestry: the task-start SHA is the fallback base and the verdict stays success', async () => {
    await metadataRejectedFallback({ id: 'e0000045', kind: 'non-ancestor' });
  });
  const relationshipResult = async ({ id, kind }) => {
    const f = fixture();
    const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(f.cwd, 'root.txt'), 'root\n');
    check(git('add', 'root.txt').status === 0, 'git add root failed');
    check(git('commit', '-q', '-m', 'root').status === 0, 'git commit root failed');
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const team = `ptask-${id}-x`;
    const branch = `omc-team/${team}/executor`;
    let expectedBase;
    let expectedFiles;
    if (kind === 'boundary-ancestor') {
      writeFileSync(join(f.cwd, 'd.txt'), 'boundary\n');
      check(git('add', 'd.txt').status === 0, 'git add boundary failed');
      check(git('commit', '-q', '-m', 'boundary').status === 0, 'git commit boundary failed');
      writeFileSync(join(f.cwd, 'b.txt'), 'side\n');
      check(git('checkout', '-q', '-b', 'side').status === 0, 'git checkout side failed');
      check(git('add', 'b.txt').status === 0, 'git add side failed');
      check(git('commit', '-q', '-m', 'side base').status === 0, 'git commit side failed');
      const wtBase = git('rev-parse', 'HEAD').stdout.trim();
      check(git('checkout', '-q', '-b', branch, wtBase).status === 0, 'git checkout worker branch failed');
      writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
      check(git('add', 'w.txt').status === 0, 'git add worker failed');
      check(git('commit', '-q', '-m', 'worker').status === 0, 'git commit worker failed');
      check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: wtBase }]));
      expectedBase = wtBase;
      expectedFiles = 1;
    } else {
      writeFileSync(join(f.cwd, 'b1.txt'), 'base1\n');
      writeFileSync(join(f.cwd, 'b2.txt'), 'base2\n');
      check(git('checkout', '-q', '-b', 'side').status === 0, 'git checkout side failed');
      check(git('add', 'b1.txt', 'b2.txt').status === 0, 'git add side files failed');
      check(git('commit', '-q', '-m', 'side base').status === 0, 'git commit side failed');
      const wtBase = git('rev-parse', 'HEAD').stdout.trim();
      check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
      writeFileSync(join(f.cwd, 'd.txt'), 'boundary\n');
      check(git('add', 'd.txt').status === 0, 'git add boundary failed');
      check(git('commit', '-q', '-m', 'boundary').status === 0, 'git commit boundary failed');
      const boundary = git('rev-parse', 'HEAD').stdout.trim();
      check(git('checkout', '-q', '-b', branch, wtBase).status === 0, 'git checkout worker branch failed');
      check(git('merge', '-q', '--no-ff', '-m', 'merge leader', boundary).status === 0, 'git merge leader failed');
      writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
      check(git('add', 'w.txt').status === 0, 'git add worker failed');
      check(git('commit', '-q', '-m', 'worker').status === 0, 'git commit worker failed');
      check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: wtBase }]));
      expectedBase = boundary;
      expectedFiles = 3;
    }
    writeFileSync(join(f.state, 'workers.jsonl'), `${js({ ts: '2026-11-14T10:00:01.000Z', point: 'team-worker', role: 'executor', name: `${team}/executor`, team, session_id: `5e5e5e5e-0000-4000-8000-0000000000${id.slice(-2)}`, started_with: { model: 'haiku' } })}\n`);
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${id} Test relationship`, status: 'completed', owner: 'worker-1' }] } },
      readTask: { 'task-1': { id: 'task-1', status: 'completed', owner: 'worker-1', result: 'Summary: changed.\nStatus: success' } },
    });
    const rr = f.run(['result', id], scenario, { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE, OMC_PROVIDER_TASK_LOG_MODULE: LOG_MODULE });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes(`changes: ${expectedFiles} file(s), +${expectedFiles}/-0 lines`), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  };
  it('(L8i) result when the leader boundary is an ancestor of the worktree base: the worktree base is selected and the verdict stays success', async () => {
    await relationshipResult({ id: 'e0000046', kind: 'boundary-ancestor' });
  });
  it('(L8j) result when the worktree base and leader boundary are incomparable: the leader boundary is selected and the verdict stays success', async () => {
    await relationshipResult({ id: 'e0000047', kind: 'incomparable' });
  });
  it('(L8k) result with workspace-anchored worktree metadata above the repo (no start_sha): the metadata base is selected, changes count and the verdict stays success', async () => {
    const f = fixture();
    const id = 'e0000048';
    const team = `ptask-${id}-x`;
    const ws = join(f.dir, 'ws');
    const repo = join(ws, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(ws, '.omc-workspace'), '{}\n');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const branch = `omc-team/${team}/executor`;
    check(git('checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
    writeFileSync(join(repo, 'a.txt'), 'worker\n');
    check(git('commit', '-q', '-am', 'worker').status === 0, 'git commit worker failed');
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    check(git('merge', '-q', '--ff-only', branch).status === 0, 'git merge failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: repo, start_exit_code: 0 });
    const metaDir = join(ws, '.omc', 'state', 'team', team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
    writeFileSync(join(f.state, 'workers.jsonl'), `${js({ ts: '2026-11-14T10:00:01.000Z', point: 'team-worker', role: 'executor', name: `${team}/executor`, team, session_id: `5e5e5e5e-0000-4000-8000-0000000000${id.slice(-2)}`, started_with: { model: 'haiku' } })}\n`);
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${id} Test workspace`, status: 'completed', owner: 'worker-1' }] } },
      readTask: { 'task-1': { id: 'task-1', status: 'completed', owner: 'worker-1', result: 'Summary: changed a.txt.\nStatus: success' } },
    });
    const savedStateDir = f.env.OMC_STATE_DIR;
    delete f.env.OMC_STATE_DIR;
    let rr;
    try {
      rr = f.run(['result', id], scenario, { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE, OMC_PROVIDER_TASK_LOG_MODULE: LOG_MODULE, TMPDIR: join(f.dir, 'not-tmp') });
    } finally {
      if (savedStateDir !== undefined) f.env.OMC_STATE_DIR = savedStateDir;
    }
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  });
  const runSuccessResult = (f, id, team, extraEnv = {}) => {
    writeFileSync(join(f.state, 'workers.jsonl'), `${js({ ts: '2026-11-14T10:00:01.000Z', point: 'team-worker', role: 'executor', name: `${team}/executor`, team, session_id: `5e5e5e5e-0000-4000-8000-0000000000${id.slice(-2)}`, started_with: { model: 'haiku' } })}\n`);
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${id} Test canonical`, status: 'completed', owner: 'worker-1' }] } },
      readTask: { 'task-1': { id: 'task-1', status: 'completed', owner: 'worker-1', result: 'Summary: changed a.txt.\nStatus: success' } },
    });
    return f.run(['result', id], scenario, { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE, OMC_PROVIDER_TASK_LOG_MODULE: LOG_MODULE, ...extraEnv });
  };
  const canonicalMetadataResult = async ({ id, kind }) => {
    const f = fixture();
    const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const team = `ptask-${id}-x`;
    const branch = `omc-team/${team}/executor`;
    check(git('checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'worker\n');
    check(git('commit', '-q', '-am', 'worker').status === 0, 'git commit worker failed');
    const workerTip = git('rev-parse', 'HEAD').stdout.trim();
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    check(git('merge', '-q', '--ff-only', branch).status === 0, 'git merge failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
    let rr;
    if (kind === 'legacy') {
      const metaDir = join(f.cwd, '.omc', 'state', 'team-bridge', team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      const savedStateDir = f.env.OMC_STATE_DIR;
      delete f.env.OMC_STATE_DIR;
      try { rr = runSuccessResult(f, id, team); } finally { if (savedStateDir !== undefined) f.env.OMC_STATE_DIR = savedStateDir; }
    } else {
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      if (kind === 'conflict') {
        const staleDir = join(f.cwd, '.omc', 'state', 'team', team);
        mkdirSync(staleDir, { recursive: true });
        writeFileSync(join(staleDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: workerTip }]));
      }
      rr = runSuccessResult(f, id, team);
    }
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  };
  it('(L8l) result with centralized OMC_STATE_DIR worktree metadata: the centralized base, counts and success verdict are used', async () => {
    await canonicalMetadataResult({ id: 'e0000049', kind: 'centralized' });
  });
  it('(L8m) result with centralized metadata conflicting with a stale local .omc record: the canonical centralized root wins', async () => {
    await canonicalMetadataResult({ id: 'e0000050', kind: 'conflict' });
  });
  it('(L8n) result with legacy team-bridge worktree metadata: the legacy record is read', async () => {
    await canonicalMetadataResult({ id: 'e0000051', kind: 'legacy' });
  });
  it('(L8o) result without worktree metadata when the task-start commit entered the leader through a side-branch merge: the merge-base/task-start fallback keeps success', async () => {
    const f = fixture();
    const id = 'e0000052';
    const team = `ptask-${id}-x`;
    const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
    check(git('add', 'a.txt').status === 0, 'git add root failed');
    check(git('commit', '-q', '-m', 'root').status === 0, 'git commit root failed');
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    check(git('checkout', '-q', '-b', 'taskbase').status === 0, 'git checkout taskbase failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'start\n');
    check(git('commit', '-q', '-am', 'task start').status === 0, 'git commit task start failed');
    const startSha = git('rev-parse', 'HEAD').stdout.trim();
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    writeFileSync(join(f.cwd, 'm.txt'), 'lead\n');
    check(git('add', 'm.txt').status === 0, 'git add lead failed');
    check(git('commit', '-q', '-m', 'lead').status === 0, 'git commit lead failed');
    check(git('merge', '-q', '--no-ff', '-m', 'merge side', 'taskbase').status === 0, 'git merge side failed');
    const branch = `omc-team/${team}/executor`;
    check(git('checkout', '-q', '-b', branch, startSha).status === 0, 'git checkout worker branch failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
    check(git('commit', '-q', '-am', 'worker fix').status === 0, 'git commit worker fix failed');
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_sha: startSha, start_exit_code: 0 });
    const rr = runSuccessResult(f, id, team);
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${startSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  });
  const identityMetadataResult = async ({ id, kind }) => {
    const f = fixture();
    const ws = join(f.dir, 'ws');
    const repo = join(ws, 'repo');
    mkdirSync(repo, { recursive: true });
    if (kind !== 'origin') writeFileSync(join(ws, '.omc-workspace'), kind === 'workspace-id' ? JSON.stringify({ id: 'my workspace' }) + '\n' : '{}\n');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    if (kind === 'origin') check(git('remote', 'add', 'origin', 'https://example.com/acme/project.git').status === 0, 'git remote add failed');
    const team = `ptask-${id}-x`;
    const branch = `omc-team/${team}/executor`;
    check(git('checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
    writeFileSync(join(repo, 'a.txt'), 'worker\n');
    check(git('commit', '-q', '-am', 'worker').status === 0, 'git commit worker failed');
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    check(git('merge', '-q', '--ff-only', branch).status === 0, 'git merge failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: repo, start_exit_code: 0 });
    const metaDir = join(await teamDirOf(f, repo), team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
    const rr = runSuccessResult(f, id, team);
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  };
  it('(L8p) result with a centralized workspace identity (explicit id) worktree metadata: base, counts and success verdict', async () => {
    await identityMetadataResult({ id: 'e0000053', kind: 'workspace-id' });
  });
  it('(L8q) result with a centralized workspace identity (no id) worktree metadata: base, counts and success verdict', async () => {
    await identityMetadataResult({ id: 'e0000054', kind: 'workspace-noid' });
  });
  it('(L8r) result with a centralized repository origin-URL identity worktree metadata: base, counts and success verdict', async () => {
    await identityMetadataResult({ id: 'e0000055', kind: 'origin' });
  });
  it('(L8s) result where a workspace marker is sensitive (temp root): repository-local metadata is used and the verdict stays success', async () => {
    const f = fixture();
    const id = 'e0000056';
    const team = `ptask-${id}-x`;
    const ws = join(f.dir, 'ws');
    const repo = join(ws, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(ws, '.omc-workspace'), '{}\n');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const branch = `omc-team/${team}/executor`;
    check(git('checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
    writeFileSync(join(repo, 'a.txt'), 'worker\n');
    check(git('commit', '-q', '-am', 'worker').status === 0, 'git commit worker failed');
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    check(git('merge', '-q', '--ff-only', branch).status === 0, 'git merge failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: repo, start_exit_code: 0 });
    const metaDir = join(repo, '.omc', 'state', 'team', team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
    const savedStateDir = f.env.OMC_STATE_DIR;
    delete f.env.OMC_STATE_DIR;
    let rr;
    try { rr = runSuccessResult(f, id, team, { TMPDIR: f.dir }); } finally { if (savedStateDir !== undefined) f.env.OMC_STATE_DIR = savedStateDir; }
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  });
  it('(L8t) result with a symlinked task cwd into a marked workspace: the physical workspace metadata is used and the verdict stays success', async () => {
    const f = fixture();
    const id = 'e0000057';
    const team = `ptask-${id}-x`;
    const ws = join(f.dir, 'ws');
    const repo = join(ws, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(ws, '.omc-workspace'), '{}\n');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const branch = `omc-team/${team}/executor`;
    check(git('checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
    writeFileSync(join(repo, 'a.txt'), 'worker\n');
    check(git('commit', '-q', '-am', 'worker').status === 0, 'git commit worker failed');
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    check(git('merge', '-q', '--ff-only', branch).status === 0, 'git merge failed');
    const alias = join(f.dir, 'alias');
    symlinkSync(repo, alias, 'dir');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: alias, start_exit_code: 0 });
    const metaDir = join(ws, '.omc', 'state', 'team', team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
    const savedStateDir = f.env.OMC_STATE_DIR;
    delete f.env.OMC_STATE_DIR;
    let rr;
    try { rr = runSuccessResult(f, id, team, { TMPDIR: join(f.dir, 'not-tmp') }); } finally { if (savedStateDir !== undefined) f.env.OMC_STATE_DIR = savedStateDir; }
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  });
  const extraRootResult = async ({ id, kind }) => {
    const f = fixture();
    const team = `ptask-${id}-x`;
    const branch = `omc-team/${team}/executor`;
    let repo;
    let taskCwd;
    let ws = null;
    if (kind === 'linked') {
      const primary = join(f.dir, 'primary');
      repo = primary;
      taskCwd = join(f.dir, 'linked');
    } else if (kind === 'relative') {
      repo = join(f.dir, 'repo');
      taskCwd = repo;
    } else {
      ws = join(f.dir, kind === 'hidden' ? '.hidden-ws' : 'ws');
      repo = join(ws, 'repo');
      taskCwd = repo;
      mkdirSync(ws, { recursive: true });
      if (kind === 'fifo') {
        const marker = join(ws, '.omc-workspace');
        if (spawnSync('mkfifo', [marker]).status !== 0) return;
      } else {
        writeFileSync(join(ws, '.omc-workspace'), '{}\n');
      }
    }
    mkdirSync(repo, { recursive: true });
    const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' }).status === 0, 'git init failed');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    check(git(repo, 'add', 'a.txt').status === 0, 'git add failed');
    check(git(repo, 'commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git(repo, 'rev-parse', 'HEAD').stdout.trim();
    if (kind === 'linked') check(git(repo, 'worktree', 'add', '-q', '-b', 'anchor', taskCwd).status === 0, 'worktree add failed');
    const main = git(taskCwd, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    check(git(taskCwd, 'checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
    writeFileSync(join(taskCwd, 'a.txt'), 'worker\n');
    check(git(taskCwd, 'commit', '-q', '-am', 'worker').status === 0, 'git commit worker failed');
    check(git(taskCwd, 'checkout', '-q', main).status === 0, 'git checkout main failed');
    check(git(taskCwd, 'merge', '-q', '--ff-only', branch).status === 0, 'git merge failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: taskCwd, start_exit_code: 0 });
    let extraEnv = {};
    if (kind === 'linked') {
      const metaDir = join(await teamDirOf(f, taskCwd), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
    } else if (kind === 'relative') {
      const repoReal = realpathSync(repo);
      const projectId = `${basename(repoReal).replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(repoReal).digest('hex').slice(0, 16)}`;
      const metaDir = join(repo, 'rel-state', projectId, 'state', 'team', team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      extraEnv = { OMC_STATE_DIR: 'rel-state' };
    } else if (kind === 'fifo') {
      const wsReal = realpathSync(ws);
      const projectId = `${basename(wsReal).replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(wsReal).digest('hex').slice(0, 16)}`;
      const metaDir = join(f.dir, 'central', projectId, 'state', 'team', team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      extraEnv = { OMC_STATE_DIR: join(f.dir, 'central') };
    } else {
      const metaDir = join(repo, '.omc', 'state', 'team', team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      extraEnv = { OMC_STATE_DIR: '', TMPDIR: join(f.dir, 'not-tmp'), ...(kind === 'disable' ? { OMC_DISABLE_MULTIREPO: '1' } : {}) };
    }
    const rr = runSuccessResult(f, id, team, extraEnv);
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  };
  it('(L8u) result with centralized metadata from a linked worktree: primary-root identity selected, counts and success verdict', async () => {
    await extraRootResult({ id: 'e0000058', kind: 'linked' });
  });
  it('(L8v) result with OMC_DISABLE_MULTIREPO=1 beneath a marker: repository-local metadata selected and success verdict', async () => {
    await extraRootResult({ id: 'e0000059', kind: 'disable' });
  });
  it('(L8w) result with a hidden workspace marker directory: marker rejected, repository-local metadata selected and success verdict', async () => {
    await extraRootResult({ id: 'e0000060', kind: 'hidden' });
  });
  it('(L8x) result with a relative OMC_STATE_DIR: anchored to the task cwd, counts and success verdict', async () => {
    await extraRootResult({ id: 'e0000061', kind: 'relative' });
  });
  it('(L8y) result with a non-regular workspace marker: rejected without blocking, centralized metadata selected and success verdict', async () => {
    await extraRootResult({ id: 'e0000062', kind: 'fifo' });
  });
  it('(L8z) result with centralized metadata inside a submodule: submodule own identity, counts and success verdict', async () => {
    const f = fixture();
    const id = 'e0000063';
    const team = `ptask-${id}-x`;
    const inner = join(f.dir, 'inner');
    const outer = join(f.dir, 'outer');
    const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(spawnSync('git', ['init', '-q', inner], { encoding: 'utf8' }).status === 0, 'inner init failed');
    writeFileSync(join(inner, 'f.txt'), 'base\n');
    check(git(inner, 'add', '.').status === 0, 'inner add failed');
    check(git(inner, 'commit', '-q', '-m', 'inner').status === 0, 'inner commit failed');
    check(spawnSync('git', ['init', '-q', outer], { encoding: 'utf8' }).status === 0, 'outer init failed');
    writeFileSync(join(outer, 'o.txt'), 'outer\n');
    check(git(outer, 'add', '.').status === 0, 'outer add failed');
    check(git(outer, 'commit', '-q', '-m', 'outer').status === 0, 'outer commit failed');
    check(git(outer, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'sub').status === 0, 'submodule add failed');
    check(git(outer, 'commit', '-q', '-m', 'add sub').status === 0, 'outer commit sub failed');
    const sub = join(outer, 'sub');
    const baseSha = git(sub, 'rev-parse', 'HEAD').stdout.trim();
    const main = git(sub, 'rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const branch = `omc-team/${team}/executor`;
    check(git(sub, 'checkout', '-q', '-b', branch).status === 0, 'sub checkout branch failed');
    writeFileSync(join(sub, 'f.txt'), 'worker\n');
    check(git(sub, 'commit', '-q', '-am', 'worker').status === 0, 'sub worker commit failed');
    check(git(sub, 'checkout', '-q', main).status === 0, 'sub back to main failed');
    check(git(sub, 'merge', '-q', '--ff-only', branch).status === 0, 'sub fast-forward merge failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: sub, start_exit_code: 0 });
    const metaDir = join(await teamDirOf(f, sub), team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
    const rr = runSuccessResult(f, id, team);
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  });
  it('(L8aa) result with a workspace marker more than 64 levels above the task cwd: metadata is found and the verdict stays success', async () => {
    const f = fixture();
    const id = 'e0000064';
    const team = `ptask-${id}-x`;
    const ws = join(f.dir, 'ws');
    let deep = ws;
    for (let i = 0; i < 66; i++) deep = join(deep, `d${i}`);
    const repo = join(deep, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(ws, '.omc-workspace'), '{}\n');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const branch = `omc-team/${team}/executor`;
    check(git('checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
    writeFileSync(join(repo, 'a.txt'), 'worker\n');
    check(git('commit', '-q', '-am', 'worker').status === 0, 'git commit worker failed');
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    check(git('merge', '-q', '--ff-only', branch).status === 0, 'git merge failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: repo, start_exit_code: 0 });
    const metaDir = join(ws, '.omc', 'state', 'team', team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
    const rr = runSuccessResult(f, id, team, { OMC_STATE_DIR: '', TMPDIR: join(f.dir, 'not-tmp') });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  });
  const probeFailureResult = async ({ id, mode }) => {
    const f = fixture();
    const team = `ptask-${id}-x`;
    const branch = `omc-team/${team}/executor`;
    const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    writeFileSync(join(f.cwd, 'm.txt'), 'lead\n');
    check(git('add', 'm.txt').status === 0, 'git add lead failed');
    check(git('commit', '-q', '-m', 'lead').status === 0, 'git commit lead failed');
    check(git('checkout', '-q', '-b', branch, baseSha).status === 0, 'git checkout branch failed');
    writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
    check(git('add', 'w.txt').status === 0, 'git add worker failed');
    check(git('commit', '-q', '-m', 'worker').status === 0, 'git commit worker failed');
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
    const metaDir = join(await teamDirOf(f), team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
    const wrapper = join(f.dir, 'git-wrap.cjs');
    writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\nif (process.env.WRAP_MODE === 'revlist' && args[0] === 'rev-list') process.exit(1);\nif (process.env.WRAP_MODE === 'parent' && args[0] === 'rev-parse' && args.some((a) => a.endsWith('^1'))) process.exit(1);\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
    const rr = runSuccessResult(f, id, team, { OMC_PROVIDER_TASK_GIT_BIN: wrapper, WRAP_MODE: mode });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-0 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  };
  it('(L8ab) result with a failed first-parent rev-list probe: worktree baseCommit fallback, counts and success verdict', async () => {
    await probeFailureResult({ id: 'e0000065', mode: 'revlist' });
  });
  it('(L8ac) result with a failed first-parent parent lookup probe: worktree baseCommit fallback, counts and success verdict', async () => {
    await probeFailureResult({ id: 'e0000066', mode: 'parent' });
  });
  it('(L8ad) result with non-array/malformed worktree metadata before a valid entry: valid entry selected, counts and success verdict', async () => {
    const f = fixture();
    const id = 'e0000067';
    const team = `ptask-${id}-x`;
    const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const branch = `omc-team/${team}/executor`;
    check(git('checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'worker\n');
    check(git('commit', '-q', '-am', 'worker').status === 0, 'git commit worker failed');
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    check(git('merge', '-q', '--ff-only', branch).status === 0, 'git merge failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
    const stateDir = join(f.cwd, '.omc', 'state', 'team', team);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'worktrees.json'), js({ workerName: 'executor', baseCommit: baseSha }));
    const legacyDir = join(f.cwd, '.omc', 'state', 'team-bridge', team);
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'worktrees.json'), js([null, {}, { workerName: 'other', baseCommit: baseSha }, { workerName: 'executor' }, { workerName: 'executor', baseCommit: 'not-a-sha' }, { workerName: 'executor', baseCommit: baseSha }]));
    const rr = runSuccessResult(f, id, team, { OMC_STATE_DIR: '' });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  });
  it('(L8ae) result with a HOME workspace marker above the repo: walk stops at HOME and repo identity metadata is used with success verdict', async () => {
    const f = fixture();
    const id = 'e0000068';
    const team = `ptask-${id}-x`;
    const home = f.env.HOME;
    const repo = join(home, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(home, '.omc-workspace'), JSON.stringify({ id: 'home-workspace' }) + '\n');
    const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(repo, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    const branch = `omc-team/${team}/executor`;
    check(git('checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
    writeFileSync(join(repo, 'a.txt'), 'worker\n');
    check(git('commit', '-q', '-am', 'worker').status === 0, 'git commit worker failed');
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    check(git('merge', '-q', '--ff-only', branch).status === 0, 'git merge failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: repo, start_exit_code: 0 });
    const repoReal = realpathSync(repo);
    const projectId = `${basename(repoReal).replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(repoReal).digest('hex').slice(0, 16)}`;
    const central = join(f.dir, 'central');
    const metaDir = join(central, projectId, 'state', 'team', team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
    const rr = runSuccessResult(f, id, team, { OMC_STATE_DIR: central });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  });
  it('(L8af) result with an empty-history first-parent HEAD probe failure: worktree baseCommit fallback, counts and success verdict', async () => {
    const f = fixture();
    const id = 'e0000069';
    const team = `ptask-${id}-x`;
    const branch = `omc-team/${team}/executor`;
    const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    check(git('checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'worker\n');
    check(git('commit', '-q', '-am', 'worker').status === 0, 'git commit worker failed');
    check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    check(git('merge', '-q', '--ff-only', branch).status === 0, 'git merge failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
    const metaDir = join(await teamDirOf(f), team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
    const wrapper = join(f.dir, 'git-wrap.cjs');
    writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\nif (args[0] === 'rev-parse' && args.includes('HEAD')) process.exit(1);\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
    const rr = runSuccessResult(f, id, team, { OMC_PROVIDER_TASK_GIT_BIN: wrapper });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `base: ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
  });
  const boundarySemanticsResult = async ({ id, kind }) => {
    const f = fixture();
    const team = `ptask-${id}-x`;
    const branch = `omc-team/${team}/executor`;
    const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    let expectedBase;
    if (kind === 'untouched') {
      writeFileSync(join(f.cwd, 'l.txt'), 'lead\n');
      check(git('add', 'l.txt').status === 0, 'git add lead failed');
      check(git('commit', '-q', '-m', 'lead').status === 0, 'git commit lead failed');
      expectedBase = git('rev-parse', 'HEAD').stdout.trim();
      check(git('branch', branch, baseSha).status === 0, 'git branch failed');
      check(git('checkout', '-q', branch).status === 0, 'git checkout branch failed');
      check(git('merge', '-q', '--ff-only', main).status === 0, 'git merge ff failed');
      check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
    } else {
      check(git('checkout', '-q', '-b', branch).status === 0, 'git checkout branch failed');
      writeFileSync(join(f.cwd, 'a.txt'), 'worker impl\n');
      check(git('commit', '-q', '-am', 'impl').status === 0, 'git commit impl failed');
      check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
      check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, 'git merge impl failed');
      const leaderMerge = git('rev-parse', 'HEAD').stdout.trim();
      check(git('checkout', '-q', branch).status === 0, 'git checkout branch failed');
      check(git('merge', '-q', '--ff-only', leaderMerge).status === 0, 'git merge leader failed');
      writeFileSync(join(f.cwd, 'debug.txt'), 'debug\n');
      check(git('add', 'debug.txt').status === 0, 'git add debug failed');
      check(git('commit', '-q', '-m', 'add debug').status === 0, 'git commit add debug failed');
      check(git('rm', '-q', 'debug.txt').status === 0, 'git rm debug failed');
      check(git('commit', '-q', '-m', 'remove debug').status === 0, 'git commit remove debug failed');
      check(git('checkout', '-q', main).status === 0, 'git checkout main failed');
      expectedBase = baseSha;
    }
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
    const metaDir = join(await teamDirOf(f), team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
    const rr = runSuccessResult(f, id, team);
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `base: ${js(w.header)}`);
    if (kind === 'untouched') {
      check(w.status === 'unknown' && w.handoff === true && w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
      check(w.header.includes('changes: 0 file(s), +0/-0 lines'), `changes: ${js(w.header)}`);
      check(f.task(id).verdict && f.task(id).verdict.status === 'unknown', js(f.task(id).verdict));
    } else {
      check(w.status === 'success' && w.handoff === false && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
      check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes: ${js(w.header)}`);
      check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
    }
  };
  it('(L8ag) result with worker incorporating a leader merge of its implementation: implementation counts and success verdict', async () => {
    await boundarySemanticsResult({ id: 'e0000070', kind: 'leader-merge' });
  });
  it('(L8ah) result with an untouched worker advanced to the leader tip: zero changes and unknown verdict from success_without_changes', async () => {
    await boundarySemanticsResult({ id: 'e0000071', kind: 'untouched' });
  });
  it('(L8ai) result with reflog failure/empty/mismatch and history-probe failure: fallback baseline, counts and persisted verdicts', async () => {
    const wrap = (f, body) => {
      const p = join(f.dir, 'git-wrap.cjs');
      writeFileSync(p, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\n${body}\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
      return p;
    };
    for (const [idx, mode] of ['fail', 'empty', 'mismatch'].entries()) {
      const f = fixture();
      const id = `e00000${72 + idx}`;
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, `${mode}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'base\n');
      check(git('add', 'a.txt').status === 0, `${mode}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${mode}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      check(git('checkout', '-q', '-b', branch).status === 0, `${mode}: checkout failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'worker\n');
      check(git('commit', '-q', '-am', 'worker').status === 0, `${mode}: commit failed`);
      check(git('checkout', '-q', main).status === 0, `${mode}: back to main failed`);
      check(git('merge', '-q', '--ff-only', branch).status === 0, `${mode}: merge failed`);
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      const body = mode === 'fail' ? "if (args[0] === 'reflog') process.exit(1);" : mode === 'empty' ? "if (args[0] === 'reflog') process.exit(0);" : "if (args[0] === 'reflog') { console.log('0000000000000000000000000000000000000000\\u0000commit: wrong'); process.exit(0); }";
      const rr = runSuccessResult(f, id, team, { OMC_PROVIDER_TASK_GIT_BIN: wrap(f, body) });
      check(rr.status === 0, `${mode}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${mode}: ${js(w)}`);
      check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `${mode}: base ${js(w.header)}`);
      check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `${mode}: changes ${js(w.header)}`);
      check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${mode}: verdict ${js(f.task(id).verdict)}`);
    }
    const f = fixture();
    const id = 'e0000075';
    const team = `ptask-${id}-x`;
    const branch = `omc-team/${team}/executor`;
    const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'history: git init failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'base\n');
    check(git('add', 'a.txt').status === 0, 'history: git add failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'history: git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    check(git('checkout', '-q', '-b', branch).status === 0, 'history: checkout failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'worker impl\n');
    check(git('commit', '-q', '-am', 'impl').status === 0, 'history: impl failed');
    check(git('checkout', '-q', main).status === 0, 'history: back main failed');
    check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, 'history: merge impl failed');
    const leaderMerge = git('rev-parse', 'HEAD').stdout.trim();
    check(git('checkout', '-q', branch).status === 0, 'history: back branch failed');
    check(git('merge', '-q', '--ff-only', leaderMerge).status === 0, 'history: incorporate failed');
    writeFileSync(join(f.cwd, 'debug.txt'), 'debug\n');
    check(git('add', 'debug.txt').status === 0, 'history: add debug failed');
    check(git('commit', '-q', '-m', 'add debug').status === 0, 'history: commit add failed');
    check(git('rm', '-q', 'debug.txt').status === 0, 'history: rm debug failed');
    check(git('commit', '-q', '-m', 'remove debug').status === 0, 'history: commit remove failed');
    check(git('checkout', '-q', main).status === 0, 'history: back main 2 failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
    const metaDir = join(await teamDirOf(f), team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
    const rr = runSuccessResult(f, id, team, { OMC_PROVIDER_TASK_GIT_BIN: wrap(f, "if (args[0] === 'reflog') process.exit(1);\nif (args[0] === 'rev-list' && args.includes('--parents')) process.exit(1);") });
    check(rr.status === 0, `history: result exit ${rr.status}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'unknown' && w.handoff === true && w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(typeof w.header === 'string' && w.header.includes(`base ${leaderMerge.slice(0, 12)}`), `history: base ${js(w.header)}`);
    check(w.header.includes('changes: 0 file(s), +0/-0 lines'), `history: changes ${js(w.header)}`);
    check(f.task(id).verdict && f.task(id).verdict.status === 'unknown', js(f.task(id).verdict));
  });
  it('(L8aj) result with leader merge provenance: worker ff to leader merge and unrelated leader feature merge stay success', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, 'git init failed');
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, 'git add failed');
      check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      let expectedBase;
      if (kind === 'q2') {
        check(git('checkout', '-q', '-b', branch).status === 0, 'checkout failed');
        writeFileSync(join(f.cwd, 'a.txt'), 'worker impl\n');
        check(git('commit', '-q', '-am', 'impl').status === 0, 'impl failed');
        check(git('checkout', '-q', main).status === 0, 'back main failed');
        check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, 'merge impl failed');
        const merged = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', branch).status === 0, 'back branch failed');
        check(git('merge', '-q', '--ff-only', merged).status === 0, 'ff merge failed');
        check(git('checkout', '-q', main).status === 0, 'back main 2 failed');
        expectedBase = baseSha;
      } else {
        check(git('checkout', '-q', '-b', 'feature').status === 0, 'feature failed');
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('commit', '-q', '-am', 'feature').status === 0, 'feature commit failed');
        check(git('checkout', '-q', main).status === 0, 'back main failed');
        check(git('merge', '-q', '--no-ff', '-m', 'merge feature', 'feature').status === 0, 'merge feature failed');
        const merged = git('rev-parse', 'HEAD').stdout.trim();
        check(git('branch', branch, baseSha).status === 0, 'branch failed');
        check(git('checkout', '-q', branch).status === 0, 'checkout branch failed');
        check(git('merge', '-q', '--ff-only', main).status === 0, 'merge main failed');
        writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
        check(git('commit', '-q', '-am', 'restore').status === 0, 'restore commit failed');
        check(git('checkout', '-q', main).status === 0, 'back main 2 failed');
        expectedBase = merged;
      }
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      const rr = runSuccessResult(f, id, team);
      check(rr.status === 0, `result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
      check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `base ${js(w.header)}`);
      check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes ${js(w.header)}`);
      check(f.task(id).verdict && f.task(id).verdict.status === 'success', js(f.task(id).verdict));
    };
    await runCase('e0000076', 'q2');
    await runCase('e0000077', 'q3');
  });
  it('(L8ak) result with failed/empty reflog merge-parent fallback and multi-tip reflog: baseline, counts and persisted verdicts', async () => {
    const wrap = (f, body) => {
      const p = join(f.dir, 'git-wrap.cjs');
      writeFileSync(p, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\n${body}\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
      return p;
    };
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      let expectedBase = baseSha;
      let worktreeBase = baseSha;
      let expectedChanges = 'changes: 1 file(s), +1/-1 lines';
      let body = "if (args[0] === 'reflog') process.exit(1);";
      if (kind === 'accept-fallback' || kind === 'empty-fallback') {
        if (kind === 'empty-fallback') body = "if (args[0] === 'reflog') process.exit(0);";
        check(git('checkout', '-q', '-b', branch).status === 0, `${kind}: checkout failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'worker impl\n');
        check(git('commit', '-q', '-am', 'impl').status === 0, `${kind}: impl commit failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: merge impl failed`);
        const merged = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', merged).status === 0, `${kind}: incorporate failed`);
        writeFileSync(join(f.cwd, 'debug.txt'), 'debug\n');
        check(git('add', 'debug.txt').status === 0, `${kind}: add debug failed`);
        check(git('commit', '-q', '-m', 'add debug').status === 0, `${kind}: commit add failed`);
        check(git('rm', '-q', 'debug.txt').status === 0, `${kind}: rm debug failed`);
        check(git('commit', '-q', '-m', 'remove debug').status === 0, `${kind}: commit remove failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      } else if (kind === 'two-leader-tips') {
        check(git('branch', branch, baseSha).status === 0, `${kind}: branch failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'leader1\n');
        check(git('commit', '-q', '-am', 'leader1').status === 0, `${kind}: leader1 commit failed`);
        const l1 = git('rev-parse', 'HEAD').stdout.trim();
        writeFileSync(join(f.cwd, 'a.txt'), 'leader2\n');
        check(git('commit', '-q', '-am', 'leader2').status === 0, `${kind}: leader2 commit failed`);
        const l2 = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', branch).status === 0, `${kind}: checkout failed`);
        check(git('merge', '-q', '--ff-only', l1).status === 0, `${kind}: merge l1 failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: merge l2 failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
        check(git('commit', '-q', '-am', 'restore').status === 0, `${kind}: restore failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        expectedBase = l2;
      } else {
        const rootSha = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', 'pbase', rootSha).status === 0, `${kind}: pbase failed`);
        writeFileSync(join(f.cwd, 'p.txt'), 'p\n');
        check(git('add', 'p.txt').status === 0, `${kind}: add p failed`);
        check(git('commit', '-q', '-m', 'p').status === 0, `${kind}: commit p failed`);
        const pSha = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', 'bchain', pSha).status === 0, `${kind}: bchain failed`);
        writeFileSync(join(f.cwd, 'b1.txt'), 'b1\n');
        writeFileSync(join(f.cwd, 'b2.txt'), 'b2\n');
        check(git('add', 'b1.txt', 'b2.txt').status === 0, `${kind}: add b failed`);
        check(git('commit', '-q', '-m', 'b').status === 0, `${kind}: commit b failed`);
        const bSha = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        writeFileSync(join(f.cwd, 'l.txt'), 'lead\n');
        check(git('add', 'l.txt').status === 0, `${kind}: add l failed`);
        check(git('commit', '-q', '-m', 'lead').status === 0, `${kind}: commit l failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge p', 'pbase').status === 0, `${kind}: merge p failed`);
        const merged = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', branch, bSha).status === 0, `${kind}: task branch failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'incorporate', merged).status === 0, `${kind}: incorporate failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
        worktreeBase = bSha;
        expectedBase = merged;
        expectedChanges = 'changes: 2 file(s), +2/-0 lines';
      }
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: worktreeBase }]));
      const rr = runSuccessResult(f, id, team, { OMC_PROVIDER_TASK_GIT_BIN: wrap(f, body) });
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
      check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      check(w.header.includes(expectedChanges), `${kind}: changes ${js(w.header)}`);
      check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
    };
    await runCase('e0000078', 'accept-fallback');
    await runCase('e0000079', 'empty-fallback');
    await runCase('e0000080', 'two-leader-tips');
    await runCase('e0000081', 'reject-fallback');
  });
  it('(L8al) result with rebased implementation and boundary-equal worker commit cleanup: baseline, counts and success verdicts', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'base\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      check(git('checkout', '-q', '-b', branch).status === 0, `${kind}: checkout branch failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'worker impl\n');
      check(git('commit', '-q', '-am', 'impl').status === 0, `${kind}: impl commit failed`);
      const implSha = git('rev-parse', 'HEAD').stdout.trim();
      if (kind === 'rebased') {
        const rb = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', baseSha], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
        check(rb.status === 0, `${kind}: rebase failed`);
        check(git('rev-parse', 'HEAD').stdout.trim() !== implSha, `${kind}: rebase rewrote the commit SHA`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: merge impl failed`);
        const merged = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', merged).status === 0, `${kind}: ff merge failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      } else {
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--ff-only', branch).status === 0, `${kind}: leader ff failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        writeFileSync(join(f.cwd, 'debug.txt'), 'debug\n');
        check(git('add', 'debug.txt').status === 0, `${kind}: add debug failed`);
        check(git('commit', '-q', '-m', 'add debug').status === 0, `${kind}: commit add failed`);
        check(git('rm', '-q', 'debug.txt').status === 0, `${kind}: rm debug failed`);
        check(git('commit', '-q', '-m', 'remove debug').status === 0, `${kind}: commit remove failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      }
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      const rr = runSuccessResult(f, id, team);
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
      check(typeof w.header === 'string' && w.header.includes(`base ${baseSha.slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `${kind}: changes ${js(w.header)}`);
      check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
    };
    await runCase('e0000082', 'rebased');
    await runCase('e0000083', 'boundary-cleanup');
  });
  it('(L8am) result with inherited rebase finish and worker-created merge tip: baseline, counts and success verdicts', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      let expectedBase = baseSha;
      let expectedChanges = 'changes: 1 file(s), +1/-0 lines';
      if (kind === 'inherited-rebase') {
        expectedChanges = 'changes: 1 file(s), +1/-1 lines';
        check(git('branch', branch, baseSha).status === 0, `${kind}: branch failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('commit', '-q', '-am', 'leader').status === 0, `${kind}: leader commit failed`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', branch).status === 0, `${kind}: checkout failed`);
        check(git('rebase', '--force-rebase', main).status === 0, `${kind}: rebase failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
        check(git('commit', '-q', '-am', 'fix').status === 0, `${kind}: fix failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
      } else {
        check(git('checkout', '-q', '-b', 'feature').status === 0, `${kind}: feature failed`);
        writeFileSync(join(f.cwd, 'f.txt'), 'feature\n');
        check(git('add', 'f.txt').status === 0, `${kind}: add feature failed`);
        check(git('commit', '-q', '-m', 'feature').status === 0, `${kind}: feature commit failed`);
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: branch failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge feature', 'feature').status === 0, `${kind}: worker merge failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--ff-only', branch).status === 0, `${kind}: leader ff failed`);
      }
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      const rr = runSuccessResult(f, id, team);
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
      check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      check(w.header.includes(expectedChanges), `${kind}: changes ${js(w.header)}`);
      check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
    };
    await runCase('e0000084', 'inherited-rebase');
    await runCase('e0000085', 'worker-merge');
  });
  it('(L8an) result with upstream-only equal-tip rebase and rebased-ff cleanup: baselines, counts and persisted verdicts', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      let expectedBase = baseSha;
      if (kind === 'upstream-only-rebase') {
        check(git('branch', branch, baseSha).status === 0, `${kind}: branch failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('commit', '-q', '-am', 'leader').status === 0, `${kind}: leader commit failed`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', branch).status === 0, `${kind}: checkout failed`);
        const rb = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', main], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
        check(rb.status === 0, `${kind}: rebase failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
      } else {
        check(git('checkout', '-q', '-b', branch).status === 0, `${kind}: checkout branch failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'worker impl\n');
        check(git('commit', '-q', '-am', 'impl').status === 0, `${kind}: impl commit failed`);
        const rb = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', baseSha], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
        check(rb.status === 0, `${kind}: rebase failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--ff-only', branch).status === 0, `${kind}: leader ff failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        writeFileSync(join(f.cwd, 'debug.txt'), 'debug\n');
        check(git('add', 'debug.txt').status === 0, `${kind}: add debug failed`);
        check(git('commit', '-q', '-m', 'add debug').status === 0, `${kind}: commit add failed`);
        check(git('rm', '-q', 'debug.txt').status === 0, `${kind}: rm debug failed`);
        check(git('commit', '-q', '-m', 'remove debug').status === 0, `${kind}: commit remove failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      }
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      const rr = runSuccessResult(f, id, team);
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      if (kind === 'upstream-only-rebase') {
        check(w.status === 'unknown' && w.handoff === true && w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(w.header.includes('changes: 0 file(s), +0/-0 lines'), `${kind}: changes ${js(w.header)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'unknown', `${kind}: verdict ${js(f.task(id).verdict)}`);
      } else {
        check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `${kind}: changes ${js(w.header)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
      }
    };
    await runCase('e0000086', 'upstream-only-rebase');
    await runCase('e0000087', 'rebased-ff-cleanup');
  });
  it('(L8ao) result with cherry-pick, revert, reset, pull and leader-sync merge: baselines, counts and persisted verdicts', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      let metadataBase = baseSha;
      let expectedBase = baseSha;
      let expectedChanges = 'changes: 1 file(s), +1/-0 lines';
      let expectSuccess = true;
      if (kind === 'cherry-pick') {
        check(git('checkout', '-q', '-b', 'feature').status === 0, `${kind}: feature failed`);
        writeFileSync(join(f.cwd, 'f.txt'), 'feature\n');
        check(git('add', 'f.txt').status === 0, `${kind}: add feature failed`);
        check(git('commit', '-q', '-m', 'feature').status === 0, `${kind}: feature commit failed`);
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: branch failed`);
        check(git('cherry-pick', 'feature').status === 0, `${kind}: cherry-pick failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--ff-only', branch).status === 0, `${kind}: leader ff failed`);
      } else {
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('commit', '-q', '-am', 'leader').status === 0, `${kind}: leader commit failed`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        if (kind === 'revert') {
          metadataBase = leaderSha;
          expectedBase = leaderSha;
          expectedChanges = 'changes: 1 file(s), +1/-1 lines';
          check(git('checkout', '-q', '-b', branch, leaderSha).status === 0, `${kind}: branch failed`);
          check(git('revert', '--no-edit', 'HEAD').status === 0, `${kind}: revert failed`);
          check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
          check(git('merge', '-q', '--ff-only', branch).status === 0, `${kind}: leader ff failed`);
        } else if (kind === 'reset') {
          check(git('branch', branch, baseSha).status === 0, `${kind}: branch failed`);
          check(git('checkout', '-q', branch).status === 0, `${kind}: checkout failed`);
          check(git('reset', '-q', '--hard', main).status === 0, `${kind}: reset failed`);
          check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
          expectedBase = leaderSha;
          expectedChanges = 'changes: 0 file(s), +0/-0 lines';
          expectSuccess = false;
        } else if (kind === 'pull') {
          check(git('branch', branch, baseSha).status === 0, `${kind}: branch failed`);
          check(git('checkout', '-q', branch).status === 0, `${kind}: checkout failed`);
          check(git('pull', '-q', '--ff-only', '.', main).status === 0, `${kind}: pull failed`);
          check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
          expectedBase = leaderSha;
          expectedChanges = 'changes: 0 file(s), +0/-0 lines';
          expectSuccess = false;
        } else {
          check(git('branch', branch, baseSha).status === 0, `${kind}: branch failed`);
          check(git('checkout', '-q', branch).status === 0, `${kind}: checkout failed`);
          check(git('merge', '-q', '--no-ff', '-m', 'sync', main).status === 0, `${kind}: leader-sync merge failed`);
          expectedBase = git('rev-parse', 'HEAD').stdout.trim();
          check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
          check(git('merge', '-q', '--ff-only', branch).status === 0, `${kind}: leader ff merge failed`);
          expectedChanges = 'changes: 0 file(s), +0/-0 lines';
          expectSuccess = false;
        }
      }
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: metadataBase }]));
      const rr = runSuccessResult(f, id, team);
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      check(w.header.includes(expectedChanges), `${kind}: changes ${js(w.header)}`);
      if (expectSuccess) {
        check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
      } else {
        check(w.status === 'unknown' && w.handoff === true && w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'unknown', `${kind}: verdict ${js(f.task(id).verdict)}`);
      }
    };
    await runCase('e0000088', 'cherry-pick');
    await runCase('e0000089', 'revert');
    await runCase('e0000090', 'reset');
    await runCase('e0000091', 'pull');
    await runCase('e0000092', 'leader-sync');
  });
  it('(L8ap) result with amended commit, discarded commit before rebase and leader-sync merge by SHA: baselines, counts and verdicts', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      let expectedBase = baseSha;
      let expectedChanges = 'changes: 1 file(s), +1/-1 lines';
      let expectSuccess = true;
      if (kind === 'amend') {
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: branch failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'worker impl\n');
        check(git('commit', '-q', '-am', 'impl').status === 0, `${kind}: impl commit failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'worker impl 2\n');
        check(git('commit', '-q', '--amend', '-am', 'impl 2').status === 0, `${kind}: amend failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: leader merge failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      } else {
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('commit', '-q', '-am', 'leader').status === 0, `${kind}: leader commit failed`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        if (kind === 'reset-before-rebase') {
          check(git('branch', branch, baseSha).status === 0, `${kind}: branch failed`);
          check(git('checkout', '-q', branch).status === 0, `${kind}: checkout failed`);
          writeFileSync(join(f.cwd, 'temp.txt'), 'temp\n');
          check(git('add', 'temp.txt').status === 0, `${kind}: add temp failed`);
          check(git('commit', '-q', '-m', 'attempt').status === 0, `${kind}: temp commit failed`);
          check(git('reset', '-q', '--hard', baseSha).status === 0, `${kind}: reset failed`);
          const rb = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', main], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
          check(rb.status === 0, `${kind}: rebase failed`);
          writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
          check(git('commit', '-q', '-am', 'fix').status === 0, `${kind}: fix commit failed`);
          check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
          expectedBase = leaderSha;
        } else {
          check(git('branch', branch, baseSha).status === 0, `${kind}: branch failed`);
          check(git('checkout', '-q', branch).status === 0, `${kind}: checkout failed`);
          check(git('merge', '-q', '--no-ff', '-m', 'sync', leaderSha).status === 0, `${kind}: leader-sync merge failed`);
          expectedBase = git('rev-parse', 'HEAD').stdout.trim();
          check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
          check(git('merge', '-q', '--ff-only', branch).status === 0, `${kind}: leader ff failed`);
          expectedChanges = 'changes: 0 file(s), +0/-0 lines';
          expectSuccess = false;
        }
      }
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      const rr = runSuccessResult(f, id, team);
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      check(w.header.includes(expectedChanges), `${kind}: changes ${js(w.header)}`);
      if (expectSuccess) {
        check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
      } else {
        check(w.status === 'unknown' && w.handoff === true && w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'unknown', `${kind}: verdict ${js(f.task(id).verdict)}`);
      }
    };
    await runCase('e0000093', 'amend');
    await runCase('e0000094', 'reset-before-rebase');
    await runCase('e0000095', 'leader-sync-sha');
  });
  it('(L8aq) result with deferred-commit merges, consecutive rebases and leader-import probe failures: baselines, counts and persisted verdicts', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      let expectedBase = baseSha;
      let expectedChanges = 'changes: 1 file(s), +1/-0 lines';
      let expectSuccess = true;
      let wrapBody = null;
      if (kind === 'deferred-merge') {
        check(git('checkout', '-q', '-b', 'feature').status === 0, `${kind}: feature failed`);
        writeFileSync(join(f.cwd, 'f.txt'), 'feature\n');
        check(git('add', 'f.txt').status === 0, `${kind}: add feature failed`);
        check(git('commit', '-q', '-m', 'feature').status === 0, `${kind}: feature commit failed`);
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: branch failed`);
        check(git('merge', '-q', '--no-ff', '--no-commit', 'feature').status === 0, `${kind}: deferred merge failed`);
        check(git('commit', '-q', '-m', 'merge feature').status === 0, `${kind}: commit merge failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: leader merge failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      } else if (kind === 'double-rebase') {
        writeFileSync(join(f.cwd, 'l.txt'), 'lead\n');
        check(git('add', 'l.txt').status === 0, `${kind}: add lead failed`);
        check(git('commit', '-q', '-m', 'leader').status === 0, `${kind}: leader commit failed`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: branch failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add worker failed`);
        check(git('commit', '-q', '-m', 'impl').status === 0, `${kind}: impl commit failed`);
        const implSha = git('rev-parse', 'HEAD').stdout.trim();
        let previous = implSha;
        for (const date of ['2030-01-01T00:00:00Z', '2031-01-01T00:00:00Z']) {
          const rb = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', leaderSha], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: date } });
          check(rb.status === 0, `${kind}: rebase ${date} failed`);
          const now = git('rev-parse', 'HEAD').stdout.trim();
          check(now !== previous, `${kind}: rebase ${date} did not rewrite the SHA`);
          previous = now;
        }
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: leader merge failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
        expectedBase = leaderSha;
      } else {
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('commit', '-q', '-am', 'leader').status === 0, `${kind}: leader commit failed`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        check(git('branch', branch, baseSha).status === 0, `${kind}: branch failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: checkout failed`);
        check(git('merge', '-q', '--no-ff', '--no-commit', leaderSha).status === 0, `${kind}: deferred import failed`);
        check(git('commit', '-q', '-m', 'sync').status === 0, `${kind}: commit import failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--ff-only', branch).status === 0, `${kind}: leader ff failed`);
        if (kind === 'deferred-import') {
          expectedBase = git('rev-parse', 'HEAD').stdout.trim();
          expectedChanges = 'changes: 0 file(s), +0/-0 lines';
          expectSuccess = false;
        } else {
          expectedChanges = 'changes: 1 file(s), +1/-1 lines';
          wrapBody = kind === 'leader-reflog-fail'
            ? `if (args[0] === 'reflog' && args.includes('refs/heads/${main}')) process.exit(1);`
            : "if (args[0] === 'rev-list' && args.includes('--parents')) process.exit(1);";
        }
      }
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      let extraEnv = {};
      if (wrapBody) {
        const wrapper = join(f.dir, 'git-wrap.cjs');
        writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\n${wrapBody}\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
        extraEnv = { OMC_PROVIDER_TASK_GIT_BIN: wrapper };
      }
      const rr = runSuccessResult(f, id, team, extraEnv);
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      check(w.header.includes(expectedChanges), `${kind}: changes ${js(w.header)}`);
      if (expectSuccess) {
        check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
      } else {
        check(w.status === 'unknown' && w.handoff === true && w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'unknown', `${kind}: verdict ${js(f.task(id).verdict)}`);
      }
    };
    await runCase('e0000096', 'deferred-merge');
    await runCase('e0000097', 'deferred-import');
    await runCase('e0000098', 'double-rebase');
    await runCase('e0000099', 'leader-reflog-fail');
    await runCase('e0000100', 'merge-parents-fail');
  });
  it('(L8ar) result with reset-survivor rebases, leader imports across leader commits, edited deferred imports, the rebase target past the boundary and rebase-target probe failures: baselines, counts and persisted verdicts', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      let expectedBase = baseSha;
      let expectedChanges = 'changes: 1 file(s), +1/-0 lines';
      let expectSuccess = true;
      let wrapBody = null;
      if (kind === 'reset-survivor') {
        writeFileSync(join(f.cwd, 'l.txt'), 'lead\n');
        check(git('add', 'l.txt').status === 0, `${kind}: add lead failed`);
        check(git('commit', '-q', '-m', 'leader').status === 0, `${kind}: leader commit failed`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: branch failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add impl1 failed`);
        check(git('commit', '-q', '-m', 'impl1').status === 0, `${kind}: commit impl1 failed`);
        const impl1 = git('rev-parse', 'HEAD').stdout.trim();
        writeFileSync(join(f.cwd, 'x.txt'), 'dropped\n');
        check(git('add', 'x.txt').status === 0, `${kind}: add impl2 failed`);
        check(git('commit', '-q', '-m', 'impl2').status === 0, `${kind}: commit impl2 failed`);
        check(git('reset', '-q', '--hard', impl1).status === 0, `${kind}: reset failed`);
        const rb = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', leaderSha], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
        check(rb.status === 0, `${kind}: rebase failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: leader merge failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
        expectedBase = leaderSha;
      } else if (kind === 'import-intervening') {
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('commit', '-q', '-am', 'leader1').status === 0, `${kind}: leader1 failed`);
        const leader1 = git('rev-parse', 'HEAD').stdout.trim();
        check(git('branch', branch, baseSha).status === 0, `${kind}: branch failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: checkout failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'import', leader1).status === 0, `${kind}: worker import failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        writeFileSync(join(f.cwd, 'b.txt'), 'later\n');
        check(git('add', 'b.txt').status === 0, `${kind}: add later failed`);
        check(git('commit', '-q', '-m', 'leader2').status === 0, `${kind}: leader2 failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge import', branch).status === 0, `${kind}: leader merge failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        expectedChanges = 'changes: 0 file(s), +0/-0 lines';
        expectSuccess = false;
      } else if (kind === 'import-edits') {
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('commit', '-q', '-am', 'leader').status === 0, `${kind}: leader commit failed`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        check(git('branch', branch, baseSha).status === 0, `${kind}: branch failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: checkout failed`);
        check(git('merge', '-q', '--no-ff', '--no-commit', leaderSha).status === 0, `${kind}: deferred import failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add worker failed`);
        check(git('commit', '-q', '-m', 'sync with edits').status === 0, `${kind}: commit merge failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--ff-only', branch).status === 0, `${kind}: leader ff failed`);
        expectedChanges = 'changes: 2 file(s), +2/-1 lines';
      } else {
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('commit', '-q', '-am', 'leader').status === 0, `${kind}: leader commit failed`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        check(git('branch', branch, baseSha).status === 0, `${kind}: branch failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: checkout failed`);
        if (kind === 'rebase-target-arm') {
          const rb = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', leaderSha], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
          check(rb.status === 0, `${kind}: rebase failed`);
          writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
          check(git('commit', '-q', '-am', 'fix').status === 0, `${kind}: fix commit failed`);
          check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
          check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: leader merge failed`);
          check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
          check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff failed`);
          writeFileSync(join(f.cwd, 'temp.txt'), 'temp\n');
          check(git('add', 'temp.txt').status === 0, `${kind}: add temp failed`);
          check(git('commit', '-q', '-m', 'add temp').status === 0, `${kind}: commit temp failed`);
          check(git('rm', '-q', 'temp.txt').status === 0, `${kind}: rm temp failed`);
          check(git('commit', '-q', '-m', 'rm temp').status === 0, `${kind}: commit rm temp failed`);
          check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
          expectedBase = leaderSha;
          expectedChanges = 'changes: 1 file(s), +1/-1 lines';
        } else {
          writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
          check(git('add', 'w.txt').status === 0, `${kind}: add worker failed`);
          check(git('commit', '-q', '-m', 'impl').status === 0, `${kind}: impl commit failed`);
          const rb = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', leaderSha], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
          check(rb.status === 0, `${kind}: rebase failed`);
          check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
          check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: leader merge failed`);
          const merged = git('rev-parse', 'HEAD').stdout.trim();
          check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
          check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff failed`);
          check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
          expectedBase = leaderSha;
          expectedChanges = 'changes: 1 file(s), +1/-0 lines';
          wrapBody = kind === 'rebase-target-base-fail'
            ? `if (args[0] === 'merge-base' && args.includes('--is-ancestor') && args[2] === '${baseSha}' && args[3] === '${leaderSha}') process.exit(1);`
            : `if (args[0] === 'merge-base' && args.includes('--is-ancestor') && args[2] === '${leaderSha}' && args[3] === '${merged}') process.exit(1);`;
        }
      }
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      let extraEnv = {};
      if (wrapBody) {
        const wrapper = join(f.dir, 'git-wrap.cjs');
        writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\n${wrapBody}\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
        extraEnv = { OMC_PROVIDER_TASK_GIT_BIN: wrapper };
      }
      const rr = runSuccessResult(f, id, team, extraEnv);
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      check(w.header.includes(expectedChanges), `${kind}: changes ${js(w.header)}`);
      if (expectSuccess) {
        check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
      } else {
        check(w.status === 'unknown' && w.handoff === true && w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'unknown', `${kind}: verdict ${js(f.task(id).verdict)}`);
      }
    };
    await runCase('e0000101', 'reset-survivor');
    await runCase('e0000102', 'import-intervening');
    await runCase('e0000103', 'import-edits');
    await runCase('e0000104', 'rebase-target-arm');
    await runCase('e0000105', 'rebase-target-base-fail');
    await runCase('e0000106', 'rebase-target-fail');
  });
  it('(L8as) result with a Fast-forward commit message, a worker-owned rebase target, a pre-rebase leader-sync merge and leader-import comparison failures: baselines, counts and persisted verdicts', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      let expectedBase = baseSha;
      let expectedChanges = 'changes: 1 file(s), +1/-0 lines';
      let expectSuccess = true;
      let wrapBody = null;
      if (kind === 'ff-message') {
        check(git('checkout', '-q', '-b', 'feature').status === 0, `${kind}: feature failed`);
        writeFileSync(join(f.cwd, 'f.txt'), 'feature\n');
        check(git('add', 'f.txt').status === 0, `${kind}: add feature failed`);
        check(git('commit', '-q', '-m', 'feature').status === 0, `${kind}: feature commit failed`);
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: branch failed`);
        check(git('merge', '-q', '--no-ff', '--no-commit', 'feature').status === 0, `${kind}: deferred merge failed`);
        check(git('commit', '-q', '-m', 'Fix Fast-forward handling').status === 0, `${kind}: commit merge failed`);
      } else if (kind === 'suffix-rebase') {
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: branch failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add impl failed`);
        check(git('commit', '-q', '-m', 'impl').status === 0, `${kind}: impl commit failed`);
        const impl = git('rev-parse', 'HEAD').stdout.trim();
        writeFileSync(join(f.cwd, 'temp.txt'), 'temp\n');
        check(git('add', 'temp.txt').status === 0, `${kind}: add temp failed`);
        check(git('commit', '-q', '-m', 'add temp').status === 0, `${kind}: commit temp failed`);
        check(git('rm', '-q', 'temp.txt').status === 0, `${kind}: rm temp failed`);
        check(git('commit', '-q', '-m', 'rm temp').status === 0, `${kind}: commit rm temp failed`);
        const rb = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', '--onto', impl, impl], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
        check(rb.status === 0, `${kind}: suffix rebase failed`);
      } else {
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: branch failed`);
        if (kind === 'sync-rebase') {
          writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
          check(git('add', 'w.txt').status === 0, `${kind}: add impl failed`);
          check(git('commit', '-q', '-m', 'impl').status === 0, `${kind}: impl commit failed`);
          check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
          writeFileSync(join(f.cwd, 'l.txt'), 'lead\n');
          check(git('add', 'l.txt').status === 0, `${kind}: add lead failed`);
          check(git('commit', '-q', '-m', 'leader').status === 0, `${kind}: leader commit failed`);
          expectedBase = git('rev-parse', 'HEAD').stdout.trim();
          check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
          check(git('merge', '-q', '--no-ff', '-m', 'sync', main).status === 0, `${kind}: leader-sync merge failed`);
          const rb = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', main], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
          check(rb.status === 0, `${kind}: rebase failed`);
        } else {
          check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
          writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
          check(git('commit', '-q', '-am', 'leader').status === 0, `${kind}: leader commit failed`);
          const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
          check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
          check(git('merge', '-q', '--no-ff', '--no-commit', leaderSha).status === 0, `${kind}: deferred import failed`);
          check(git('commit', '-q', '-m', 'sync').status === 0, `${kind}: commit import failed`);
          expectedBase = leaderSha;
          expectedChanges = 'changes: 0 file(s), +0/-0 lines';
          expectSuccess = false;
          wrapBody = kind === 'import-ancestor-fail'
            ? `if (args[0] === 'merge-base' && args.includes('--is-ancestor') && args[2] === '${leaderSha}' && args[3] === '${leaderSha}') process.exit(1);`
            : "if (args[0] === 'diff' && args.includes('--quiet')) process.exit(1);";
        }
      }
      check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
      check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: leader merge failed`);
      check(git('checkout', '-q', branch).status === 0, `${kind}: back branch 2 failed`);
      check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff failed`);
      check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      let extraEnv = {};
      if (wrapBody) {
        const wrapper = join(f.dir, 'git-wrap.cjs');
        writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\n${wrapBody}\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
        extraEnv = { OMC_PROVIDER_TASK_GIT_BIN: wrapper };
      }
      const rr = runSuccessResult(f, id, team, extraEnv);
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(typeof w.header === 'string' && w.header.includes(`base ${(expectedBase || baseSha).slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      check(w.header.includes(expectedChanges), `${kind}: changes ${js(w.header)}`);
      if (expectSuccess) {
        check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
      } else {
        check(w.status === 'unknown' && w.handoff === true && w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'unknown', `${kind}: verdict ${js(f.task(id).verdict)}`);
      }
    };
    await runCase('e0000107', 'ff-message');
    await runCase('e0000108', 'suffix-rebase');
    await runCase('e0000109', 'sync-rebase');
    await runCase('e0000110', 'import-ancestor-fail');
    await runCase('e0000111', 'import-diff-fail');
  });
  it('(L8at) result with a pull --rebase rewrite and a rewritten worker index as rebase target: baselines, counts and persisted verdicts', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: branch failed`);
      writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
      check(git('add', 'w.txt').status === 0, `${kind}: add impl failed`);
      check(git('commit', '-q', '-m', 'impl').status === 0, `${kind}: impl commit failed`);
      check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
      writeFileSync(join(f.cwd, 'l.txt'), 'lead\n');
      check(git('add', 'l.txt').status === 0, `${kind}: add lead failed`);
      check(git('commit', '-q', '-m', 'leader').status === 0, `${kind}: leader commit failed`);
      const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
      check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
      let expectedBase = baseSha;
      let expectedChanges = 'changes: 1 file(s), +1/-0 lines';
      if (kind === 'pull-rebase') {
        const pull = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'pull', '--rebase', '.', main], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
        check(pull.status === 0, `${kind}: pull --rebase failed`);
        expectedBase = leaderSha;
      } else {
        const rebase = (args, date) => {
          const r = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', ...args], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: date } });
          check(r.status === 0, `${kind}: rebase ${args.join(' ')} failed`);
          return git('rev-parse', 'HEAD').stdout.trim();
        };
        const rewritten = rebase([leaderSha], '2030-01-01T00:00:00Z');
        writeFileSync(join(f.cwd, 'temp.txt'), 'temp\n');
        check(git('add', 'temp.txt').status === 0, `${kind}: add temp failed`);
        check(git('commit', '-q', '-m', 'add temp').status === 0, `${kind}: commit temp failed`);
        check(git('rm', '-q', 'temp.txt').status === 0, `${kind}: rm temp failed`);
        check(git('commit', '-q', '-m', 'rm temp').status === 0, `${kind}: commit rm temp failed`);
        rebase(['--onto', rewritten, rewritten], '2031-01-01T00:00:00Z');
        expectedBase = leaderSha;
        expectedChanges = 'changes: 1 file(s), +1/-0 lines';
      }
      check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: leader merge failed`);
      check(git('checkout', '-q', branch).status === 0, `${kind}: back branch 2 failed`);
      check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff failed`);
      check(git('checkout', '-q', main).status === 0, `${kind}: back main 3 failed`);
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      const rr = runSuccessResult(f, id, team);
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      check(w.header.includes(expectedChanges), `${kind}: changes ${js(w.header)}`);
      check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
      check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
    };
    await runCase('e0000112', 'pull-rebase');
    await runCase('e0000113', 'rewritten-target');
  });
  it('(L8au) result with an integrated rollback and a failed baseline probe: baselines, counts and persisted verdicts', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
      check(git('commit', '-q', '-am', 'leader').status === 0, `${kind}: leader commit failed`);
      const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
      check(git('branch', branch, baseSha).status === 0, `${kind}: branch failed`);
      check(git('checkout', '-q', branch).status === 0, `${kind}: checkout failed`);
      check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: advance failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('commit', '-q', '-am', 'rollback').status === 0, `${kind}: rollback commit failed`);
      check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
      check(git('merge', '-q', '--no-ff', '-m', 'merge rollback', branch).status === 0, `${kind}: leader merge failed`);
      check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
      check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff failed`);
      check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      let extraEnv = {};
      let markerPath = null;
      if (kind === 'baseline-probe-fail') {
        markerPath = join(f.dir, 'baseline-probe-hit');
        const wrapper = join(f.dir, 'git-wrap.cjs');
        writeFileSync(wrapper, `#!${process.execPath}\nconst fs = require('node:fs');\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\nif (args[0] === 'rev-list' && args.length === 3 && args[1] === '--first-parent' && args[2] === 'HEAD') { fs.writeFileSync(${JSON.stringify(markerPath)}, '1'); process.exit(1); }\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
        extraEnv = { OMC_PROVIDER_TASK_GIT_BIN: wrapper };
      }
      const expectSuccess = kind === 'integrated-rollback';
      const expectedBase = expectSuccess ? leaderSha : baseSha;
      const expectedChanges = expectSuccess ? 'changes: 1 file(s), +1/-1 lines' : 'changes: 0 file(s), +0/-0 lines';
      const rr = runSuccessResult(f, id, team, extraEnv);
      if (markerPath) check(existsSync(markerPath), `${kind}: injected baseline probe was reached`);
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      check(w.header.includes(expectedChanges), `${kind}: changes ${js(w.header)}`);
      if (expectSuccess) {
        check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
      } else {
        check(w.status === 'unknown' && w.handoff === true && w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'unknown', `${kind}: verdict ${js(f.task(id).verdict)}`);
      }
    };
    await runCase('e0000114', 'integrated-rollback');
    await runCase('e0000115', 'baseline-probe-fail');
  });
  it('(L8av) result with a stale rebase target, an interior rewritten commit and a later leader commit: baselines, counts and persisted verdicts', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      const rebase = (args, date) => {
        const r = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', ...args], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: date } });
        check(r.status === 0, `${kind}: rebase failed`);
        return git('rev-parse', 'HEAD').stdout.trim();
      };
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      let expectedBase = baseSha;
      let expectedChanges = 'changes: 1 file(s), +1/-0 lines';
      if (kind === 'stale-rebase-target') {
        writeFileSync(join(f.cwd, 'l1.txt'), 'lead1\n');
        check(git('add', 'l1.txt').status === 0, `${kind}: add l1 failed`);
        check(git('commit', '-q', '-m', 'leader1').status === 0, `${kind}: leader1 failed`);
        const l1 = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: branch failed`);
        rebase([l1], '2030-01-01T00:00:00Z');
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('commit', '-q', '-am', 'leader2').status === 0, `${kind}: leader2 failed`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
        check(git('commit', '-q', '-am', 'rollback').status === 0, `${kind}: rollback failed`);
        expectedChanges = 'changes: 1 file(s), +1/-1 lines';
      } else if (kind === 'interior-rewrite') {
        writeFileSync(join(f.cwd, 'l.txt'), 'lead\n');
        check(git('add', 'l.txt').status === 0, `${kind}: add lead failed`);
        check(git('commit', '-q', '-m', 'leader').status === 0, `${kind}: leader failed`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: branch failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add impl failed`);
        check(git('commit', '-q', '-m', 'impl').status === 0, `${kind}: impl failed`);
        writeFileSync(join(f.cwd, 'temp.txt'), 'temp\n');
        check(git('add', 'temp.txt').status === 0, `${kind}: add temp failed`);
        check(git('commit', '-q', '-m', 'add temp').status === 0, `${kind}: commit temp failed`);
        check(git('rm', '-q', 'temp.txt').status === 0, `${kind}: rm temp failed`);
        check(git('commit', '-q', '-m', 'rm temp').status === 0, `${kind}: commit rm temp failed`);
        rebase([leaderSha], '2030-01-01T00:00:00Z');
        const rewritten = git('log', '--format=%H', '--grep', '^impl$', '-n', '1').stdout.trim();
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--ff-only', rewritten).status === 0, `${kind}: leader interior integration failed`);
        expectedBase = leaderSha;
      } else {
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('commit', '-q', '-am', 'leader').status === 0, `${kind}: leader failed`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
        check(git('commit', '-q', '-am', 'rollback').status === 0, `${kind}: rollback failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge rollback', branch).status === 0, `${kind}: leader merge failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff 2 failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
        writeFileSync(join(f.cwd, 'later.txt'), 'later\n');
        check(git('add', 'later.txt').status === 0, `${kind}: add later failed`);
        check(git('commit', '-q', '-m', 'later leader commit').status === 0, `${kind}: later leader commit failed`);
        expectedBase = leaderSha;
        expectedChanges = 'changes: 1 file(s), +1/-1 lines';
      }
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      const rr = runSuccessResult(f, id, team);
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      check(w.header.includes(expectedChanges), `${kind}: changes ${js(w.header)}`);
      check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
      check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
    };
    await runCase('e0000116', 'stale-rebase-target');
    await runCase('e0000117', 'interior-rewrite');
    await runCase('e0000118', 'later-leader-commit');
  });
  it('(L8aw) result with a feature fast-forward or pull, a leader merge baseline, a skipped rebase, an interior rewritten target and failed rewrite-range probes: baselines, counts and persisted verdicts', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      const rebase = (args, date) => {
        const r = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', ...args], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: date } });
        check(r.status === 0, `${kind}: rebase failed`);
        return git('rev-parse', 'HEAD').stdout.trim();
      };
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      let expectedBase = baseSha;
      let expectedChanges = 'changes: 1 file(s), +1/-0 lines';
      let expectSuccess = true;
      let wrapBody = null;
      if (kind === 'feature-fast-forward') {
        check(git('checkout', '-q', '-b', 'feature', baseSha).status === 0, `${kind}: feature branch failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add feature failed`);
        check(git('commit', '-q', '-m', 'feature impl').status === 0, `${kind}: feature commit failed`);
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        check(git('merge', '-q', '--ff-only', 'feature').status === 0, `${kind}: feature fast-forward failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'integration merge', branch).status === 0, `${kind}: leader integration failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff to integration failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      } else if (kind === 'leader-merge-baseline') {
        check(git('checkout', '-q', '-b', 'side', baseSha).status === 0, `${kind}: side branch failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('add', 'a.txt').status === 0, `${kind}: add side failed`);
        check(git('commit', '-q', '-m', 'side change').status === 0, `${kind}: side commit failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'leader merge side', 'side').status === 0, `${kind}: leader merge side failed`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff to leader merge failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
        check(git('commit', '-q', '-am', 'rollback').status === 0, `${kind}: rollback failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge rollback', branch).status === 0, `${kind}: leader integration failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff to integration failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 3 failed`);
        expectedChanges = 'changes: 1 file(s), +1/-1 lines';
      } else if (kind === 'interior-rewrite-target') {
        writeFileSync(join(f.cwd, 'l.txt'), 'lead\n');
        check(git('add', 'l.txt').status === 0, `${kind}: add lead failed`);
        check(git('commit', '-q', '-m', 'leader').status === 0, `${kind}: leader commit failed`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add impl failed`);
        check(git('commit', '-q', '-m', 'impl').status === 0, `${kind}: impl commit failed`);
        writeFileSync(join(f.cwd, 'temp.txt'), 'temp\n');
        check(git('add', 'temp.txt').status === 0, `${kind}: add temp failed`);
        check(git('commit', '-q', '-m', 'add temp').status === 0, `${kind}: commit temp failed`);
        check(git('rm', '-q', 'temp.txt').status === 0, `${kind}: rm temp failed`);
        check(git('commit', '-q', '-m', 'rm temp').status === 0, `${kind}: commit rm temp failed`);
        rebase([expectedBase], '2030-01-01T00:00:00Z');
        const rewritten = git('log', '--format=%H', '--grep', '^impl$', '-n', '1').stdout.trim();
        rebase(['--onto', rewritten, rewritten], '2031-01-01T00:00:00Z');
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: leader integration failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff to integration failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      } else if (kind === 'pull-fast-forward') {
        check(git('checkout', '-q', '-b', 'feature', baseSha).status === 0, `${kind}: feature branch failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add feature failed`);
        check(git('commit', '-q', '-m', 'feature impl').status === 0, `${kind}: feature commit failed`);
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        check(git('pull', '-q', '--no-rebase', '--ff-only', '.', 'feature').status === 0, `${kind}: pull feature failed`);
        check(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim().startsWith('pull '), `${kind}: pull reflog subject failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'integration merge', branch).status === 0, `${kind}: leader integration failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff to integration failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      } else if (kind === 'rebase-skip') {
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('commit', '-q', '-am', 'leader').status === 0, `${kind}: leader commit failed`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'worker\n');
        check(git('commit', '-q', '-am', 'worker conflicting').status === 0, `${kind}: conflict commit failed`);
        check(git('rebase', '--force-rebase', expectedBase).status !== 0, `${kind}: rebase did not conflict`);
        check(git('rebase', '--skip').status === 0, `${kind}: rebase skip failed`);
        check(git('rev-parse', 'HEAD').stdout.trim() === expectedBase, `${kind}: skipped rewrite tip is not the inherited target`);
        writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
        check(git('commit', '-q', '-am', 'rollback').status === 0, `${kind}: rollback failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge rollback', branch).status === 0, `${kind}: leader integration failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff to integration failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
        expectedChanges = 'changes: 1 file(s), +1/-1 lines';
      } else if (kind === 'pull-merge-leader' || kind === 'pull-merge-probe-fail') {
        writeFileSync(join(f.cwd, 'l.txt'), 'lead\n');
        check(git('add', 'l.txt').status === 0, `${kind}: add lead failed`);
        check(git('commit', '-q', '-m', 'leader').status === 0, `${kind}: leader commit failed`);
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        check(git('pull', '-q', '--no-rebase', '--no-ff', '.', main).status === 0, `${kind}: pull leader failed`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        check(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim().includes('Merge made by'), `${kind}: pull merge reflog subject failed`);
        if (kind === 'pull-merge-probe-fail') {
          wrapBody = `if (args[0] === 'rev-list' && args.includes('--parents') && args.includes('-n') && args[args.length - 1] === '${expectedBase}') { require('node:fs').writeFileSync(${JSON.stringify(join(f.dir, 'probe-hit'))}, '1'); process.exit(1); }`;
        }
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--ff-only', branch).status === 0, `${kind}: leader fast-forward to the pull merge failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
        expectedChanges = 'changes: 0 file(s), +0/-0 lines';
        expectSuccess = false;
      } else if (kind === 'feature-ff-leader-ff') {
        writeFileSync(join(f.cwd, 'l.txt'), 'lead\n');
        check(git('add', 'l.txt').status === 0, `${kind}: add lead failed`);
        check(git('commit', '-q', '-m', 'leader').status === 0, `${kind}: leader commit failed`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', 'feature', main).status === 0, `${kind}: feature branch failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add feature failed`);
        check(git('commit', '-q', '-m', 'impl').status === 0, `${kind}: feature commit failed`);
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        check(git('merge', '-q', '--ff-only', 'feature').status === 0, `${kind}: feature fast-forward failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--ff-only', branch).status === 0, `${kind}: leader fast-forward to worker branch failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      } else if (kind === 'git-am') {
        check(git('checkout', '-q', '-b', 'src', baseSha).status === 0, `${kind}: source branch failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add patch failed`);
        check(git('commit', '-q', '-m', 'am impl').status === 0, `${kind}: patch commit failed`);
        const patchFile = join(f.dir, 'p.patch');
        writeFileSync(patchFile, git('format-patch', '-1', '--stdout').stdout);
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        check(git('am', '-q', patchFile).status === 0, `${kind}: git am failed`);
        check(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim().startsWith('am:'), `${kind}: am reflog subject failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: leader integration failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff to integration failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      } else if (kind === 'merge-sha-ff') {
        writeFileSync(join(f.cwd, 'l.txt'), 'lead\n');
        check(git('add', 'l.txt').status === 0, `${kind}: add lead failed`);
        check(git('commit', '-q', '-m', 'leader').status === 0, `${kind}: leader commit failed`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        check(git('merge', '--ff-only', expectedBase).status === 0, `${kind}: merge leader sha failed`);
        check(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim().startsWith(`merge ${expectedBase}: Fast-forward`), `${kind}: sha merge reflog subject failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        expectedChanges = 'changes: 0 file(s), +0/-0 lines';
        expectSuccess = false;
      } else if (kind === 'cherry-pick-continue') {
        writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
        check(git('commit', '-q', '-am', 'leader').status === 0, `${kind}: leader commit failed`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', 'src', baseSha).status === 0, `${kind}: source branch failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'other\n');
        check(git('commit', '-q', '-am', 'pickme').status === 0, `${kind}: pick commit failed`);
        const pick = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', branch, expectedBase).status === 0, `${kind}: worker branch failed`);
        check(git('cherry-pick', pick).status !== 0, `${kind}: cherry-pick did not conflict`);
        writeFileSync(join(f.cwd, 'a.txt'), 'resolved\n');
        check(git('add', 'a.txt').status === 0, `${kind}: resolve conflict failed`);
        const cont = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'cherry-pick', '--continue'], { encoding: 'utf8', env: { ...process.env, GIT_EDITOR: 'true' } });
        check(cont.status === 0, `${kind}: cherry-pick continue failed`);
        check(git('reflog', 'show', '--format=%gs', '-n', '1', `refs/heads/${branch}`).stdout.trim().startsWith('commit (cherry-pick):'), `${kind}: continue reflog subject failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: leader integration failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff to integration failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
        expectedChanges = 'changes: 1 file(s), +1/-1 lines';
      } else {
        writeFileSync(join(f.cwd, 'l.txt'), 'lead\n');
        check(git('add', 'l.txt').status === 0, `${kind}: add lead failed`);
        check(git('commit', '-q', '-m', 'leader').status === 0, `${kind}: leader commit failed`);
        const leaderSha = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add impl failed`);
        check(git('commit', '-q', '-m', 'impl').status === 0, `${kind}: impl commit failed`);
        writeFileSync(join(f.cwd, 'temp.txt'), 'temp\n');
        check(git('add', 'temp.txt').status === 0, `${kind}: add temp failed`);
        check(git('commit', '-q', '-m', 'add temp').status === 0, `${kind}: commit temp failed`);
        check(git('rm', '-q', 'temp.txt').status === 0, `${kind}: rm temp failed`);
        check(git('commit', '-q', '-m', 'rm temp').status === 0, `${kind}: commit rm temp failed`);
        rebase([leaderSha], '2030-01-01T00:00:00Z');
        const rewritten = git('log', '--format=%H', '--grep', '^impl$', '-n', '1').stdout.trim();
        const suffixTip = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--ff-only', rewritten).status === 0, `${kind}: leader integrates only the implementation failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
        wrapBody = kind === 'interior-probe-onto-fail'
          ? `if (args[0] === 'merge-base' && args[1] === '--is-ancestor' && args[2] === '${leaderSha}' && args[3] === '${rewritten}') process.exit(1);`
          : `if (args[0] === 'merge-base' && args[1] === '--is-ancestor' && args[2] === '${rewritten}' && args[3] === '${suffixTip}') process.exit(1);`;
        expectedBase = rewritten;
        expectedChanges = 'changes: 0 file(s), +0/-0 lines';
        expectSuccess = false;
      }
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      let extraEnv = {};
      let markerPath = null;
      if (wrapBody) {
        if (kind === 'pull-merge-probe-fail') markerPath = join(f.dir, 'probe-hit');
        const wrapper = join(f.dir, 'git-wrap.cjs');
        writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst args = process.argv.slice(2);\n${wrapBody}\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
        extraEnv = { OMC_PROVIDER_TASK_GIT_BIN: wrapper };
      }
      const rr = runSuccessResult(f, id, team, extraEnv);
      if (markerPath) check(existsSync(markerPath), `${kind}: injected probe was reached`);
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(typeof w.header === 'string' && w.header.includes(`base ${expectedBase.slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      check(w.header.includes(expectedChanges), `${kind}: changes ${js(w.header)}`);
      if (expectSuccess) {
        check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
      } else {
        check(w.status === 'unknown' && w.handoff === true && w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
        check(f.task(id).verdict && f.task(id).verdict.status === 'unknown', `${kind}: verdict ${js(f.task(id).verdict)}`);
      }
    };
    await runCase('e0000119', 'feature-fast-forward');
    await runCase('e0000120', 'leader-merge-baseline');
    await runCase('e0000121', 'interior-rewrite-target');
    await runCase('e0000122', 'interior-probe-onto-fail');
    await runCase('e0000123', 'interior-probe-range-fail');
    await runCase('e0000124', 'pull-fast-forward');
    await runCase('e0000125', 'rebase-skip');
    await runCase('e0000126', 'pull-merge-leader');
    await runCase('e0000127', 'pull-merge-probe-fail');
    await runCase('e0000128', 'feature-ff-leader-ff');
    await runCase('e0000129', 'cherry-pick-continue');
    await runCase('e0000130', 'git-am');
    await runCase('e0000131', 'merge-sha-ff');
  });
  it('(L8ax) result with a failed inherited-base ordering probe: newer baseline, counts and saved success verdict', async () => {
    const f = fixture();
    const id = 'e0000132';
    const team = `ptask-${id}-x`;
    const branch = `omc-team/${team}/executor`;
    const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    check(git('init', '-q').status === 0, 'git init failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
    check(git('add', 'a.txt').status === 0, 'git add base failed');
    check(git('commit', '-q', '-m', 'base').status === 0, 'git commit base failed');
    const baseSha = git('rev-parse', 'HEAD').stdout.trim();
    const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
    writeFileSync(join(f.cwd, 'l1.txt'), 'lead1\n');
    check(git('add', 'l1.txt').status === 0, 'git add l1 failed');
    check(git('commit', '-q', '-m', 'leader1').status === 0, 'leader1 failed');
    const l1 = git('rev-parse', 'HEAD').stdout.trim();
    check(git('checkout', '-q', '-b', branch, baseSha).status === 0, 'worker branch failed');
    const rb = spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'rebase', '--force-rebase', l1], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
    check(rb.status === 0, 'rebase onto leader1 failed');
    check(git('checkout', '-q', main).status === 0, 'back main failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'upstream\n');
    check(git('commit', '-q', '-am', 'leader2').status === 0, 'leader2 failed');
    const l2 = git('rev-parse', 'HEAD').stdout.trim();
    check(git('checkout', '-q', branch).status === 0, 'back branch failed');
    check(git('merge', '-q', '--ff-only', main).status === 0, 'worker ff failed');
    writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
    check(git('commit', '-q', '-am', 'rollback').status === 0, 'rollback failed');
    f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
    const metaDir = join(await teamDirOf(f), team);
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
    const marker = join(f.dir, 'probe-hit');
    const wrapper = join(f.dir, 'git-wrap.cjs');
    writeFileSync(wrapper, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nif (args[0] === 'merge-base' && args[1] === '--is-ancestor' && args[2] === ${js(l1)} && args[3] === ${js(l2)}) { fs.writeFileSync(${js(marker)}, '1'); process.exit(128); }\nconst r = spawnSync('git', args, { stdio: 'inherit' });\nprocess.exit(r.status === null ? 1 : r.status);\n`, { mode: 0o755 });
    const rr = runSuccessResult(f, id, team, { OMC_PROVIDER_TASK_GIT_BIN: wrapper });
    check(rr.status === 0, `result exit ${rr.status}`);
    check(existsSync(marker), 'the ordering probe was reached');
    const w = JSON.parse(rr.stdout);
    check(w.header.includes(`base ${l2.slice(0, 12)}`), `base ${js(w.header)}`);
    check(w.header.includes('changes: 1 file(s), +1/-1 lines'), `changes ${js(w.header)}`);
    check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), js(w));
    check(f.task(id).verdict && f.task(id).verdict.status === 'success', `verdict ${js(f.task(id).verdict)}`);
  });
  it('(L8ay) result keeps feature-range, inherited-sync-tip, SHA-import and feature/main pull provenance: baselines, counts and persisted success verdicts', async () => {
    const runCase = async (id, kind) => {
      const f = fixture();
      const team = `ptask-${id}-x`;
      const branch = `omc-team/${team}/executor`;
      const git = (...args) => spawnSync('git', ['-C', f.cwd, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      check(git('init', '-q').status === 0, `${kind}: git init failed`);
      writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
      check(git('add', 'a.txt').status === 0, `${kind}: git add base failed`);
      check(git('commit', '-q', '-m', 'base').status === 0, `${kind}: git commit base failed`);
      const baseSha = git('rev-parse', 'HEAD').stdout.trim();
      const main = git('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim();
      let expectedBase = baseSha;
      let expectedChanges = 'changes: 1 file(s), +1/-0 lines';
      if (kind === 'feature-interior') {
        check(git('checkout', '-q', '-b', 'feature', baseSha).status === 0, `${kind}: feature branch failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add impl failed`);
        check(git('commit', '-q', '-m', 'impl').status === 0, `${kind}: impl failed`);
        const impl = git('rev-parse', 'HEAD').stdout.trim();
        writeFileSync(join(f.cwd, 'temp.txt'), 'temp\n');
        check(git('add', 'temp.txt').status === 0, `${kind}: add temp failed`);
        check(git('commit', '-q', '-m', 'add temp').status === 0, `${kind}: commit temp failed`);
        check(git('rm', '-q', 'temp.txt').status === 0, `${kind}: rm temp failed`);
        check(git('commit', '-q', '-m', 'rm temp').status === 0, `${kind}: commit rm temp failed`);
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        check(git('merge', '-q', '--ff-only', 'feature').status === 0, `${kind}: feature fast-forward failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--ff-only', impl).status === 0, `${kind}: leader interior integration failed`);
      } else if (kind === 'inherited-sync-tip') {
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'impl\n');
        check(git('commit', '-q', '-am', 'impl').status === 0, `${kind}: impl failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'merge impl', branch).status === 0, `${kind}: leader integration failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'leader\n');
        check(git('commit', '-q', '-am', 'leader edit').status === 0, `${kind}: leader edit failed`);
        expectedBase = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff failed`);
        writeFileSync(join(f.cwd, 'a.txt'), 'old\n');
        check(git('commit', '-q', '-am', 'rollback').status === 0, `${kind}: rollback failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
        expectedChanges = 'changes: 1 file(s), +1/-1 lines';
      } else if (kind === 'sha-import') {
        check(git('checkout', '-q', '-b', 'feature', baseSha).status === 0, `${kind}: feature branch failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add impl failed`);
        check(git('commit', '-q', '-m', 'impl').status === 0, `${kind}: impl failed`);
        const featureSha = git('rev-parse', 'HEAD').stdout.trim();
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        check(git('merge', '--ff-only', featureSha).status === 0, `${kind}: SHA import failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--ff-only', branch).status === 0, `${kind}: leader ff failed`);
      } else {
        check(git('checkout', '-q', '-b', 'feature/main', baseSha).status === 0, `${kind}: feature/main branch failed`);
        writeFileSync(join(f.cwd, 'w.txt'), 'worker\n');
        check(git('add', 'w.txt').status === 0, `${kind}: add feature failed`);
        check(git('commit', '-q', '-m', 'feature impl').status === 0, `${kind}: feature failed`);
        check(git('checkout', '-q', '-b', branch, baseSha).status === 0, `${kind}: worker branch failed`);
        check(git('pull', '-q', '--no-rebase', '--ff-only', '.', 'feature/main').status === 0, `${kind}: pull feature/main failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main failed`);
        check(git('merge', '-q', '--no-ff', '-m', 'integration merge', branch).status === 0, `${kind}: leader integration failed`);
        check(git('checkout', '-q', branch).status === 0, `${kind}: back branch failed`);
        check(git('merge', '-q', '--ff-only', main).status === 0, `${kind}: worker ff integration failed`);
        check(git('checkout', '-q', main).status === 0, `${kind}: back main 2 failed`);
      }
      f.put(id, { id, team, start: '2026-11-14T10:00:00.000Z', cwd: f.cwd, start_exit_code: 0 });
      const metaDir = join(await teamDirOf(f), team);
      mkdirSync(metaDir, { recursive: true });
      writeFileSync(join(metaDir, 'worktrees.json'), js([{ workerName: 'executor', baseCommit: baseSha }]));
      const rr = runSuccessResult(f, id, team);
      check(rr.status === 0, `${kind}: result exit ${rr.status}`);
      const w = JSON.parse(rr.stdout);
      check(w.header.includes(`base ${expectedBase.slice(0, 12)}`), `${kind}: base ${js(w.header)}`);
      check(w.header.includes(expectedChanges), `${kind}: changes ${js(w.header)}`);
      check(w.status === 'success' && !w.errors.some((b) => b.startsWith('success_without_changes')), `${kind}: ${js(w)}`);
      check(f.task(id).verdict && f.task(id).verdict.status === 'success', `${kind}: verdict ${js(f.task(id).verdict)}`);
    };
    await runCase('e0000133', 'feature-interior');
    await runCase('e0000134', 'inherited-sync-tip');
    await runCase('e0000135', 'sha-import');
    await runCase('e0000136', 'feature-main-pull');
  });
  it('(L9) kill: killed (ISO) written to the task file BEFORE shutdown --force (the fake omc confirms from the file); the argv of shutdown exactly; exit code 0', async () => {
    const f = fixture();
    const stop = join(f.dir, 'stop-z9');
    const r = await f.start(['Test kill'], undefined, { FAKE_TEAM_STOP: stop, FAKE_TEAM_WAIT_MS: '20000' });
    check(r.status === 0 && await waitFor(() => f.rows('1:claude:executor').length >= 1), `start: ${js(r.stdout)}`);
    const rk = f.run(['kill', r.id], f.scenario({}));
    check(rk.status === 0, `kill exit code ${rk.status}, err ${rk.stderr.slice(0, 200)}`);
    const z = f.task(r.id);
    check(z.killed && !Number.isNaN(Date.parse(z.killed)), js(z));
    const sh = f.shutdowns();
    check(sh.length === 1 && f.rows().some((x) => x.shutdown === 'killed-set'), `order of killed: ${js(f.rows())}`);
    check(js(sh[0].argv) === js(['team', 'shutdown', z.team, '--force']), `argv of shutdown: ${js(sh[0].argv)}`);
    writeFileSync(stop, 'x\n'); // the end of the fake provider-team (the _start child records start_exit_code)
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code after the stop: ${js(f.task(r.id))}`);
  });

  it('(L10) list: statuses from the files (start_failed, killed, unknown) without calling omc; --refresh calls list-tasks for the refreshable rows (a terminal decision of the file is not refreshed, L28)', () => {
    const f = fixture();
    f.put('aaaa0001', { id: 'aaaa0001', team: 'ptask-aaaa0001-x', start: '2026-11-14T10:00:00.000Z', start_exit_code: 4 });
    f.put('aaaa0002', { id: 'aaaa0002', team: 'ptask-aaaa0002-x', start: '2026-11-14T10:01:00.000Z', killed: '2026-11-14T10:05:00.000Z' });
    f.put('aaaa0003', { id: 'aaaa0003', team: 'ptask-aaaa0003-x', start: '2026-11-14T10:02:00.000Z' });
    // --refresh recognizes the OMC task by the subject `ptask-<id> ...` (a scenario with three tasks whose subjects carry the ids of the state files).
    const scenario = f.scenario({ listTasks: { ok: true, data: { count: 3, tasks: [
      { id: 'task-a1', subject: 'ptask-aaaa0001 refresh status', status: 'in_progress', owner: 'worker-1' },
      { id: 'task-a2', subject: 'ptask-aaaa0002 refresh status', status: 'in_progress', owner: 'worker-1' },
      { id: 'task-a3', subject: 'ptask-aaaa0003 refresh status', status: 'in_progress', owner: 'worker-1' },
    ] } } });
    const r1 = f.run(['list'], scenario);
    const l1 = JSON.parse(r1.stdout);
    check(r1.status === 0 && js(l1) === js([
      { id: 'aaaa0001', team: 'ptask-aaaa0001-x', start: '2026-11-14T10:00:00.000Z', status: 'start_failed' },
      { id: 'aaaa0002', team: 'ptask-aaaa0002-x', start: '2026-11-14T10:01:00.000Z', status: 'killed' },
      { id: 'aaaa0003', team: 'ptask-aaaa0003-x', start: '2026-11-14T10:02:00.000Z', status: 'unknown' },
    ]), js(l1));
    // The opportunistic sweep fired by list runs as a detached child and may add a shutdown row for a removable dead
    // task (aaaa0002: killed, no live signal, no worker branch); no other omc call may appear.
    check(f.omcCalls().every((x) => x.argv[1] === 'shutdown'), `list without --refresh called omc: ${js(f.omcCalls())}`);
    const r2 = f.run(['list', '--refresh'], scenario);
    const l2 = JSON.parse(r2.stdout);
    // The terminal decision of the file is not refreshed (L28): killed stays killed, the other two rows are refreshed.
    check(l2[0].status === 'in_progress' && l2[1].status === 'killed' && l2[2].status === 'in_progress', js(l2));
    check(f.omcCalls().filter((x) => x.argv[2] === 'list-tasks').length === 2, `list-tasks: ${js(f.omcCalls())}`);
  });

  it('(L28) list --refresh keeps a terminal decision of the file: rejected and killed are not refreshed (no omc call for them, the OMC task of a preserved or failed shutdown cannot hide the decision behind in_progress); start_failed is still refreshed', () => {
    const f = fixture();
    f.put('dddd0001', { id: 'dddd0001', team: 'ptask-dddd0001-x', start: '2026-11-14T10:00:00.000Z', rejected: '2026-11-14T10:05:00.000Z' });
    f.put('dddd0002', { id: 'dddd0002', team: 'ptask-dddd0002-x', start: '2026-11-14T10:01:00.000Z', killed: '2026-11-14T10:05:00.000Z' });
    f.put('dddd0003', { id: 'dddd0003', team: 'ptask-dddd0003-x', start: '2026-11-14T10:02:00.000Z', start_exit_code: 4 });
    const scenario = f.scenario({ listTasks: { ok: true, data: { count: 3, tasks: [
      { id: 'task-d1', subject: 'ptask-dddd0001 refresh status', status: 'in_progress', owner: 'worker-1' },
      { id: 'task-d2', subject: 'ptask-dddd0002 refresh status', status: 'in_progress', owner: 'worker-1' },
      { id: 'task-d3', subject: 'ptask-dddd0003 refresh status', status: 'in_progress', owner: 'worker-1' },
    ] } } });
    const r = f.run(['list', '--refresh'], scenario);
    const l = JSON.parse(r.stdout);
    check(r.status === 0 && js(l) === js([
      { id: 'dddd0001', team: 'ptask-dddd0001-x', start: '2026-11-14T10:00:00.000Z', status: 'rejected' },
      { id: 'dddd0002', team: 'ptask-dddd0002-x', start: '2026-11-14T10:01:00.000Z', status: 'killed' },
      { id: 'dddd0003', team: 'ptask-dddd0003-x', start: '2026-11-14T10:02:00.000Z', status: 'in_progress' },
    ]), js(l));
    check(f.omcCalls().filter((x) => x.argv[2] === 'list-tasks').length === 1, `list-tasks calls: ${js(f.omcCalls())}`);
  });

  it('(L11) start --max-tool-calls 5: the field max_tool_calls = 5 in the task file', async () => {
    const f = fixture();
    const r = await f.start(['Test max-tool-calls', '--max-tool-calls', '5']);
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout)}, err ${r.stderr.slice(0, 200)}`);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(r.id))}`);
    check(f.task(r.id).max_tool_calls === 5, js(f.task(r.id)));
  });

  it('(L12) the task file lock: a live process makes kill wait (exit code 1, no shutdown); a dead one is taken over (killed and shutdown go); separate state', () => {
    const f = fixture();
    f.put('bbbb0001', { id: 'bbbb0001', team: 'ptask-bbbb0001-x', start: '2026-11-14T11:00:00.000Z' });
    f.put('bbbb0002', { id: 'bbbb0002', team: 'ptask-bbbb0002-x', start: '2026-11-14T11:00:00.000Z' });
    const dead = deadPid();
    check(!alive(dead), `a dead pid is alive: ${dead}`);
    writeFileSync(join(f.tasks, 'bbbb0001.json.lock'), js({ pid: process.pid, ts: Date.now() }));
    const r1 = f.run(['kill', 'bbbb0001'], f.scenario({}), { OMC_PROVIDER_TASK_LOCK_LIMIT_MS: '500' });
    check(r1.status === 1 && /lock .* held longer than the limit/.test(r1.stderr), js({ s: r1.status, e: r1.stderr.slice(0, 200) }));
    check(f.omcCalls().length === 0, `shutdown with a live lock: ${js(f.omcCalls())}`);
    check(existsSync(join(f.tasks, 'bbbb0001.json.lock')), 'a foreign lock destroyed');
    check(!('killed' in JSON.parse(readFileSync(join(f.tasks, 'bbbb0001.json'), 'utf8'))), 'killed written despite a live lock');

    writeFileSync(join(f.tasks, 'bbbb0002.json.lock'), js({ pid: dead, ts: Date.now() }));
    const r2 = f.run(['kill', 'bbbb0002'], f.scenario({}));
    check(r2.status === 0, `kill with a dead lock: ${js({ s: r2.status, e: (r2.stderr || '').slice(0, 200) })}`);
    check(JSON.parse(readFileSync(join(f.tasks, 'bbbb0002.json'), 'utf8')).killed, 'killed missing after taking over the lock');
    check(f.shutdowns().length === 1 && f.rows().some((x) => x.shutdown === 'killed-set'), `shutdowns: ${js(f.rows())}`);
    check(!existsSync(join(f.tasks, 'bbbb0002.json.lock')), 'the dead lock not removed after the operation');
  });

  it('(L13) correction of the team name by _start from the team state directory (the fake creates ptask-<id>-actual); the team field corrected', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    const r = await f.start(['Test the name correction'], undefined, { FAKE_TEAM_DIR: teamDir, OMC_PROVIDER_TASK_POLL_MS: '3000' });
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout)}, err ${r.stderr.slice(0, 200)}`);
    check(await waitFor(() => (f.task(r.id) || {}).team === `ptask-${r.id}-actual`), `team: ${js(f.task(r.id))}`);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(r.id))}`);
  }, 60000);

  it('(L14) the poll accepts a name with a number (the form of OMC on a name collision): the fake creates ptask-<id>-2; the team field = ptask-<id>-2', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    const r = await f.start(['Test the numbered name'], undefined, { FAKE_TEAM_DIR: teamDir, FAKE_TEAM_NAME: '2', OMC_PROVIDER_TASK_POLL_MS: '3000' });
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout)}, err ${r.stderr.slice(0, 200)}`);
    check(await waitFor(() => (f.task(r.id) || {}).team === `ptask-${r.id}-2`), `team: ${js(f.task(r.id))}`);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(r.id))}`);
  }, 60000);

  it('(L15) usage: without a subcommand all subcommands are listed, exit code 2; status/kill/result without an id: exit code 2; start without a text and without --brief: exit code 2', () => {
    const f = fixture();
    const scenario = f.scenario({});
    const a = spawnSync(process.execPath, [TASK], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: f.home } });
    check(a.status === 2 && /Usage/.test(a.stderr) && ['doctor', 'start', 'status', 'result', 'kill', 'list'].every((p) => a.stderr.includes(p)), js(a.stderr.slice(0, 400)));
    const b = f.run(['status'], scenario);
    check(b.status === 2 && /Usage/.test(b.stderr), js({ s: b.status, e: b.stderr.slice(0, 200) }));
    const c = f.run(['kill'], scenario);
    check(c.status === 2 && /Usage/.test(c.stderr), js({ s: c.status, e: c.stderr.slice(0, 200) }));
    const d = f.run(['result'], scenario);
    check(d.status === 2 && /Usage/.test(d.stderr), js({ s: d.status, e: d.stderr.slice(0, 200) }));
    const g = f.run(['start'], scenario);
    check(g.status === 2 && /Usage/.test(g.stderr), js({ s: g.status, e: g.stderr.slice(0, 200) }));
    const h = f.run(['status', '00000000'], scenario);
    check(h.status === 2 && /no task file/.test(h.stderr), js({ s: h.status, e: h.stderr.slice(0, 200) }));
  });

  it('(L16) the argv of provider-team contains --no-decompose between the role 1:claude:executor and the task text', async () => {
    const f = fixture();
    const r = await f.start(['Test no-decompose']);
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout)}, err ${r.stderr.slice(0, 200)}`);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(r.id))}`);
    const team = f.rows('1:claude:executor');
    check(team.length === 1 && team[0].argv[0] === '1:claude:executor' && team[0].argv[1] === '--no-decompose' && team[0].argv[2] === `ptask-${r.id} Test no-decompose`, `argv: ${js(team)}`);
  });

  it('(L17) choice of the OMC task by subject: list-tasks with a newer task of a foreign subject and an older ptask-<id> ... -> the older one chosen (read-task for it)', async () => {
    const f = fixture();
    const r = await f.start(['Test the choice by subject']);
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout)}`);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(r.id))}`);
    const id = r.id;
    // The foreign task has the GREATER id (newer); matching by subject must choose the older ptask-<id> ... (string ids: 'task-9999' > 'task-100').
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 2, tasks: [
        { id: 'task-9999', subject: 'a foreign task with another subject', status: 'completed', owner: 'worker-2' },
        { id: 'task-100', subject: `ptask-${id} Test the choice by subject`, status: 'completed', owner: 'worker-1' },
      ] } },
      readTask: { 'task-100': { id: 'task-100', subject: `ptask-${id} Test the choice by subject`, status: 'completed', owner: 'worker-1', result: 'Summary: chosen by subject.\nStatus: success' } },
    });
    const fakeModule = join(f.dir, 'fake-result-z17.cjs');
    writeFileSync(fakeModule, "module.exports = { STATUSES: ['success'], evaluateResult: ({ task }) => ({ status: 'success', cause: null, gaps: null, required: null, unverified: null, evidence: 'task: ' + String(task && task.id), points: null, handoff: false, errors: [] }) };\n");
    const rr = f.run(['result', id], scenario, { OMC_PROVIDER_TASK_RESULT_MODULE: fakeModule });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && w.evidence === 'task: task-100', js(w));
    check(w.result_raw === 'Summary: chosen by subject.\nStatus: success', js(w));
  });

  it('(L18) no matching OMC task: 59 s after start (OMC_PROVIDER_TASK_NOW) result is in_progress without a verdict write and status pending; 61 s: result writes start_failed/environment as the verdict and status shows start_failed', async () => {
    const f = fixture();
    const r = await f.start(['Test the grace period']);
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout)}`);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(r.id))}`);
    const id = r.id;
    const startMs = Date.parse(f.task(id).start);
    // The grace period of 60 s from the start field applies only to a file without start_pid and omc_started_at (a file from before they existed).
    // A task from a real start has these fields, so they are removed here (the scenario "an old file"); the grace period from omc_started_at has its own cases.
    const z18 = f.task(id);
    delete z18.omc_started_at;
    delete z18.start_pid;
    delete z18.start_pid_starttime;
    f.put(id, z18);
    const empty = f.scenario({ listTasks: { ok: true, data: { count: 0, tasks: [] } } });
    // The grace period (59 s): result in_progress, no verdict write; status pending.
    const r59 = f.run(['result', id], empty, { OMC_PROVIDER_TASK_NOW: String(startMs + 59_000) });
    check(r59.status === 0, `result 59 s exit code ${r59.status}, err ${r59.stderr.slice(0, 200)}`);
    const w59 = JSON.parse(r59.stdout);
    check(w59.status === 'in_progress' && w59.handoff === false, js(w59));
    check(!f.task(id).verdict, `verdict written in the grace period: ${js(f.task(id))}`);
    const s59 = f.run(['status', id], empty, { OMC_PROVIDER_TASK_NOW: String(startMs + 59_000) });
    check(s59.status === 0 && JSON.parse(s59.stdout).status === 'pending', js({ s: s59.status, o: s59.stdout, e: s59.stderr.slice(0, 200) }));
    // After the grace period (61 s): result writes the start_failed/environment verdict (with verdict_ts) and prints it; status shows start_failed.
    const r61 = f.run(['result', id], empty, { OMC_PROVIDER_TASK_NOW: String(startMs + 61_000), OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE });
    check(r61.status === 0, `result 61 s exit code ${r61.status}, err ${r61.stderr.slice(0, 200)}`);
    const w61 = JSON.parse(r61.stdout);
    check(w61.status === 'start_failed' && w61.cause === 'environment' && w61.handoff === true && js(w61.errors) === js([`OMC task ptask-${id} not found in team ${f.task(id).team}`]), js(w61));
    check(f.task(id).verdict && f.task(id).verdict.status === 'start_failed' && !Number.isNaN(Date.parse(f.task(id).verdict_ts)), js(f.task(id).verdict));
    const s61 = f.run(['status', id], empty, { OMC_PROVIDER_TASK_NOW: String(startMs + 61_000) });
    check(s61.status === 0 && JSON.parse(s61.stdout).status === 'start_failed', js({ s: s61.status, o: s61.stdout }));
  });

  it('(L19) heartbeat from read-worker-heartbeat for the evaluation (the real result module): in_progress + heartbeat of 61 s -> worker_dead (verdict written); heartbeat of 30 s -> in_progress, no verdict in the task file; an old last_turn_at with alive true is not proof of death', async () => {
    const f = fixture();
    const real = { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE };
    // (a) heartbeat of 61 s: proof of death, the evaluation worker_dead.
    const ra = await f.start(['Test a dead heartbeat']);
    check(ra.status === 0 && /^[0-9a-f]{8}$/.test(ra.id), `start: ${js(ra.stdout)}`);
    check(await waitFor(() => (f.task(ra.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(ra.id))}`);
    const id = ra.id;
    const startMs = Date.parse(f.task(id).start);
    const scenario61 = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-100', subject: `ptask-${id} Test a dead heartbeat`, status: 'in_progress', owner: 'worker-1' }] } },
      readTask: { 'task-100': { id: 'task-100', status: 'in_progress', owner: 'worker-1', result: null } },
      heartbeat: { pid: 4242, last_turn_at: new Date(startMs).toISOString(), turn_count: 1, alive: false }, // the real shape of data.heartbeat; proof of death: alive false
    });
    const rr = f.run(['result', id], scenario61, { ...real, OMC_PROVIDER_TASK_NOW: String(startMs + 61_000) });
    check(rr.status === 0, `result 61 s exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'worker_dead' && w.handoff === true && /alive false/.test(js(w.errors)), js(w));
    check(f.task(id).verdict && f.task(id).verdict.status === 'worker_dead', js(f.task(id).verdict));
    // (b) heartbeat of 30 s: no proof of death, the evaluation in_progress, no verdict write.
    const rb = await f.start(['Test a live heartbeat']);
    check(rb.status === 0 && /^[0-9a-f]{8}$/.test(rb.id), `start b: ${js(rb.stdout)}`);
    check(await waitFor(() => (f.task(rb.id) || {}).start_exit_code === 0), `start_exit_code b: ${js(f.task(rb.id))}`);
    const startMsB = Date.parse(f.task(rb.id).start);
    const scenario30 = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-100', subject: `ptask-${rb.id} Test a live heartbeat`, status: 'in_progress', owner: 'worker-1' }] } },
      readTask: { 'task-100': { id: 'task-100', status: 'in_progress', owner: 'worker-1', result: null } },
      heartbeat: { pid: 4242, last_turn_at: new Date(startMsB + 30_000).toISOString(), turn_count: 1, alive: true },
    });
    const rrB = f.run(['result', rb.id], scenario30, { ...real, OMC_PROVIDER_TASK_NOW: String(startMsB + 61_000) });
    check(rrB.status === 0, `result 30 s exit code ${rrB.status}, err ${rrB.stderr.slice(0, 300)}`);
    const wB = JSON.parse(rrB.stdout);
    check(wB.status === 'in_progress' && wB.handoff === false, js(wB));
    check(!f.task(rb.id).verdict, `verdict written while in_progress: ${js(f.task(rb.id))}`);
    // (c) an old last_turn_at (8 h) with alive true is NOT proof of death: the evaluation in_progress (not worker_dead), the age of last_turn_at only informational in heartbeat_age_s (>= 8 h).
    const rc = await f.start(['Test an old heartbeat']);
    check(rc.status === 0 && /^[0-9a-f]{8}$/.test(rc.id), `start c: ${js(rc.stdout)}`);
    check(await waitFor(() => (f.task(rc.id) || {}).start_exit_code === 0), `start_exit_code c: ${js(f.task(rc.id))}`);
    const startMsC = Date.parse(f.task(rc.id).start);
    const scenarioOld = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-100', subject: `ptask-${rc.id} Test an old heartbeat`, status: 'in_progress', owner: 'worker-1' }] } },
      readTask: { 'task-100': { id: 'task-100', status: 'in_progress', owner: 'worker-1', result: null } },
      heartbeat: { pid: 4243, last_turn_at: new Date(startMsC - 8 * 3600_000).toISOString(), turn_count: 3, alive: true },
    });
    const rrC = f.run(['result', rc.id], scenarioOld, { ...real, OMC_PROVIDER_TASK_NOW: String(startMsC + 61_000) });
    check(rrC.status === 0, `result 8 h exit code ${rrC.status}, err ${rrC.stderr.slice(0, 300)}`);
    const wC = JSON.parse(rrC.stdout);
    check(wC.status === 'in_progress' && wC.handoff === false && typeof wC.heartbeat_age_s === 'number' && wC.heartbeat_age_s >= 8 * 3600, js(wC));
    check(!f.task(rc.id).verdict, `verdict written with an old heartbeat: ${js(f.task(rc.id))}`);
  }, 60000);

  it('(L20) one verdict: a second result after a saved verdict does not call the result module (a counter in a file) and prints the same status; kill after the verdict -> the output killed, the verdict untouched', async () => {
    const f = fixture();
    const r = await f.start(['Test one verdict']);
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout)}`);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(r.id))}`);
    const id = r.id;
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-100', subject: `ptask-${id} Test one verdict`, status: 'completed', owner: 'worker-1' }] } },
      readTask: { 'task-100': { id: 'task-100', status: 'completed', owner: 'worker-1', result: 'Summary: one verdict.\nStatus: success' } },
    });
    // A fake result module with a call counter in a file (every result is a separate process).
    const counter = join(f.dir, 'counter');
    writeFileSync(counter, '0');
    const fakeModule = join(f.dir, 'fake-counter.cjs');
    writeFileSync(fakeModule, `const fs = require('node:fs');
module.exports = { STATUSES: ['success'], evaluateResult: () => { const n = Number(fs.readFileSync(process.env.COUNTER_FILE, 'utf8').trim() || '0'); fs.writeFileSync(process.env.COUNTER_FILE, String(n + 1)); return { status: 'success', cause: null, gaps: null, required: null, unverified: null, evidence: 'fake-counter', points: null, handoff: false, errors: [] }; } };\n`);
    const extra = { OMC_PROVIDER_TASK_RESULT_MODULE: fakeModule, COUNTER_FILE: counter };
    const rr1 = f.run(['result', id], scenario, extra);
    check(rr1.status === 0 && JSON.parse(rr1.stdout).status === 'success' && JSON.parse(rr1.stdout).evidence === 'fake-counter', js({ s: rr1.status, o: rr1.stdout.slice(0, 300), e: rr1.stderr.slice(0, 200) }));
    check(readFileSync(counter, 'utf8') === '1', `counter after the first result: ${readFileSync(counter, 'utf8')}`);
    const verdict1 = f.task(id).verdict;
    check(verdict1 && verdict1.status === 'success' && verdict1.evidence === 'fake-counter', js(verdict1));
    // The second result: the result module NOT called (the counter still 1), the same status printed (and result_raw from the OMC task).
    const rr2 = f.run(['result', id], scenario, extra);
    check(rr2.status === 0 && JSON.parse(rr2.stdout).status === 'success', js({ s: rr2.status, o: rr2.stdout.slice(0, 300) }));
    check(JSON.parse(rr2.stdout).result_raw === 'Summary: one verdict.\nStatus: success', js(JSON.parse(rr2.stdout)));
    check(readFileSync(counter, 'utf8') === '1', `counter after the second result: ${readFileSync(counter, 'utf8')}`);
    check(js(f.task(id).verdict) === js(verdict1), 'the verdict overwritten by the second result');
    // Kill after the verdict: the output status killed, the verdict in the file untouched.
    const rk = f.run(['kill', id], scenario);
    check(rk.status === 0, `kill exit code ${rk.status}, err ${rk.stderr.slice(0, 200)}`);
    const rr3 = f.run(['result', id], scenario, extra);
    const w3 = JSON.parse(rr3.stdout);
    check(w3.status === 'killed' && w3.result_raw === 'Summary: one verdict.\nStatus: success', js(w3));
    check(js(f.task(id).verdict) === js(verdict1), 'the verdict overwritten with killed');
  });

  it('(L21) status: the OMC task wins over start_exit_code (start_exit_code 1 + a task in_progress -> in_progress); a failed list-tasks -> in_progress (not start_failed); start_exit_code 4 without a task in the grace period -> start_failed at once', () => {
    const f = fixture();
    const scenario = f.scenario({ listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: 'ptask-cccc0001 Test status over start_exit_code', status: 'in_progress', owner: 'worker-1' }] } } });
    f.put('cccc0001', { id: 'cccc0001', team: 'ptask-cccc0001-x', start: '2026-11-15T02:59:24.978Z', cwd: f.cwd, start_exit_code: 1, start_error: 'startup_failure worker=worker-1 [REDACTED]' });
    const rs = f.run(['status', 'cccc0001'], scenario);
    check(rs.status === 0 && JSON.parse(rs.stdout).status === 'in_progress' && JSON.parse(rs.stdout).task && JSON.parse(rs.stdout).task.id === 'task-1', js({ o: rs.stdout, e: rs.stderr.slice(0, 200) }));
    // (b) a failed list-tasks (exit code 1): in_progress with a message on stderr, not start_failed after the grace period
    const rs2 = f.run(['status', 'cccc0001'], f.scenario({ listTasksExit: 1 }));
    check(rs2.status === 0 && JSON.parse(rs2.stdout).status === 'in_progress', js({ o: rs2.stdout, e: rs2.stderr.slice(0, 200) }));
    check(/list-tasks ended with exit code 1/.test(rs2.stderr), js(rs2.stderr.slice(0, 200)));
    // (c) start_exit_code 4 without a task, NOW = start + 10 s (inside the grace period): start_failed at once, without waiting 60 s
    f.put('cccc0003', { id: 'cccc0003', team: 'ptask-cccc0003-x', start: '2026-11-15T02:59:24.978Z', cwd: f.cwd, start_exit_code: 4 });
    const rs3 = f.run(['status', 'cccc0003'], f.scenario({}), { OMC_PROVIDER_TASK_NOW: String(Date.parse('2026-11-15T02:59:24.978Z') + 10_000) });
    check(rs3.status === 0 && JSON.parse(rs3.stdout).status === 'start_failed', js({ o: rs3.stdout, e: rs3.stderr.slice(0, 200) }));
  });

  it('(L22) result without an OMC task: start_exit_code 4 -> start_failed/quota at once (no 60 s); start_exit_code 1 -> environment; killed -> killed; start_exit_code 0 -> in_progress in the grace period', () => {
    const f = fixture();
    const verdictOf = (id) => (f.task(id) || {}).verdict;
    const NOW = String(Date.parse('2026-11-15T02:59:24.978Z') + 10_000);
    const extra = { OMC_PROVIDER_TASK_NOW: NOW, OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE };
    // (a) start_exit_code 4: start_failed/quota at once, without the grace period (NOW = start + 10 s, inside it)
    f.put('e0000001', { id: 'e0000001', team: 'ptask-e0000001-x', start: '2026-11-15T02:59:24.978Z', cwd: f.cwd, start_exit_code: 4 });
    const rz = f.run(['result', 'e0000001'], f.scenario({}), extra);
    const wz = JSON.parse(rz.stdout);
    check(rz.status === 0 && wz.status === 'start_failed' && wz.cause === 'quota' && wz.handoff === true, js({ o: rz.stdout, e: rz.stderr.slice(0, 200) }));
    check(verdictOf('e0000001') && verdictOf('e0000001').status === 'start_failed' && verdictOf('e0000001').cause === 'quota', js(verdictOf('e0000001')));
    // (b) start_exit_code 1 -> environment at once
    f.put('e0000002', { id: 'e0000002', team: 'ptask-e0000002-x', start: '2026-11-15T02:59:24.978Z', cwd: f.cwd, start_exit_code: 1 });
    const rz2 = f.run(['result', 'e0000002'], f.scenario({}), extra);
    const wz2 = JSON.parse(rz2.stdout);
    check(wz2.status === 'start_failed' && wz2.cause === 'environment', js(wz2));
    // (c) killed -> killed at once (no grace period), the verdict written
    f.put('e0000003', { id: 'e0000003', team: 'ptask-e0000003-x', start: '2026-11-15T02:59:24.978Z', cwd: f.cwd, killed: '2026-11-15T03:00:00.000Z' });
    const rz3 = f.run(['result', 'e0000003'], f.scenario({}), extra);
    const wz3 = JSON.parse(rz3.stdout);
    check(wz3.status === 'killed' && wz3.handoff === false, js({ o: rz3.stdout, e: rz3.stderr.slice(0, 200) }));
    check(verdictOf('e0000003') && verdictOf('e0000003').status === 'killed', js(verdictOf('e0000003')));
    // (d) start_exit_code 0 -> in_progress in the grace period, no verdict write
    f.put('e0000004', { id: 'e0000004', team: 'ptask-e0000004-x', start: '2026-11-15T02:59:24.978Z', cwd: f.cwd, start_exit_code: 0 });
    const rz4 = f.run(['result', 'e0000004'], f.scenario({}), extra);
    const wz4 = JSON.parse(rz4.stdout);
    check(wz4.status === 'in_progress' && wz4.handoff === false, js({ o: rz4.stdout, e: rz4.stderr.slice(0, 200) }));
    check(!verdictOf('e0000004'), js(f.task('e0000004')));
  });

  it('(L23) a race on writing the verdict: the result module saves a foreign verdict during the evaluation -> result prints the saved (foreign) one and does not overwrite it; the task file keeps the foreign verdict', () => {
    const f = fixture();
    // a completed task with Summary/Status (it passes the DoneClaim validation -> success)
    f.put('e0000005', { id: 'e0000005', team: 'ptask-e0000005-x', start: '2026-11-15T02:59:24.978Z', cwd: f.cwd, start_exit_code: 0 });
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: 'ptask-e0000005 Test the race', status: 'completed', owner: 'worker-1' }] } },
      readTask: { 'task-1': { id: 'task-1', status: 'completed', owner: 'worker-1', result: 'Summary: one verdict.\nStatus: success' } },
    });
    // a fake result module: during the evaluation it writes a foreign verdict to the task file (the path from FAKE_TASKS_DIR + taskFile.id)
    const fakeModule = join(f.dir, 'fake-race.cjs');
    writeFileSync(fakeModule, `const fs = require('node:fs');
module.exports = { STATUSES: ['success'], evaluateResult: ({ taskFile }) => {
  if (taskFile && !taskFile.verdict) {
    const p = require('node:path').join(process.env.FAKE_TASKS_DIR, taskFile.id + '.json');
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    d.verdict = { status: 'success', cause: null, gaps: null, required: null, unverified: null, evidence: 'foreign-verdict', points: null, escalation: null, handoff: false, errors: [] };
    fs.writeFileSync(p, JSON.stringify(d, null, 2));
  }
  return { status: 'success', cause: null, gaps: null, required: null, unverified: null, evidence: 'our-verdict', points: null, escalation: null, handoff: false, errors: [] };
} };
`);
    const rz = f.run(['result', 'e0000005'], scenario, { OMC_PROVIDER_TASK_RESULT_MODULE: fakeModule, FAKE_TASKS_DIR: f.tasks });
    const w = JSON.parse(rz.stdout);
    check(rz.status === 0 && w.status === 'success' && w.evidence === 'foreign-verdict', js({ o: rz.stdout, e: rz.stderr.slice(0, 300) }));
    check(f.task('e0000005').verdict && f.task('e0000005').verdict.evidence === 'foreign-verdict', js(f.task('e0000005').verdict));
  });

  it('(L24) the worker status through omc team api read-worker-status (one source for status and result): workerStatus blocked -> result blocked; blocked does not get lost; no status.json file under <cwd>/.omc/state/team', async () => {
    const f = fixture();
    const r = await f.start(['Test the worker status']);
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout)}`);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(r.id))}`);
    const id = r.id;
    const team = f.task(id).team;
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${id} Test the worker status`, status: 'in_progress', owner: 'worker-1' }] } },
      readTask: { 'task-1': { id: 'task-1', status: 'in_progress', owner: 'worker-1', result: null } },
      workerStatus: { state: 'blocked', reason: 'decision X needed' },
    });
    // no status.json file in the local directory <cwd>/.omc/state/team/<team>/workers/worker-1/ (reading a file from the first state directory would return null)
    const oldPath = join(f.cwd, '.omc', 'state', 'team', team, 'workers', 'worker-1', 'status.json');
    check(!existsSync(oldPath), `the status.json file exists: ${oldPath}`);
    const rr = f.run(['result', id], scenario, { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'blocked' && w.required === 'decision X needed' && /read-worker-status/.test(js(f.rows('read-worker-status'))), js(w));
  });

  it('(L31) a rejection is terminal for result: a late completed payload of a preserved shutdown gives the verdict rejected, a rejected task without an OMC task is not start_failed, and a reject after a saved verdict wins in the output', () => {
    const extra = { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE };
    // (a) the leader rejected an in-progress task and the shutdown was preserved: the OMC task still exists and
    // the worker completed it meanwhile, the payload must not become a success verdict
    const f = fixture();
    f.put('e0000011', { id: 'e0000011', team: 'ptask-e0000011-x', start: '2026-11-15T02:59:24.978Z', cwd: f.cwd, start_exit_code: 0, rejected: '2026-11-15T03:00:00.000Z' });
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-9', subject: 'ptask-e0000011 Test the late payload', status: 'completed', owner: 'worker-1' }] } },
      readTask: { 'task-9': { id: 'task-9', status: 'completed', owner: 'worker-1', result: 'Summary: one verdict.\nStatus: success' } },
    });
    const rr = f.run(['result', 'e0000011'], scenario, extra);
    const w = JSON.parse(rr.stdout);
    check(rr.status === 0 && w.status === 'rejected' && w.handoff === false, js({ s: rr.status, o: rr.stdout, e: rr.stderr.slice(0, 200) }));
    check(w.result_raw === 'Summary: one verdict.\nStatus: success', js(w)); // the payload stays visible, the status does not follow it
    check(f.task('e0000011').verdict && f.task('e0000011').verdict.status === 'rejected' && f.task('e0000011').verdict_ts, js(f.task('e0000011').verdict));
    // (b) the same rejection with no OMC task left (the shutdown removed it): rejected, not the start_failed
    // of the missing-task evaluation
    const g = fixture();
    g.put('e0000012', { id: 'e0000012', team: 'ptask-e0000012-x', start: '2026-11-15T02:59:24.978Z', cwd: g.cwd, start_exit_code: 0, rejected: '2026-11-15T03:00:00.000Z' });
    const rg = g.run(['result', 'e0000012'], g.scenario({}), extra);
    const wg = JSON.parse(rg.stdout);
    check(rg.status === 0 && wg.status === 'rejected' && wg.handoff === false, js({ s: rg.status, o: rg.stdout, e: rg.stderr.slice(0, 200) }));
    check(g.task('e0000012').verdict && g.task('e0000012').verdict.status === 'rejected', js(g.task('e0000012').verdict));
    // (c) a reject after a saved verdict: the human decision wins in the printed status, the saved verdict stays
    const h = fixture();
    h.put('e0000013', { id: 'e0000013', team: 'ptask-e0000013-x', start: '2026-11-15T02:59:24.978Z', cwd: h.cwd, start_exit_code: 0, verdict: { status: 'success', cause: null, gaps: null, required: null, unverified: null, evidence: 'earlier', points: null, escalation: null, handoff: false, errors: [] }, verdict_ts: '2026-11-15T03:05:00.000Z', rejected: '2026-11-15T03:06:00.000Z' });
    const rh = h.run(['result', 'e0000013'], h.scenario({}), extra);
    const wh = JSON.parse(rh.stdout);
    check(rh.status === 0 && wh.status === 'rejected' && wh.verdict_status === 'success', js({ o: rh.stdout, e: rh.stderr.slice(0, 200) }));
    check(h.task('e0000013').verdict.status === 'success' && h.task('e0000013').verdict.evidence === 'earlier', js(h.task('e0000013').verdict));
  });

  it('(L25) provider-team cannot be started (OMC_PROVIDER_TASK_TEAM_BIN = a missing file): start_exit_code 127, start_error ENOENT, status start_failed', async () => {
    const f = fixture();
    const r = await f.start(['Test a child error'], undefined, { OMC_PROVIDER_TASK_TEAM_BIN: join(f.dir, 'no-such-team-binary') });
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout)}`);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 127), `start_exit_code: ${js(f.task(r.id))}`);
    const z = f.task(r.id);
    check(z.start_exit_code === 127 && z.start_error === 'ENOENT', js(z));
    const rs = f.run(['status', r.id], f.scenario({}));
    check(rs.status === 0 && JSON.parse(rs.stdout).status === 'start_failed', js({ o: rs.stdout, e: rs.stderr.slice(0, 200) }));
  });

  it('(L26) a lock with unreadable content: a fresh one (mtime now) -> kill waits (exit code 1, the lock untouched, no killed); an old one (mtime -70 s) -> taken over (kill goes, killed written, the lock removed)', () => {
    const f = fixture();
    f.put('bbbb0003', { id: 'bbbb0003', team: 'ptask-bbbb0003-x', start: '2026-11-15T02:59:24.978Z', cwd: f.cwd });
    const extra = { OMC_PROVIDER_TASK_LOCK_LIMIT_MS: '500' };
    const lock = join(f.tasks, 'bbbb0003.json.lock');
    // (a) a fresh unreadable lock: kill waits up to the limit, the lock untouched, killed not written
    const longAgo = new Date(Date.now() - 70_000);
    writeFileSync(lock, '');
    const r1 = f.run(['kill', 'bbbb0003'], f.scenario({}), extra);
    check(r1.status === 1 && /lock .* held longer than the limit/.test(r1.stderr), js({ s: r1.status, e: r1.stderr.slice(0, 200) }));
    check(existsSync(lock), 'a fresh lock removed');
    check(!f.task('bbbb0003').killed, js(f.task('bbbb0003')));
    // (b) an old unreadable lock: taken over, kill goes to the end
    utimesSync(lock, longAgo, longAgo);
    const r2 = f.run(['kill', 'bbbb0003'], f.scenario({}), extra);
    check(r2.status === 0, `kill with an old lock: ${js({ s: r2.status, e: r2.stderr.slice(0, 200) })}`);
    check(f.task('bbbb0003').killed && !Number.isNaN(Date.parse(f.task('bbbb0003').killed)), js(f.task('bbbb0003')));
    check(!existsSync(lock), 'an old lock not removed');
  });
  it('(L30) reject under a live task file lock over the limit: the failure is reported (reject failed, exit 1, no shutdown and no rejected stamp), not an unhandled rejection that ends without a result', () => {
    // rejectCommand is async: a throw of readTask or changeTask under the lock (held over
    // OMC_PROVIDER_TASK_LOCK_LIMIT_MS) would end as an unhandled rejection - on the supported Node 20+ runtimes
    // the process exits with the raw stack and without any result. The dispatcher reports the failure instead.
    const f = fixture();
    const peer = livePeer();
    try {
      f.put('ffff0001', { id: 'ffff0001', team: 'ptask-ffff0001-x', start: '2026-11-14T11:00:00.000Z' });
      writeFileSync(join(f.tasks, 'ffff0001.json.lock'), js({ pid: peer.pid, ts: Date.now() }));
      const r = f.run(['reject', 'ffff0001'], f.scenario({}), { OMC_PROVIDER_TASK_LOCK_LIMIT_MS: '500' });
      check(r.status === 1, `exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
      check(/^provider-task: reject failed: lock .* held longer than the limit/m.test(r.stderr), js(r.stderr.slice(0, 400)));
      check(!f.task('ffff0001').rejected, `rejected written despite the lock: ${js(f.task('ffff0001'))}`);
      check(f.omcCalls().length === 0, `shutdown with a live lock: ${js(f.omcCalls())}`);
    } finally { peer.kill(); }
  });

  it('(L27) two starts in the same --cwd (0.2 s apart): both without start_failed; the two fakes do not overlap (the start lock serializes _start); a start lock with a dead pid -> taken over at once', async () => {
    const f = fixture();
    const marker = join(f.dir, 'marker-z27');
    mkdirSync(marker, { recursive: true });
    // A fake provider-team with a marker file: a second run in the same directory -> invalid_persisted_state, exit code 1 (as the real omc with two starts).
    const fakeU4 = join(f.dir, 'team-fake-u4.cjs');
    writeFileSync(fakeU4, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const log = process.env.OMC_FAKE_LOG;
if (log) fs.appendFileSync(log, JSON.stringify({ start: Date.now(), argv: args }) + '\\n');
const marker = process.env.MARKER_DIR + '/m';
if (fs.existsSync(marker)) { console.error('invalid_persisted_state'); if (log) fs.appendFileSync(log, JSON.stringify({ end: Date.now(), code: 1, argv: args }) + '\\n'); process.exit(1); }
fs.writeFileSync(marker, JSON.stringify({ pid: process.pid }));
const waitMs = Number(process.env.FAKE_TEAM_U4_MS) || 0;
if (waitMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
if (log) fs.appendFileSync(log, JSON.stringify({ end: Date.now(), code: 0, argv: args }) + '\\n');
fs.unlinkSync(marker);
process.exit(0);
`, { mode: 0o755 });
    const common = { OMC_PROVIDER_TASK_TEAM_BIN: fakeU4, MARKER_DIR: marker };
    const first = f.start(['Test two starts'], undefined, { ...common, FAKE_TEAM_U4_MS: '600' });
    await sleep(200);
    const second = f.start(['Test two starts'], undefined, common);
    const [r1, r2] = await Promise.all([first, second]);
    const id1 = r1.id;
    const id2 = r2.id;
    check(/^[0-9a-f]{8}$/.test(id1) && /^[0-9a-f]{8}$/.test(id2), `id: ${js({ id1, id2 })}`);
    check(await waitFor(() => (f.task(id1) || {}).start_exit_code === 0 && (f.task(id2) || {}).start_exit_code === 0, 15000), `start_exit_code: ${js({ a: f.task(id1), b: f.task(id2) })}`);
    // order: one fake ends before the other starts (the start lock serializes _start); which of the two launches wins
    // the lock is the scheduler's call (the 0.2 s head start of the first is not guaranteed under load)
    const logRows = f.rows();
    const stamp = (id, key) => (logRows.find((x) => x[key] != null && js(x.argv).includes(id)) || {})[key] ?? null;
    const s1 = stamp(id1, 'start');
    const e1v = stamp(id1, 'end');
    const s2 = stamp(id2, 'start');
    const e2 = stamp(id2, 'end');
    check(s1 !== null && e1v !== null && s2 !== null && e2 !== null, `log rows: ${js(logRows.filter((x) => x.start || x.end != null))}`);
    check(s1 <= s2 ? e1v <= s2 : e2 <= s1, `order: ${js({ id1: { s: s1, e: e1v }, id2: { s: s2, e: e2 } })}`);
    check(f.task(id1).omc_started_at && f.task(id2).omc_started_at, `omc_started_at after the starts: ${js({ a: f.task(id1).omc_started_at, b: f.task(id2).omc_started_at })}`);
    // (b) a start lock with a dead pid: taken over at once (no waiting)
    const dead = deadPid();
    check(!alive(dead), `a dead pid is alive: ${dead}`);
    const lockDir = join(f.state, 'locks');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, `start-${createHash('sha1').update(realpathSync(f.cwd)).digest('hex')}.lock`), js({ pid: dead, ts: Date.now() }));
    const rB = await f.start(['Test a dead start lock']);
    check(rB.status === 0 && /^[0-9a-f]{8}$/.test(rB.id), `start b: ${js(rB.stdout)}`);
    check(await waitFor(() => (f.task(rB.id) || {}).start_exit_code === 0), `start_exit_code b: ${js(f.task(rB.id))}`);
    check(f.task(rB.id).omc_started_at, js(f.task(rB.id)));
  }, 60000);

  // The evaluation of a missing OMC task by the real result module: the start-lock queue, the grace period from omc_started_at, a dead _start, the queue ceiling.
  const withModule = { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE };

  it('(T1) queue: a start 70 s ago, a live start_pid without omc_started_at -> status pending; result in_progress without a write', async () => {
    const f = fixture();
    const empty = f.scenario({ listTasks: { ok: true, data: { count: 0, tasks: [] } } });
    const peer = livePeer();
    try {
      const start = new Date(Date.now() - 70_000).toISOString();
      f.put('f0000001', { id: 'f0000001', team: 'ptask-f0000001-x', start, cwd: f.cwd, start_pid: peer.pid, start_pid_starttime: startTimeOf(peer.pid) });
      const rs = f.run(['status', 'f0000001'], empty, withModule);
      check(rs.status === 0 && JSON.parse(rs.stdout).status === 'pending', js({ o: rs.stdout, e: rs.stderr.slice(0, 300) }));
      const rr = f.run(['result', 'f0000001'], empty, withModule);
      const wr = JSON.parse(rr.stdout);
      check(rr.status === 0 && wr.status === 'in_progress' && wr.handoff === false, js(wr));
      check(!f.task('f0000001').verdict, 'result wrote a verdict in the queue');
    } finally { try { peer.kill(); } catch { /* already dead */ } }
  }, 60000);

  it('(T2) omc_started_at 61 s ago (no start_pid) -> status start_failed, result writes start_failed/environment with the error as before', () => {
    const f = fixture();
    const empty = f.scenario({ listTasks: { ok: true, data: { count: 0, tasks: [] } } });
    const now = Date.now();
    f.put('f0000002', { id: 'f0000002', team: 'ptask-f0000002-x', start: new Date(now - 70_000).toISOString(), cwd: f.cwd, omc_started_at: new Date(now - 61_000).toISOString() });
    const rs = f.run(['status', 'f0000002'], empty, withModule);
    check(rs.status === 0 && JSON.parse(rs.stdout).status === 'start_failed', js({ o: rs.stdout, e: rs.stderr.slice(0, 300) }));
    const rr = f.run(['result', 'f0000002'], empty, withModule);
    const wr = JSON.parse(rr.stdout);
    check(rr.status === 0 && wr.status === 'start_failed' && wr.cause === 'environment' && wr.handoff === true, js(wr));
    check(js(wr.errors) === js(['OMC task ptask-f0000002 not found in team ptask-f0000002-x']), js(wr.errors));
    const d = f.task('f0000002');
    check(d.verdict && d.verdict.status === 'start_failed', js(d.verdict));
  });

  it('(T3) the grace period counts from omc_started_at: omc_started_at 30 s ago with a start 200 s ago -> status pending and result in_progress (before it was start_failed)', () => {
    const f = fixture();
    const empty = f.scenario({ listTasks: { ok: true, data: { count: 0, tasks: [] } } });
    const now = Date.now();
    f.put('f0000003', { id: 'f0000003', team: 'ptask-f0000003-x', start: new Date(now - 200_000).toISOString(), cwd: f.cwd, omc_started_at: new Date(now - 30_000).toISOString() });
    const rs = f.run(['status', 'f0000003'], empty, withModule);
    check(rs.status === 0 && JSON.parse(rs.stdout).status === 'pending', js({ o: rs.stdout, e: rs.stderr.slice(0, 300) }));
    const rr = f.run(['result', 'f0000003'], empty, withModule);
    const wr = JSON.parse(rr.stdout);
    check(rr.status === 0 && wr.status === 'in_progress' && wr.handoff === false, js(wr));
    check(!f.task('f0000003').verdict, 'result wrote a verdict in the grace period');
  });

  it('(T4) a dead _start: the start_pid of an ended process, a start 5 s ago -> start_failed at once in status and result (no grace period)', () => {
    const f = fixture();
    const empty = f.scenario({ listTasks: { ok: true, data: { count: 0, tasks: [] } } });
    const dead = deadPid();
    check(!alive(dead), `a dead pid is alive: ${dead}`);
    f.put('f0000004', { id: 'f0000004', team: 'ptask-f0000004-x', start: new Date(Date.now() - 5_000).toISOString(), cwd: f.cwd, start_pid: dead, start_pid_starttime: 1 });
    const rs = f.run(['status', 'f0000004'], empty, withModule);
    check(rs.status === 0 && JSON.parse(rs.stdout).status === 'start_failed', js({ o: rs.stdout, e: rs.stderr.slice(0, 300) }));
    const rr = f.run(['result', 'f0000004'], empty, withModule);
    const wr = JSON.parse(rr.stdout);
    check(rr.status === 0 && wr.status === 'start_failed' && wr.cause === 'environment', js(wr));
    check((wr.errors || []).some((b) => b.includes('the _start process exited before it launched provider-team')), js(wr.errors));
    check(f.task('f0000004').verdict, 'result did not write the verdict of a dead _start');
  });

  it('(T5) a live start_pid whose start_pid_starttime differs from the /proc start time -> the process is treated as dead (start_failed)', () => {
    const f = fixture();
    const empty = f.scenario({ listTasks: { ok: true, data: { count: 0, tasks: [] } } });
    const peer = livePeer();
    try {
      f.put('f0000005', { id: 'f0000005', team: 'ptask-f0000005-x', start: new Date(Date.now() - 5_000).toISOString(), cwd: f.cwd, start_pid: peer.pid, start_pid_starttime: (startTimeOf(peer.pid) ?? 0) + 1 });
      const rs = f.run(['status', 'f0000005'], empty, withModule);
      check(rs.status === 0 && JSON.parse(rs.stdout).status === 'start_failed', js({ o: rs.stdout, e: rs.stderr.slice(0, 300) }));
    } finally { try { peer.kill(); } catch { /* already dead */ } }
  });

  it('(T6) a file without start_pid and omc_started_at (from before they existed, or the moment between the write and the pid): 59 s gives pending, 61 s start_failed (as before)', () => {
    const f = fixture();
    const empty = f.scenario({ listTasks: { ok: true, data: { count: 0, tasks: [] } } });
    const t = Date.now();
    f.put('f0000006', { id: 'f0000006', team: 'ptask-f0000006-x', start: new Date(t).toISOString(), cwd: f.cwd });
    const rs = f.run(['status', 'f0000006'], empty, { ...withModule, OMC_PROVIDER_TASK_NOW: String(t + 59_000) });
    check(rs.status === 0 && JSON.parse(rs.stdout).status === 'pending', js({ o: rs.stdout, e: rs.stderr.slice(0, 300) }));
    const rs2 = f.run(['status', 'f0000006'], empty, { ...withModule, OMC_PROVIDER_TASK_NOW: String(t + 61_000) });
    check(rs2.status === 0 && JSON.parse(rs2.stdout).status === 'start_failed', js({ o: rs2.stdout, e: rs2.stderr.slice(0, 300) }));
  });

  it('(T7) the queue ceiling: a live start_pid without omc_started_at, a start older than the start-lock limit plus 121 s (the default limit 300 s) -> start_failed/environment', () => {
    const f = fixture();
    const empty = f.scenario({ listTasks: { ok: true, data: { count: 0, tasks: [] } } });
    const peer = livePeer();
    try {
      const t = Date.now();
      f.put('f0000007', { id: 'f0000007', team: 'ptask-f0000007-x', start: new Date(t - 421_000).toISOString(), cwd: f.cwd, start_pid: peer.pid, start_pid_starttime: startTimeOf(peer.pid) });
      const rs = f.run(['status', 'f0000007'], empty, { ...withModule, OMC_PROVIDER_TASK_NOW: String(t) });
      const w = JSON.parse(rs.stdout);
      check(rs.status === 0 && w.status === 'start_failed', js({ o: rs.stdout, e: rs.stderr.slice(0, 300) }));
    } finally { try { peer.kill(); } catch { /* already dead */ } }
  });

  it('(T8) start lock: (a) a live owner over the limit -> start_exit_code 1 and start_error "start lock", the fake not started; (b) a fresh owner ends -> takeover and the start (the marker exists), omc_started_at written; (c) a change of the owner restarts the count; (d) an empty lock from 61 s ago -> takeover', async () => {
    const f = fixture();
    const lockDir = join(f.state, 'locks');
    mkdirSync(lockDir, { recursive: true });
    const lock = join(lockDir, `start-${createHash('sha1').update(realpathSync(f.cwd)).digest('hex')}.lock`);
    const marker = join(f.dir, 'marker-t8');
    // a fake provider-team that leaves a marker file when it starts (proof of a start in T8); the pid and an ISO date in the marker
    const fakeMarker = join(f.dir, 'team-fake-marker.cjs');
    writeFileSync(fakeMarker, `#!${process.execPath}
require('node:fs').writeFileSync(process.env.MARKER_FILE, String(process.pid) + ' ' + new Date().toISOString());
process.exit(0);
`, { mode: 0o755 });
    const extra = { OMC_PROVIDER_TASK_TEAM_BIN: fakeMarker, MARKER_FILE: marker };
    const cleanup = () => { try { unlinkSync(lock); } catch { /* none */ } try { unlinkSync(marker); } catch { /* none */ } };
    cleanup();
    // (a) a live owner holding the lock over the limit of 1500 ms: _start gives up with start_exit_code 1, the fake not started.
    const peerA = livePeer();
    try {
      writeFileSync(lock, js({ pid: peerA.pid, ts: Date.now() - 2500 }));
      const r = await f.start(['Test a lock over the limit'], undefined, { ...extra, OMC_PROVIDER_TASK_START_LOCK_LIMIT_MS: '1500' });
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start a: ${js(r.stdout.slice(0, 200))}, err ${r.stderr.slice(0, 200)}`);
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 1, 20000), `start_exit_code a: ${js(f.task(r.id))}`);
      const z = f.task(r.id);
      check(z.start_exit_code === 1 && /start lock: process \d+ held the lock for more than 2 s/.test(z.start_error || ''), js(z));
      check(!existsSync(marker), 'the fake started despite a lock over the limit');
    } finally { try { peerA.kill(); } catch { /* already dead */ } cleanup(); }
    // (b) a fresh owner ends after 0.5 s: takeover and the start (the marker exists), omc_started_at written. The owner is a grandchild of a helper process:
    // the parent kills the child (SIGKILL) after 0.5 s, so that no zombie child of this process stays and imitates a live owner of the lock.
    const helperB = spawn(process.execPath, ['-e', `const cp=require('node:child_process');
const b=cp.spawn(process.execPath, ['-e','setInterval(()=>{}, 100)'], { stdio:'ignore' });
const fs=require('node:fs');
fs.writeFileSync(${JSON.stringify(lock)}, JSON.stringify({ pid: b.pid, ts: Date.now() }));
setTimeout(()=>{ try { b.kill('SIGKILL'); } catch {} }, 500);
setTimeout(()=>process.exit(0), 1500);`], { stdio: 'ignore' });
    try {
      const r = await f.start(['Test a lock takeover'], undefined, { ...extra, OMC_PROVIDER_TASK_START_LOCK_LIMIT_MS: '1500' });
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start b: ${js(r.stdout.slice(0, 200))}`);
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0 && existsSync(marker), 20000), `start_exit_code b: ${js(f.task(r.id))}, marker ${existsSync(marker)}`);
      const z = f.task(r.id);
      check(z.omc_started_at && Number.isFinite(Date.parse(z.omc_started_at)), js(z));
    } finally { try { helperB.kill(); } catch { /* already dead */ } cleanup(); }
    // (c) two consecutive owners of about 1 s each with a limit of 1500 ms: the third _start waits more than 1.5 s in total and starts
    // (a change of the owner restarts the count), without the start lock failing.
    const orchestrator = spawn(process.execPath, ['-e', `const fs=require('node:fs'),cp=require('node:child_process');
const lock=${JSON.stringify(lock)};
fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, ts: Date.now() }));
const b=cp.spawn(process.execPath, ['-e','setInterval(()=>{}, 100)'], { stdio:'ignore' });
setTimeout(()=>{ fs.writeFileSync(lock, JSON.stringify({ pid: b.pid, ts: Date.now() })); }, 1000);
setTimeout(()=>{ try { b.kill(); } catch {} }, 2000);
setTimeout(()=>{ try { fs.unlinkSync(lock); } catch {} }, 2400);
setTimeout(()=>process.exit(0), 3200);`], { stdio: 'ignore' });
    try {
      const startedAt = Date.now();
      const r = await f.start(['Test the count restart'], undefined, { ...extra, OMC_PROVIDER_TASK_START_LOCK_LIMIT_MS: '1500' });
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start c: ${js(r.stdout.slice(0, 200))}`);
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0 && existsSync(marker), 25000), `start_exit_code c: ${js(f.task(r.id))}, marker ${existsSync(marker)}`);
      const z = f.task(r.id);
      check(z.start_exit_code === 0 && !z.start_error, js(z));
      const waited = Date.parse(z.omc_started_at) - startedAt;
      check(waited >= 1400, `_start started too early (${waited} ms); the count was not restarted by the change of the owner`);
    } finally { try { orchestrator.kill(); } catch { /* already dead */ } cleanup(); }
    // (d) an empty lock file with an mtime of 61 s ago: takeover (the unreadable-content age rule).
    writeFileSync(lock, '');
    const longAgo = new Date(Date.now() - 61_000);
    utimesSync(lock, longAgo, longAgo);
    const rD = await f.start(['Test an empty old lock'], undefined, extra);
    check(rD.status === 0 && /^[0-9a-f]{8}$/.test(rD.id), `start d: ${js(rD.stdout.slice(0, 200))}`);
    check(await waitFor(() => (f.task(rD.id) || {}).start_exit_code === 0 && existsSync(marker), 20000), `start_exit_code d: ${js(f.task(rD.id))}`);
    cleanup();
  }, 120000);

  // A launcher queued on the start lock has no team yet, so `kill` and `reject` shut down nothing; after killed, `rejected`, or a verdict written by `result` is recorded,
  // the launcher must not start the team when it takes the lock (quota and the worktree would be used by a task already reported as ended).
  const queuedLauncher = async (f, text, extraEnv = {}) => {
    const lockDir = join(f.state, 'locks');
    mkdirSync(lockDir, { recursive: true });
    const lock = join(lockDir, `start-${createHash('sha1').update(realpathSync(f.cwd)).digest('hex')}.lock`);
    const marker = join(f.dir, 'marker-queued');
    const fakeMarker = join(f.dir, 'team-fake-marker.cjs');
    writeFileSync(fakeMarker, `#!${process.execPath}
require('node:fs').writeFileSync(process.env.MARKER_FILE, String(process.pid));
process.exit(0);
`, { mode: 0o755 });
    const peer = livePeer();
    writeFileSync(lock, js({ pid: peer.pid, ts: Date.now() }));
    const r = await f.start([text], undefined, { OMC_PROVIDER_TASK_TEAM_BIN: fakeMarker, MARKER_FILE: marker, ...extraEnv });
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}, err ${r.stderr.slice(0, 200)}`);
    check(await waitFor(() => (f.task(r.id) || {}).queue_ts, 15000), `the launcher did not queue: ${js(f.task(r.id))}`);
    const release = () => { try { peer.kill('SIGKILL'); } catch { /* already dead */ } try { unlinkSync(lock); } catch { /* none */ } };
    return { id: r.id, marker, lock, release };
  };
  it('(T11) a launcher queued on the start lock does not start the team after `kill`: the task stays killed, the launcher cancels and releases the lock', async () => {
    const f = fixture();
    const q = await queuedLauncher(f, 'Test a queued launcher after a kill');
    try {
      const k = f.run(['kill', q.id], f.scenario({}));
      check(k.status === 0 && f.task(q.id).killed && f.shutdowns().length === 1, js({ s: k.status, z: f.task(q.id), c: f.omcCalls() }));
      q.release();
      check(await waitFor(() => (f.task(q.id) || {}).start_error === 'cancelled before the team was started', 20000), `the launcher did not cancel: ${js(f.task(q.id))}`);
      // the launcher writes start_error first and removes the start lock right after it, so the release is awaited, not assumed
      check(await waitFor(() => !existsSync(q.lock), 5000), `the start lock was not released: ${js(f.task(q.id))}`);
      check(!existsSync(q.marker) && !existsSync(q.lock), `marker ${existsSync(q.marker)}, lock ${existsSync(q.lock)}`);
      check(JSON.parse(f.run(['status', q.id], f.scenario({})).stdout).status === 'killed', 'status killed');
    } finally { q.release(); }
  }, 120000);
  it('(T13) a launcher queued on the start lock does not start the team after a verdict is written to its task file: the task stays failed, not killed, the launcher cancels and releases the lock', async () => {
    const f = fixture();
    const q = await queuedLauncher(f, 'Test a queued launcher after a verdict');
    try {
      // a verdict written straight into the task file (the same shape a verdict of `result` has), no `killed` field
      const p = join(f.tasks, `${q.id}.json`);
      const d = JSON.parse(readFileSync(p, 'utf8'));
      d.verdict = { status: 'failed', cause: null, gaps: null, required: null, unverified: null, evidence: null, points: null, escalation: null, handoff: false, errors: [] };
      d.verdict_ts = new Date().toISOString();
      writeFileSync(p, JSON.stringify(d, null, 2));
      q.release();
      check(await waitFor(() => (f.task(q.id) || {}).start_error === 'cancelled before the team was started', 20000), `the launcher did not cancel: ${js(f.task(q.id))}`);
      const z = f.task(q.id);
      check(z.verdict && z.verdict.status === 'failed' && !z.killed, js(z));
      // the launcher writes start_error first and removes the start lock right after it, so the release is awaited, not assumed
      check(await waitFor(() => !existsSync(q.lock), 5000), `the start lock was not released: ${js(f.task(q.id))}`);
      check(!existsSync(q.marker) && !existsSync(q.lock), `marker ${existsSync(q.marker)}, lock ${existsSync(q.lock)}`);
      check((z.omc_started_at ?? null) === null, js(z));
      const out = JSON.parse(f.run(['status', q.id], f.scenario({})).stdout);
      check(out.status === 'failed' && !/killed/.test(js(out)), `status after the verdict: ${js(out)}`);
    } finally { q.release(); }
  }, 120000);
  it('(T12) the cancellation check of a queued launcher does not fail open: with the task file lock busy past the lock limit the check cannot run under the lock, and the launcher still sees killed in the file (read without the lock), cancels, releases the start lock and starts no team', async () => {
    const f = fixture();
    const q = await queuedLauncher(f, 'Test a queued launcher with a busy task file lock', { OMC_PROVIDER_TASK_LOCK_LIMIT_MS: '1000' });
    const holder = livePeer();
    const taskLock = join(f.tasks, `${q.id}.json.lock`);
    try {
      const k = f.run(['kill', q.id], f.scenario({}));
      check(k.status === 0 && f.task(q.id).killed, js({ s: k.status, z: f.task(q.id) }));
      writeFileSync(taskLock, js({ pid: holder.pid, ts: Date.now() })); // a live owner of the task file lock, fresh for the whole test
      const launcher = f.task(q.id).start_pid;
      check(Number.isInteger(launcher), js(f.task(q.id)));
      q.release();
      check(await waitProcessGone(launcher, 30000), 'the launcher did not end (it neither cancelled nor finished)');
      check(!existsSync(q.marker), 'the team was started although the task was killed');
      check(!existsSync(q.lock), 'the start lock of the cancelled launcher was not released');
      check((f.task(q.id).omc_started_at ?? null) === null, js(f.task(q.id)));
    } finally {
      try { holder.kill('SIGKILL'); } catch { /* already dead */ }
      try { unlinkSync(taskLock); } catch { /* none */ }
      q.release();
    }
  }, 120000);
  it('(T16) a launcher queued on the start lock does not start the team after `reject`, with the shutdown reporting success (no team yet) and with a preserved shutdown alike: the launcher cancels on `rejected` and releases the lock', async () => {
    // (a) the team does not exist while the launcher waits, so the shutdown of reject legitimately ends with 0 and stamps `cleaned`
    const f = fixture();
    const q = await queuedLauncher(f, 'Test a queued launcher after a reject');
    try {
      const r = f.run(['reject', q.id], f.scenario({}));
      const z = f.task(q.id);
      check(r.status === 0 && z.rejected && z.cleaned && f.shutdowns().length === 1, js({ s: r.status, z, c: f.shutdowns() }));
      q.release();
      check(await waitFor(() => (f.task(q.id) || {}).start_error === 'cancelled before the team was started', 20000), `the launcher did not cancel: ${js(f.task(q.id))}`);
      // the launcher writes start_error first and removes the start lock right after it, so the release is awaited, not assumed
      check(await waitFor(() => !existsSync(q.lock), 5000), `the start lock was not released: ${js(f.task(q.id))}`);
      check(!existsSync(q.marker) && !existsSync(q.lock), `marker ${existsSync(q.marker)}, lock ${existsSync(q.lock)}`);
      check((f.task(q.id).omc_started_at ?? null) === null, js(f.task(q.id)));
      check(JSON.parse(f.run(['status', q.id], f.scenario({})).stdout).status === 'rejected', 'status rejected');
    } finally { q.release(); }
    // (b) a preserved shutdown stamps `rejected` without `cleaned`: the cancellation must hang on `rejected`, not on the `cleaned` stamp
    const g = fixture();
    const q2 = await queuedLauncher(g, 'Test a queued launcher after a preserved reject');
    try {
      const r = g.run(['reject', q2.id], g.scenario({ preserved: true }));
      const z = g.task(q2.id);
      check(r.status === 5 && z.rejected && !z.cleaned, js({ s: r.status, z }));
      q2.release();
      check(await waitFor(() => (g.task(q2.id) || {}).start_error === 'cancelled before the team was started', 20000), `the launcher did not cancel: ${js(g.task(q2.id))}`);
      check(!existsSync(q2.marker), `marker ${existsSync(q2.marker)}`);
      check((g.task(q2.id).omc_started_at ?? null) === null, js(g.task(q2.id)));
    } finally { q2.release(); }
  }, 180000);
  it('(T17) a reject that races with the team creation does not leave a running team: when the record was cancelled while provider-team created the state, the launcher removes the team it started', async () => {
    // reject runs while the fake provider-team waits for the stop file and the state does not exist yet, so the
    // shutdown legitimately ends with 0 and stamps `cleaned`; the state appears afterwards and the team starts for a
    // record already stamped cleaned - without the post-child check every sweep would skip the running team.
    const f = fixture();
    const teamDir = await teamDirOf(f);
    mkdirSync(teamDir, { recursive: true });
    const stop = join(f.dir, 'team-stop');
    const text = 'Test a reject racing the team creation';
    const r = await f.start([text], undefined, { FAKE_TEAM_DIR: teamDir, FAKE_TEAM_NAME: 'slug', FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_STOP: stop, FAKE_TEAM_WAIT_MS: '30000', OMC_FAKE_TEAM_DIR: teamDir });
    try {
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}, err ${r.stderr.slice(0, 200)}`);
      check(await waitFor(() => f.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start: ${js(f.rows())}`);
      const expectedTeam = slugLocal(`ptask-${r.id} ${text}`);
      const rej = f.run(['reject', r.id], f.scenario({}));
      check(rej.status === 0 && f.task(r.id).rejected && f.task(r.id).cleaned, `reject: ${js({ s: rej.status, z: f.task(r.id), c: f.shutdowns() })}`);
      check(f.shutdowns().length === 1, `shutdowns before the release: ${js(f.shutdowns())}`);
      // the release: the fake creates the state (the team starts) and ends, the launcher must remove the team itself
      writeFileSync(stop, '');
      // the fake omc logs a shutdown row before it removes the state: wait for the removal itself, then for the row
      check(await waitFor(() => !existsSync(join(teamDir, expectedTeam)), 20000), `the launcher did not remove the team: ${js(f.shutdowns())} ${js(f.task(r.id))}`);
      check(await waitFor(() => f.shutdowns().length === 2, 20000), `the launcher did not remove the team: ${js(f.shutdowns())} ${js(f.task(r.id))}`);
      check(js(f.shutdowns()[1].argv) === js(['team', 'shutdown', expectedTeam, '--force']), `the second shutdown: ${js(f.shutdowns()[1])}`);
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0, 20000), `start_exit_code: ${js(f.task(r.id))}`);
      check(f.task(r.id).start_error === 'cancelled while the team was starting', js(f.task(r.id)));
      check(JSON.parse(f.run(['status', r.id], f.scenario({})).stdout).status === 'rejected', 'status rejected');
    } finally { try { unlinkSync(stop); } catch { /* already absent */ } }
  }, 120000);
  it('(T20) a reject that races the team creation is answered by the launcher also when provider-team ends nonzero: a start can record startup failures (exit 1) with the state persisted, the launcher still removes the team it started', async () => {
    // The twin of (T17) with a nonzero exit of the fake provider-team: `omc team start` ends with 1 when startup
    // failures were recorded while the runtime has already persisted an active lifecycle state, so a zero-exit guard
    // around the post-child cancellation check would leave the partial team state behind, and the sweeps of the
    // record stamped `cleaned` would ignore it for good (already_cleaned).
    const f = fixture();
    const teamDir = await teamDirOf(f);
    mkdirSync(teamDir, { recursive: true });
    const stop = join(f.dir, 'team-stop');
    const text = 'Test a reject racing a nonzero startup exit';
    const r = await f.start([text], undefined, { FAKE_TEAM_DIR: teamDir, FAKE_TEAM_NAME: 'slug', FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_STOP: stop, FAKE_TEAM_WAIT_MS: '30000', FAKE_TEAM_EXIT: '1', OMC_FAKE_TEAM_DIR: teamDir });
    try {
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}, err ${r.stderr.slice(0, 200)}`);
      check(await waitFor(() => f.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start: ${js(f.rows())}`);
      const expectedTeam = slugLocal(`ptask-${r.id} ${text}`);
      const rej = f.run(['reject', r.id], f.scenario({}));
      check(rej.status === 0 && f.task(r.id).rejected && f.task(r.id).cleaned, `reject: ${js({ s: rej.status, z: f.task(r.id), c: f.shutdowns() })}`);
      check(f.shutdowns().length === 1, `shutdowns before the release: ${js(f.shutdowns())}`);
      // the release: the fake creates the state (the team starts) and ends with the nonzero code; the launcher must
      // remove the team itself regardless of the exit code
      writeFileSync(stop, '');
      // the fake omc logs a shutdown row before it removes the state: wait for the row of the launcher, then for the
      // removal itself (the state exists again by then: the fake created it right before its nonzero exit)
      check(await waitFor(() => f.shutdowns().length === 2, 20000), `the launcher did not remove the team after the nonzero exit: ${js(f.shutdowns())} ${js(f.task(r.id))}`);
      check(js(f.shutdowns()[1].argv) === js(['team', 'shutdown', expectedTeam, '--force']), `the second shutdown: ${js(f.shutdowns()[1])}`);
      check(await waitFor(() => !existsSync(join(teamDir, expectedTeam)), 20000), `the team state survived the removal: ${js(f.shutdowns())} ${js(f.task(r.id))}`);
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 1, 20000), `start_exit_code: ${js(f.task(r.id))}`);
      check(f.task(r.id).start_error === 'cancelled while the team was starting', js(f.task(r.id)));
      check(JSON.parse(f.run(['status', r.id], f.scenario({})).stdout).status === 'rejected', 'status rejected');
    } finally { try { unlinkSync(stop); } catch { /* already absent */ } }
  }, 120000);
  it('(T18) start saves the task model into the team state (under the corrected team name) for the recovery of a pane; without a model or without a team state nothing is written', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    mkdirSync(teamDir, { recursive: true });
    const r = await f.start(['--model', 'acme-task[1m]', 'Test the model file of the team state'], undefined, { FAKE_TEAM_DIR: teamDir, OMC_PROVIDER_TASK_POLL_MS: '3000' });
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}`);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0, 20000), `start_exit_code: ${js(f.task(r.id))}`);
    check((f.task(r.id).team || '').startsWith(`ptask-${r.id}`), js(f.task(r.id)));
    const file = join(teamDir, f.task(r.id).team, 'provider-task-model.json');
    check(existsSync(file), `no model file: ${js(existsSync(teamDir) ? readdirSync(teamDir) : [])}`);
    check(JSON.parse(readFileSync(file, 'utf8')).model === 'acme-task[1m]', js(readFileSync(file, 'utf8')));
    // without --model: no file next to the state of the team
    const g = fixture();
    const teamDirG = await teamDirOf(g);
    mkdirSync(teamDirG, { recursive: true });
    const r2 = await g.start(['Test no model file without a model'], undefined, { FAKE_TEAM_DIR: teamDirG, OMC_PROVIDER_TASK_POLL_MS: '3000' });
    check(await waitFor(() => (g.task(r2.id) || {}).start_exit_code === 0, 20000), `start_exit_code: ${js(g.task(r2.id))}`);
    // the corrected team name is waited for explicitly: under load the poll of a slow fake could otherwise end without it
    check(await waitFor(() => (g.task(r2.id) || {}).team === `ptask-${r2.id}-actual`, 10000), `team: ${js(g.task(r2.id))}`);
    check(readdirSync(join(teamDirG, g.task(r2.id).team)).length === 0, js(readdirSync(join(teamDirG, g.task(r2.id).team))));
    // without a team state (the fake creates none): no directory is created for the file
    const h = fixture();
    const r3 = await h.start(['--model', 'acme-task[1m]', 'Test no model file without a team state'], undefined, {});
    check(await waitFor(() => (h.task(r3.id) || {}).start_exit_code === 0, 20000), `start_exit_code: ${js(h.task(r3.id))}`);
    const stateRoot = await teamDirOf(h);
    check(!existsSync(stateRoot) || !readdirSync(stateRoot).some((n) => n.startsWith(`ptask-${r3.id}`)), js(existsSync(stateRoot) ? readdirSync(stateRoot) : []));
  }, 120000);

  it('(T19) a team state that appears after the poll (a slow team startup) still gets the task model file: the persistence is retried', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    mkdirSync(teamDir, { recursive: true });
    const stop = join(f.dir, 'team-stop');
    const text = 'Test the model file after a slow start';
    const r = await f.start(['--model', 'acme-task[1m]', text], undefined, { FAKE_TEAM_DIR: teamDir, FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_STOP: stop, FAKE_TEAM_WAIT_MS: '30000', FAKE_TEAM_HOLD_MS: '8000', OMC_PROVIDER_TASK_POLL_MS: '1000' });
    // The fake keeps running for FAKE_TEAM_HOLD_MS after creating the state, so the file must appear while the team
    // still runs: a single write after the child ended would not help a pane recovered in between.
    try {
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}`);
      check(await waitFor(() => f.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start: ${js(f.rows())}`);
      // The one-shot write of the launcher runs right after the poll ended (pollMs counted from omc_started_at, which
      // is written before provider-team runs): waiting past the poll makes the first attempt miss (the state does not
      // exist yet) before the test lets the state appear.
      const startedMs = Date.parse(f.task(r.id).omc_started_at);
      check(Number.isFinite(startedMs), js(f.task(r.id)));
      await sleep(Math.max(0, startedMs + 2000 - Date.now()));
      const team = `ptask-${r.id}-actual`;
      check(!existsSync(join(teamDir, team)), 'the team state exists before the stop file');
      writeFileSync(stop, ''); // the fake creates the state later than the poll watched (as with a quota wait) and holds
      const file = join(teamDir, team, 'provider-task-model.json');
      check(await waitFor(() => existsSync(file), 5000), `no model file while the team runs: ${js(existsSync(teamDir) ? readdirSync(teamDir) : [])}`);
      check(JSON.parse(readFileSync(file, 'utf8')).model === 'acme-task[1m]', js(readFileSync(file, 'utf8')));
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0, 30000), `start_exit_code: ${js(f.task(r.id))}`);
    } finally { try { unlinkSync(stop); } catch { /* already absent */ } }
  }, 90000);
  it('(T21) a team state that appears after the poll under a suffixed name carries the actual name into the record: the launcher corrects the team field while it runs and after the child ends, and the self-removal of a cancelled task removes the team that really runs', async () => {
    // The gap behind the slow-start persistence fix (T19): the retry of the model file looked the actual name up
    // for the file only, so the record kept the predicted name and the post-start cancellation called removeTeam
    // with correction || z.team - a reject could shut down the occupant of the predicted name and leave the real
    // team running behind a record stamped cleaned. The poll cannot help here: it expires before the state exists.
    // (a) with a task model: the record is corrected while the team still runs (the retry), the launcher removes
    // the actual team; (b) without a task model: no retry runs, the record learns the name with the final write.
    const f = fixture();
    const teamDir = await teamDirOf(f);
    mkdirSync(teamDir, { recursive: true });
    const stop = join(f.dir, 'team-stop-a21');
    const text = 'Test a late state with a suffixed name';
    const r = await f.start(['--model', 'acme-task[1m]', text], undefined, { FAKE_TEAM_DIR: teamDir, FAKE_TEAM_NAME: '2', FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_STOP: stop, FAKE_TEAM_WAIT_MS: '30000', FAKE_TEAM_HOLD_MS: '8000', OMC_PROVIDER_TASK_POLL_MS: '400', OMC_FAKE_TEAM_DIR: teamDir });
    try {
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}, err ${r.stderr.slice(0, 200)}`);
      check(await waitFor(() => f.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start: ${js(f.rows())}`);
      const predicted = slugLocal(`ptask-${r.id} ${text}`);
      const late = `ptask-${r.id}-2`;
      check(predicted !== late, `names: ${js({ predicted, late })}`);
      // the poll expires with no state in the directory: the correction cannot come from it
      const startedMs = Date.parse(f.task(r.id).omc_started_at);
      check(Number.isFinite(startedMs), js(f.task(r.id)));
      await sleep(Math.max(0, startedMs + 900 - Date.now()));
      check(readdirSync(teamDir).filter((n) => n.startsWith(`ptask-${r.id}`)).length === 0, `the state exists before the stop file: ${js(readdirSync(teamDir))}`);
      // the reject runs on the stale record: its own shutdown targets the predicted name (nothing else knows the
      // actual name yet), the launcher must answer with the actual one after the state appears
      const rej = f.run(['reject', r.id], f.scenario({}));
      check(rej.status === 0 && f.task(r.id).rejected && f.task(r.id).cleaned, `reject: ${js({ s: rej.status, z: f.task(r.id), c: f.shutdowns() })}`);
      check(f.shutdowns().length === 1 && js(f.shutdowns()[0].argv) === js(['team', 'shutdown', predicted, '--force']), `the shutdown of the reject: ${js(f.shutdowns())}`);
      writeFileSync(stop, '');
      // (a) the record is corrected while the team still runs (the retry of the model-file persistence)
      check(await waitFor(() => (f.task(r.id) || {}).team === late, 5000), `the record kept the predicted name while the team runs: ${js(f.task(r.id))}`);
      check(f.shutdowns().every((x) => js(x.argv) !== js(['team', 'shutdown', late, '--force'])), `a shutdown of the late name before the child ended: ${js(f.shutdowns())}`);
      const modelFile = join(teamDir, late, 'provider-task-model.json');
      check(await waitFor(() => existsSync(modelFile), 5000), `no model file under the late name: ${js(existsSync(teamDir) ? readdirSync(teamDir) : [])}`);
      check(JSON.parse(readFileSync(modelFile, 'utf8')).model === 'acme-task[1m]', js(readFileSync(modelFile, 'utf8')));
      // the launcher removes the team that really runs, and only that one
      check(await waitFor(() => f.shutdowns().some((x) => js(x.argv) === js(['team', 'shutdown', late, '--force'])), 20000), `the launcher did not remove the late team: ${js(f.shutdowns())}`);
      check(f.shutdowns().filter((x) => js(x.argv) === js(['team', 'shutdown', predicted, '--force'])).length === 1, `the predicted name was shut down again: ${js(f.shutdowns())}`);
      check(await waitFor(() => !existsSync(join(teamDir, late)), 20000), `the late state survived the removal: ${js(f.shutdowns())}`);
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0, 20000), `start_exit_code: ${js(f.task(r.id))}`);
      check(f.task(r.id).start_error === 'cancelled while the team was starting', js(f.task(r.id)));
      check(JSON.parse(f.run(['status', r.id], f.scenario({})).stdout).status === 'rejected', 'status rejected');
    } finally { try { unlinkSync(stop); } catch { /* already absent */ } }
    // (b) without a task model no retry runs: the record still learns the actual name with the final write
    const g = fixture();
    const teamDirB = await teamDirOf(g);
    mkdirSync(teamDirB, { recursive: true });
    const stopB = join(g.dir, 'team-stop-b21');
    const textB = 'Test a late state without a task model';
    const rb = await g.start([textB], undefined, { FAKE_TEAM_DIR: teamDirB, FAKE_TEAM_NAME: '2', FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_STOP: stopB, FAKE_TEAM_WAIT_MS: '30000', OMC_PROVIDER_TASK_POLL_MS: '400', OMC_FAKE_TEAM_DIR: teamDirB });
    try {
      check(rb.status === 0 && /^[0-9a-f]{8}$/.test(rb.id), `start b: ${js(rb.stdout.slice(0, 200))}, err ${rb.stderr.slice(0, 200)}`);
      check(await waitFor(() => g.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start: ${js(g.rows())}`);
      const predictedB = slugLocal(`ptask-${rb.id} ${textB}`);
      const lateB = `ptask-${rb.id}-2`;
      const startedMsB = Date.parse(g.task(rb.id).omc_started_at);
      check(Number.isFinite(startedMsB), js(g.task(rb.id)));
      await sleep(Math.max(0, startedMsB + 900 - Date.now()));
      check(readdirSync(teamDirB).filter((n) => n.startsWith(`ptask-${rb.id}`)).length === 0, `the state exists before the stop file: ${js(readdirSync(teamDirB))}`);
      const rejB = g.run(['reject', rb.id], g.scenario({}));
      check(rejB.status === 0 && g.task(rb.id).rejected, `reject b: ${js({ s: rejB.status, z: g.task(rb.id) })}`);
      writeFileSync(stopB, '');
      check(await waitFor(() => (g.task(rb.id) || {}).start_exit_code === 0, 20000), `start_exit_code b: ${js(g.task(rb.id))}`);
      check(g.task(rb.id).team === lateB, `the record kept the predicted name after the end: ${js(g.task(rb.id))}`);
      check(g.shutdowns().some((x) => js(x.argv) === js(['team', 'shutdown', lateB, '--force'])), `no shutdown of the late name: ${js(g.shutdowns())}`);
      check(g.shutdowns().filter((x) => js(x.argv) === js(['team', 'shutdown', predictedB, '--force'])).length === 1, `the predicted name was shut down again: ${js(g.shutdowns())}`);
      check(!existsSync(join(teamDirB, lateB)), `the late state survived the removal: ${js(g.shutdowns())}`);
      check(g.task(rb.id).start_error === 'cancelled while the team was starting', js(g.task(rb.id)));
      check(JSON.parse(g.run(['status', rb.id], g.scenario({})).stdout).status === 'rejected', 'status rejected b');
    } finally { try { unlinkSync(stopB); } catch { /* already absent */ } }
  }, 120000);
  it('(T22) a reject that raced the team creation and stamped `cleaned` (its shutdown ended 0 with no state yet) does not keep the stamp when the launcher cannot remove the team it started: a preserved and a failed self-removal clear it so a later sweep can retry, a removal that removed keeps it', async () => {
    // (a) preserved: the team comes up after the reject, the launcher cannot remove it, and the stale stamp would
    // make every sweep skip the live team for good (already_cleaned); the launcher clears it and the sweep removes
    // the team later (a second shutdown of the team, the stamp back after a real removal)
    const f = fixture();
    const teamDir = await teamDirOf(f);
    mkdirSync(teamDir, { recursive: true });
    const stop = join(f.dir, 'team-stop-a22');
    const text = 'Test a stale cleaned stamp preserved';
    const r = await f.start([text], f.scenario({ preserved: true }), { FAKE_TEAM_DIR: teamDir, FAKE_TEAM_NAME: 'slug', FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_STOP: stop, FAKE_TEAM_WAIT_MS: '30000', OMC_FAKE_TEAM_DIR: teamDir });
    try {
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}, err ${r.stderr.slice(0, 200)}`);
      check(await waitFor(() => f.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start: ${js(f.rows())}`);
      const expectedTeam = slugLocal(`ptask-${r.id} ${text}`);
      const rej = f.run(['reject', r.id], f.scenario({}));
      check(rej.status === 0 && f.task(r.id).rejected && f.task(r.id).cleaned, `reject: ${js({ s: rej.status, z: f.task(r.id) })}`); // the early shutdown stamps cleaned as before
      writeFileSync(stop, '');
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0, 20000), `start_exit_code: ${js(f.task(r.id))}`);
      check(f.shutdowns().some((x) => js(x.argv) === js(['team', 'shutdown', expectedTeam, '--force'])), `no self-removal of the started team: ${js(f.shutdowns())}`);
      check(existsSync(join(teamDir, expectedTeam)), 'the preserved state did not stay');
      const z = f.task(r.id);
      check(z.rejected && !z.cleaned, `the stale cleaned stamp survived the preserved self-removal: ${js(z)}`);
      check(z.start_error === 'cancelled while the team was starting', js(z));
      // the sweep retries: the record is a candidate again (no already_cleaned), the removal stamps cleaned
      f.put(r.id, { ...f.task(r.id), rejected: new Date(Date.now() - 2 * 3600_000).toISOString() }); // past the age threshold
      const sw = f.run(['sweep', '--tak', '--age-h', '1'], f.scenario({}), { OMC_FAKE_TEAM_DIR: teamDir });
      const plan = JSON.parse(sw.stdout);
      check(sw.status === 0 && Array.isArray(plan.removed) && plan.removed.some((x) => x.id === r.id), `sweep: ${js({ s: sw.status, o: sw.stdout.slice(0, 300), e: sw.stderr.slice(0, 200) })}`);
      check(f.shutdowns().filter((x) => js(x.argv) === js(['team', 'shutdown', expectedTeam, '--force'])).length === 3, `the sweep did not remove the team (reject, launcher, sweep): ${js(f.shutdowns())}`);
      check(!existsSync(join(teamDir, expectedTeam)) && f.task(r.id).cleaned, `the swept record: ${js(f.task(r.id))}`);
    } finally { try { unlinkSync(stop); } catch { /* already absent */ } }
    // (b) failed: the same clearing for a self-removal that ends nonzero (the fake keeps the state)
    const g = fixture();
    const teamDirB = await teamDirOf(g);
    mkdirSync(teamDirB, { recursive: true });
    const stopB = join(g.dir, 'team-stop-b22');
    const textB = 'Test a stale cleaned stamp failed';
    const rb = await g.start([textB], g.scenario({ exit: 3 }), { FAKE_TEAM_DIR: teamDirB, FAKE_TEAM_NAME: 'slug', FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_STOP: stopB, FAKE_TEAM_WAIT_MS: '30000', OMC_FAKE_TEAM_DIR: teamDirB, OMC_FAKE_KEEP_TEAM: '1' });
    try {
      check(rb.status === 0 && /^[0-9a-f]{8}$/.test(rb.id), `start b: ${js(rb.stdout.slice(0, 200))}, err ${rb.stderr.slice(0, 200)}`);
      check(await waitFor(() => g.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start: ${js(g.rows())}`);
      const expectedTeamB = slugLocal(`ptask-${rb.id} ${textB}`);
      const rejB = g.run(['reject', rb.id], g.scenario({}));
      check(rejB.status === 0 && g.task(rb.id).rejected && g.task(rb.id).cleaned, `reject b: ${js({ s: rejB.status, z: g.task(rb.id) })}`);
      writeFileSync(stopB, '');
      check(await waitFor(() => (g.task(rb.id) || {}).start_exit_code === 0, 20000), `start_exit_code b: ${js(g.task(rb.id))}`);
      check(g.shutdowns().some((x) => js(x.argv) === js(['team', 'shutdown', expectedTeamB, '--force'])), `no self-removal b: ${js(g.shutdowns())}`);
      check(existsSync(join(teamDirB, expectedTeamB)), 'the failed removal removed the state b');
      check(g.task(rb.id).rejected && !g.task(rb.id).cleaned, `the stale cleaned stamp survived the failed self-removal: ${js(g.task(rb.id))}`);
    } finally { try { unlinkSync(stopB); } catch { /* already absent */ } }
    // (c) removed: a self-removal that really removes keeps the stamp (no spurious clearing)
    const h = fixture();
    const teamDirC = await teamDirOf(h);
    mkdirSync(teamDirC, { recursive: true });
    const stopC = join(h.dir, 'team-stop-c22');
    const textC = 'Test a cleaned stamp kept after a removal';
    const rc = await h.start([textC], undefined, { FAKE_TEAM_DIR: teamDirC, FAKE_TEAM_NAME: 'slug', FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_STOP: stopC, FAKE_TEAM_WAIT_MS: '30000', OMC_FAKE_TEAM_DIR: teamDirC });
    try {
      check(rc.status === 0 && /^[0-9a-f]{8}$/.test(rc.id), `start c: ${js(rc.stdout.slice(0, 200))}, err ${rc.stderr.slice(0, 200)}`);
      check(await waitFor(() => h.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start: ${js(h.rows())}`);
      const expectedTeamC = slugLocal(`ptask-${rc.id} ${textC}`);
      const rejC = h.run(['reject', rc.id], h.scenario({}));
      check(rejC.status === 0 && h.task(rc.id).rejected && h.task(rc.id).cleaned, `reject c: ${js({ s: rejC.status, z: h.task(rc.id) })}`);
      writeFileSync(stopC, '');
      check(await waitFor(() => (h.task(rc.id) || {}).start_exit_code === 0, 20000), `start_exit_code c: ${js(h.task(rc.id))}`);
      check(!existsSync(join(teamDirC, expectedTeamC)), 'the removal kept the state c');
      check(h.task(rc.id).cleaned, `the cleaned stamp lost after a real removal: ${js(h.task(rc.id))}`);
    } finally { try { unlinkSync(stopC); } catch { /* already absent */ } }
  }, 180000);
  it('(T9) start_error null on start_exit_code 0 with a non-empty stderr of provider-team (the stderr stays in <id>.err.log); on a non-zero code the last stderr line as before (L6)', async () => {
    const f = fixture();
    const stderrLine = '[team/tmux-session] worker start submit key sent worker=worker-1 sendStatus=0 stderr=""';
    const r = await f.start(['Test start_error on code 0'], undefined, { FAKE_TEAM_STDERR: stderrLine });
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}`);
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(r.id))}`);
    const z = f.task(r.id);
    check(z.start_exit_code === 0 && z.start_error === null, js(z));
    check(readFileSync(join(f.tasks, `${r.id}.err.log`), 'utf8').includes('worker start submit key sent'), 'stderr did not reach <id>.err.log');
  });

  it('(T10) the first result (a completed task, a payload Status: success) has in header "status success" (the header is computed after the verdict is written)', async () => {
    const f = fixture();
    const r = await f.start(['Test the header of the first result']);
    check(r.status === 0 && await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start: ${js(f.task(r.id))}`);
    const id = r.id;
    const scenario = f.scenario({
      listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${id} Test the header of the first result`, status: 'completed', owner: 'worker-1' }] } },
      readTask: { 'task-1': { id: 'task-1', status: 'completed', owner: 'worker-1', result: 'Summary: test of the header.\nStatus: success' } },
    });
    const rr = f.run(['result', id], scenario, { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE, OMC_PROVIDER_TASK_LOG_MODULE: LOG_MODULE });
    check(rr.status === 0, `result exit code ${rr.status}, err ${rr.stderr.slice(0, 300)}`);
    const w = JSON.parse(rr.stdout);
    check(w.status === 'success' && typeof w.header === 'string' && w.header.includes('status success'), js(w));
  });

  it('(T14) integrity reaches the verdict whatever the order of events (the worker posts its result before claude exits): (a) .git changed while the wrapper has not checked yet: the first result is failed; (b) a success saved first is turned into failed by the next result once the integrity row appears; (c) after the wrapper check a later change of .git by someone else does not touch a success', async () => {
    const f = fixture();
    const { baselineFile, gitDigest, markBaselineChecked, writeBaseline } = require('../../../scripts/provider/lib/git-integrity.cjs');
    const repo = join(f.dir, 'repo-int');
    spawnSync('git', ['init', repo], { encoding: 'utf8' });
    spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'p'], { encoding: 'utf8' });
    const hook = join(repo, '.git', 'hooks', 'pre-commit');
    const modules = { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE, OMC_PROVIDER_TASK_LOG_MODULE: LOG_MODULE };
    // One completed task with a green DoneClaim, a start row and a git baseline of its worker (as the wrapper writes them at its start).
    const completedTask = async (label) => {
      const r = await f.start([`Integrity order ${label}`]);
      check(r.status === 0 && await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start: ${js(f.task(r.id))}`);
      const team = f.task(r.id).team;
      const scenario = f.scenario({
        listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${r.id} Integrity order ${label}`, status: 'completed', owner: 'worker-1' }] } },
        readTask: { 'task-1': { id: 'task-1', status: 'completed', owner: 'worker-1', result: 'Summary: done.\nFiles: none\nVerification: tests 3/3 OK\nRisks: none\nStatus: success' } },
      });
      mkdirSync(f.state, { recursive: true });
      writeFileSync(join(f.state, 'workers.jsonl'), `${js({ ts: new Date().toISOString(), point: 'team-worker', role: 'executor', name: 'worker-1', team, provider: 'acme', session_id: '00000000-0000-0000-0000-000000000001', started_with: { model: 'haiku', effort: 'max' } })}\n`, { flag: 'a' });
      const baseline = baselineFile(f.state, team, 'worker-1');
      check(writeBaseline(baseline, repo, gitDigest(repo)), 'baseline written');
      return { id: r.id, team, scenario, baseline };
    };
    const result = (t) => { const rr = f.run(['result', t.id], t.scenario, modules); check(rr.status === 0, `result exit ${rr.status}: ${rr.stderr.slice(0, 200)}`); return JSON.parse(rr.stdout); };
    const rowOf = (t) => js({ ts: new Date().toISOString(), point: 'team-worker', name: `${t.team}/worker-1`, team: t.team, result: 'integrity', class: 'integrity', git_change: 'added hooks/pre-commit', launcher_exit: 0 });
    // (a)
    const a = await completedTask('a');
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    const wa = result(a);
    check(wa.status === 'failed' && wa.handoff === true && wa.errors.some((e) => e.startsWith('integrity:')), js(wa));
    check(f.task(a.id).verdict.status === 'failed', js(f.task(a.id).verdict));
    unlinkSync(hook);
    // (b)
    const b = await completedTask('b');
    const first = result(b);
    check(first.status === 'success' && first.handoff === false, js(first));
    check(f.task(b.id).verdict.status === 'success', 'the first verdict is success');
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    writeFileSync(join(f.state, 'workers.jsonl'), `${rowOf(b)}\n`, { flag: 'a' });
    markBaselineChecked(b.baseline);
    const second = result(b);
    check(second.status === 'failed' && second.handoff === true && second.errors.some((e) => e.startsWith('integrity:')), js(second));
    check(f.task(b.id).verdict.status === 'failed' && f.task(b.id).verdict.handoff === true, js(f.task(b.id).verdict));
    const third = result(b);
    check(third.status === 'failed' && third.errors.filter((e) => e.startsWith('integrity:')).length === 1, js(third));
    unlinkSync(hook);
    // (c)
    const c = await completedTask('c');
    markBaselineChecked(c.baseline);
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    const wc = result(c);
    check(wc.status === 'success' && wc.handoff === false, js(wc));
    unlinkSync(hook);
  });

  it('(T15) a task killed after its verdict: (d) success, then .git changes, kill, the wrapper row, result: the saved verdict becomes failed with a handoff and one integrity error, and the printed status stays failed with verdict_status failed; a kill after a clean success prints killed with verdict_status success; the verdict is not rewritten again', async () => {
    const f = fixture();
    const { baselineFile, gitDigest, markBaselineChecked, writeBaseline } = require('../../../scripts/provider/lib/git-integrity.cjs');
    const repo = join(f.dir, 'repo-kill');
    spawnSync('git', ['init', repo], { encoding: 'utf8' });
    spawnSync('git', ['-C', repo, '-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'p'], { encoding: 'utf8' });
    const hook = join(repo, '.git', 'hooks', 'pre-commit');
    const modules = { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE, OMC_PROVIDER_TASK_LOG_MODULE: LOG_MODULE };
    const completedTask = async (label) => {
      const r = await f.start([`Kill order ${label}`]);
      check(r.status === 0 && await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start: ${js(f.task(r.id))}`);
      const team = f.task(r.id).team;
      const scenario = f.scenario({
        listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${r.id} Kill order ${label}`, status: 'completed', owner: 'worker-1' }] } },
        readTask: { 'task-1': { id: 'task-1', status: 'completed', owner: 'worker-1', result: 'Summary: done.\nFiles: none\nVerification: tests 3/3 OK\nRisks: none\nStatus: success' } },
      });
      mkdirSync(f.state, { recursive: true });
      writeFileSync(join(f.state, 'workers.jsonl'), `${js({ ts: new Date().toISOString(), point: 'team-worker', role: 'executor', name: 'worker-1', team, provider: 'acme', session_id: '00000000-0000-0000-0000-000000000002', started_with: { model: 'haiku', effort: 'max' } })}\n`, { flag: 'a' });
      const baseline = baselineFile(f.state, team, 'worker-1');
      check(writeBaseline(baseline, repo, gitDigest(repo)), 'baseline written');
      return { id: r.id, team, scenario, baseline };
    };
    const result = (t) => { const rr = f.run(['result', t.id], t.scenario, modules); check(rr.status === 0, `result exit ${rr.status}: ${rr.stderr.slice(0, 200)}`); return JSON.parse(rr.stdout); };
    const kill = (t) => { const rk = f.run(['kill', t.id], t.scenario); check(rk.status === 0, `kill exit ${rk.status}: ${rk.stderr.slice(0, 200)}`); };
    const integrityErrors = (w) => w.errors.filter((e) => e.startsWith('integrity:')).length;
    // (d)
    const d = await completedTask('d');
    const first = result(d);
    check(first.status === 'success' && first.handoff === false, js(first));
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    kill(d);
    writeFileSync(join(f.state, 'workers.jsonl'), `${js({ ts: new Date().toISOString(), point: 'team-worker', name: `${d.team}/worker-1`, team: d.team, result: 'integrity', class: 'integrity', git_change: 'added hooks/pre-commit', launcher_exit: 143 })}\n`, { flag: 'a' });
    markBaselineChecked(d.baseline);
    const second = result(d);
    check(second.status === 'failed' && second.verdict_status === 'failed' && second.handoff === true && integrityErrors(second) === 1, js(second));
    const saved = f.task(d.id);
    check(saved.killed && saved.verdict.status === 'failed' && saved.verdict.handoff === true && integrityErrors(saved.verdict) === 1, js(saved));
    const verdictTs = saved.verdict_ts;
    const third = result(d);
    check(third.status === 'failed' && integrityErrors(third) === 1 && f.task(d.id).verdict_ts === verdictTs, js(third));
    unlinkSync(hook);
    // a clean success killed afterwards: the human decision stays the printed status, the saved verdict is visible next to it
    const e = await completedTask('e');
    check(result(e).status === 'success', 'the clean success');
    kill(e);
    const killed = result(e);
    check(killed.status === 'killed' && killed.verdict_status === 'success' && f.task(e.id).verdict.status === 'success', js(killed));
  });

  it('(T12) start: the task file has start_pid and start_pid_starttime consistent with /proc, and after _start ends also omc_started_at', async () => {
    const f = fixture();
    const stop = join(f.dir, 'stop-t12');
    const r = await f.start(['Test start_pid'], undefined, { FAKE_TEAM_STOP: stop, FAKE_TEAM_WAIT_MS: '20000' });
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}`);
    check(await waitFor(() => Number.isInteger((f.task(r.id) || {}).start_pid) && (f.task(r.id) || {}).omc_started_at, 15000), `start_pid/omc_started_at: ${js(f.task(r.id))}`);
    const z = f.task(r.id);
    check(z.start_pid_starttime === startTimeOf(z.start_pid), `start_pid_starttime: ${js({ w: z.start_pid_starttime, real: startTimeOf(z.start_pid) })}`);
    check(alive(z.start_pid), `the _start process dead before the stop: ${z.start_pid}`);
    writeFileSync(stop, 'x\n'); // the end of the fake provider-team; _start records start_exit_code
    check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0, 20000), `start_exit_code: ${js(f.task(r.id))}`);
  }, 60000);

  it('without a profile, and from a provider session, nothing starts: start in a process with OMC_PROVIDER or a foreign ANTHROPIC_BASE_URL exits with code 2 and writes no task file; no profile: exit code 2', async () => {
    const f = fixture();
    const a = await f.start(['Test the refusal'], undefined, { OMC_PROVIDER: 'acme' });
    check(a.status === 2 && /does not start a team/.test(a.stderr), js({ s: a.status, e: a.stderr.slice(0, 200) }));
    const b = await f.start(['Test the refusal'], undefined, { ANTHROPIC_BASE_URL: 'https://llm.acme.example/anthropic' });
    check(b.status === 2 && /does not start a team/.test(b.stderr), js({ s: b.status, e: b.stderr.slice(0, 200) }));
    check(!existsSync(f.tasks) || readdirSync(f.tasks).length === 0, 'a task file exists after the refusal');
    const c = spawnSync(process.execPath, [TASK, 'list'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: f.home, OMC_PROVIDER_PROFILES_FILE: join(f.dir, 'no-such-profiles.jsonc') } });
    check(c.status === 2 && /no provider profiles file/.test(c.stderr), js({ s: c.status, e: c.stderr.slice(0, 200) }));
  });
  it('(R1) a profile whose roles do not include executor refuses to start a task with exit 2 before any file is written (with and without --model, an empty roles list, the OMC_PROVIDER_ROLES override); a role list that keeps executor starts', async () => {
    const f = fixture({ roles: ['debugger'] });
    const a = await f.start(['--model', 'acme-large[1m]', 'Test the executor gate']);
    check(a.status === 2 && /roles do not include executor/.test(a.stderr), js({ s: a.status, e: a.stderr.slice(0, 300) }));
    const b = await f.start(['Test the executor gate without a model']);
    check(b.status === 2 && /roles do not include executor/.test(b.stderr), js({ s: b.status, e: b.stderr.slice(0, 300) }));
    const c = await f.start(['Test the roles override'], undefined, { OMC_PROVIDER_ROLES: 'debugger' });
    check(c.status === 2 && /roles do not include executor/.test(c.stderr), js({ s: c.status, e: c.stderr.slice(0, 300) }));
    const d = fixture({ roles: [] });
    const e = await d.start(['Test an empty roles list']);
    check(e.status === 2 && /roles do not include executor/.test(e.stderr), js({ s: e.status, e: e.stderr.slice(0, 300) }));
    check(!existsSync(f.tasks) || readdirSync(f.tasks).length === 0, 'a task file exists after the refusals');
    check(f.rows('1:claude:executor').length === 0, 'provider-team called despite the refusal');
    const g = fixture({ roles: ['debugger', 'executor'] });
    const r = await g.start(['Test the executor role back']);
    check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
    check(await waitFor(() => (g.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(g.task(r.id))}`);
  });
  // ===== model of one task (start --model) =====

  it('(M1) start --model: the record keeps the model, _start passes OMC_PROVIDER_TASK_MODEL to provider-team, status shows the model field', async () => {
    const quota = await fakeQuotaServer([limit5h(89), limitWeek(34)]);
    try {
      const f = fixture({}, { quotaUrl: quota.url });
      const r = await f.start(['--model', 'acme-large[1m]', 'Test the task model']);
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(r.id))}`);
      const z = f.task(r.id);
      check(z.model === 'acme-large[1m]', `model field: ${js(z)}`);
      const team = f.rows('1:claude:executor');
      check(team.length === 1 && team[0].taskModel === 'acme-large[1m]', `team rows: ${js(team)}`);
      const st = f.run(['status', r.id], f.scenario({}));
      const out = JSON.parse(st.stdout);
      check(st.status === 0 && out.model === 'acme-large[1m]', js({ s: st.status, o: st.stdout.slice(0, 300), e: st.stderr.slice(0, 200) }));
      check(!st.stdout.includes(KEY), 'key in the status output');
    } finally { await quota.close(); }
  });

  it('(M2) start without --model: no model field in the record and no OMC_PROVIDER_TASK_MODEL for provider-team (as before the option)', async () => {
    const quota = await fakeQuotaServer([limit5h(89), limitWeek(34)]);
    try {
      const f = fixture({}, { quotaUrl: quota.url });
      const r = await f.start(['Test without a model']);
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(r.id))}`);
      const z = f.task(r.id);
      check(!('model' in z), `model field present: ${js(z)}`);
      const team = f.rows('1:claude:executor');
      check(team.length === 1 && team[0].taskModel === null, `team rows: ${js(team)}`);
    } finally { await quota.close(); }
  });

  it('(M3) start --model with a bad name: exit code 2 before any file is written; a bad model in the record: _start ends with start_exit_code 2 and no team', async () => {
    const f = fixture();
    const r = await f.start(['--model', 'a b;rm', 'Test the refusal']);
    check(r.status === 2 && /--model needs a model name/.test(r.stderr), js({ s: r.status, e: r.stderr.slice(0, 300) }));
    check(!existsSync(f.tasks) || readdirSync(f.tasks).length === 0, 'a task file exists after the refusal');
    const g = fixture();
    g.put('1234abcd', { id: '1234abcd', team: 'ptask-1234abcd-x', text: 'ptask-1234abcd x', cwd: g.cwd, model: 'bad model' });
    const r2 = g.run(['_start', '1234abcd'], g.scenario({}));
    check(r2.status === 0, `_start exit code ${r2.status}, err ${r2.stderr.slice(0, 300)}`);
    const z = g.task('1234abcd');
    check(z.start_exit_code === 2 && /task model in the record/.test(z.start_error || ''), js(z));
    check(g.rows('1:claude:executor').length === 0, 'provider-team called despite the bad model in the record');
  });
  it('(M4) an ambient OMC_PROVIDER_TASK_MODEL without --model does not reach provider-team: the team starts without the variable, no team-state model file, the record and status show no model', async () => {
    const quota = await fakeQuotaServer([limit5h(89), limitWeek(34)]);
    try {
      const f = fixture({}, { quotaUrl: quota.url });
      const r = await f.start(['Test the ambient model'], undefined, { OMC_PROVIDER_TASK_MODEL: 'ambient-model' });
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0), `start_exit_code: ${js(f.task(r.id))}`);
      const z = f.task(r.id);
      check(!('model' in z), `model field present: ${js(z)}`);
      const team = f.rows('1:claude:executor');
      check(team.length === 1 && team[0].taskModel === null, `team rows: ${js(team)}`);
      const teamDir = await teamDirOf(f);
      check(!existsSync(join(teamDir, z.team, 'provider-task-model.json')), 'a team-state model file exists without a task model');
      const st = f.run(['status', r.id], f.scenario({}));
      check(st.status === 0 && JSON.parse(st.stdout).model === null, `status: ${js({ s: st.status, o: st.stdout.slice(0, 300) })}`);
    } finally { await quota.close(); }
  });

  // Round r10 findings: a foreign team can claim the predicted name in the allocation window of start (the
  // free-name lookup runs before the team is actually allocated). The task text of the state (config.json)
  // decides which directory belongs to this task, and no shutdown by a foreign name removes the occupant.
  it('(R2) a foreign occupant of the predicted team name: the record learns the suffixed state of this task (the task text of the state decides), reject targets the suffixed team and the occupant survives; a predicted state without a readable task text loses to the suffixed state of this task; a reject before our state exists records the decision without shutting the occupant down; a cancelled start without a state of this task removes nothing', async () => {
    // (a) both directories exist: the readable foreign config disproves the predicted name, the record and the reject target the suffixed team
    const f = fixture();
    const teamDir = await teamDirOf(f);
    mkdirSync(teamDir, { recursive: true });
    const stop = join(f.dir, 'team-stop-r2a');
    const text = 'Test a foreign occupant of the predicted name';
    const r = await f.start([text], undefined, { FAKE_TEAM_DIR: teamDir, FAKE_TEAM_NAME: '2', FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_STOP: stop, FAKE_TEAM_WAIT_MS: '30000', OMC_PROVIDER_TASK_POLL_MS: '30000', OMC_FAKE_TEAM_DIR: teamDir });
    try {
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}, err ${r.stderr.slice(0, 200)}`);
      check(await waitFor(() => f.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start: ${js(f.rows())}`);
      const predicted = slugLocal(`ptask-${r.id} ${text}`);
      const late = `ptask-${r.id}-2`;
      check(predicted !== late, `names: ${js({ predicted, late })}`);
      mkdirSync(join(teamDir, predicted), { recursive: true });
      writeFileSync(join(teamDir, predicted, 'config.json'), js({ name: predicted, task: 'a foreign team with its own task text' }));
      writeFileSync(stop, '');
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0, 30000), `start_exit_code: ${js(f.task(r.id))}`);
      check(f.task(r.id).team === late, `the record kept the predicted name (the foreign config was not overruled): ${js(f.task(r.id))}`);
      const rej = f.run(['reject', r.id], f.scenario({}), { OMC_FAKE_TEAM_DIR: teamDir });
      check(rej.status === 0 && f.task(r.id).cleaned, `reject: ${js({ s: rej.status, z: f.task(r.id), c: f.shutdowns() })}`);
      check(f.shutdowns().length === 1 && js(f.shutdowns()[0].argv) === js(['team', 'shutdown', late, '--force']), `the reject shutdown: ${js(f.shutdowns())}`);
      check(existsSync(join(teamDir, predicted)), 'the foreign occupant did not survive the reject');
      check(JSON.parse(f.run(['status', r.id], f.scenario({})).stdout).status === 'rejected', 'status rejected');
    } finally { try { unlinkSync(stop); } catch { /* already absent */ } }
    // (b) the predicted directory exists but its config does not decide (broken JSON) while a suffixed state of this task exists: the unknown
    // ownership does not select the predicted name, the record and the reject target the suffixed state and the undecided directory survives
    const g = fixture();
    const teamDirB = await teamDirOf(g);
    mkdirSync(teamDirB, { recursive: true });
    const stopB = join(g.dir, 'team-stop-r2b');
    const textB = 'Test an unreadable config of the predicted name';
    const rb = await g.start([textB], undefined, { FAKE_TEAM_DIR: teamDirB, FAKE_TEAM_NAME: '2', FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_STOP: stopB, FAKE_TEAM_WAIT_MS: '30000', FAKE_TEAM_HOLD_MS: '5000', OMC_PROVIDER_TASK_POLL_MS: '30000', OMC_FAKE_TEAM_DIR: teamDirB });
    try {
      check(rb.status === 0 && /^[0-9a-f]{8}$/.test(rb.id), `start b: ${js(rb.stdout.slice(0, 200))}`);
      check(await waitFor(() => g.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start b: ${js(g.rows())}`);
      const predictedB = slugLocal(`ptask-${rb.id} ${textB}`);
      const lateB = `ptask-${rb.id}-2`;
      mkdirSync(join(teamDirB, predictedB), { recursive: true });
      writeFileSync(join(teamDirB, predictedB, 'config.json'), '{broken');
      writeFileSync(stopB, '');
      // the undecided predicted directory does not end the name poll: the poll corrects the record while provider-team still runs
      check(await waitFor(() => (g.task(rb.id) || {}).team === lateB, 3500), `the name poll ended on the undecided predicted name: ${js(g.task(rb.id))}`);
      check(g.task(rb.id).start_exit_code === undefined, `the correction came only from the final write: ${js(g.task(rb.id))}`);
      check(await waitFor(() => (g.task(rb.id) || {}).start_exit_code === 0, 30000), `start_exit_code b: ${js(g.task(rb.id))}`);
      check(g.task(rb.id).team === lateB, `the record selected the undecided predicted name: ${js(g.task(rb.id))}`);
      const rejb = g.run(['reject', rb.id], g.scenario({}), { OMC_FAKE_TEAM_DIR: teamDirB });
      check(rejb.status === 0 && g.shutdowns().length === 1 && js(g.shutdowns()[0].argv) === js(['team', 'shutdown', lateB, '--force']), `reject b: ${js({ s: rejb.status, c: g.shutdowns() })}`);
      check(existsSync(join(teamDirB, predictedB)), 'the undecided predicted directory was removed b');
    } finally { try { unlinkSync(stopB); } catch { /* already absent */ } }
    // (c) the reject runs while only the foreign base exists: the decision is recorded, nothing is shut down by the foreign name, and the launcher removes the suffixed team afterwards
    const h = fixture();
    const teamDirC = await teamDirOf(h);
    mkdirSync(teamDirC, { recursive: true });
    const stopC = join(h.dir, 'team-stop-r2c');
    const textC = 'Test a reject before the state of this task';
    const rc = await h.start([textC], undefined, { FAKE_TEAM_DIR: teamDirC, FAKE_TEAM_NAME: '2', FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_STOP: stopC, FAKE_TEAM_WAIT_MS: '30000', OMC_PROVIDER_TASK_POLL_MS: '30000', OMC_FAKE_TEAM_DIR: teamDirC });
    try {
      check(rc.status === 0 && /^[0-9a-f]{8}$/.test(rc.id), `start c: ${js(rc.stdout.slice(0, 200))}`);
      check(await waitFor(() => h.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start c: ${js(h.rows())}`);
      const predictedC = slugLocal(`ptask-${rc.id} ${textC}`);
      const lateC = `ptask-${rc.id}-2`;
      mkdirSync(join(teamDirC, predictedC), { recursive: true });
      writeFileSync(join(teamDirC, predictedC, 'config.json'), js({ name: predictedC, task: 'a foreign team with its own task text' }));
      const rejc = h.run(['reject', rc.id], h.scenario({}));
      const outc = rejc.stdout ? JSON.parse(rejc.stdout) : {};
      check(rejc.status === 1 && outc.shutdown && outc.shutdown.outcome === 'skipped', `the reject on a foreign name: ${js({ s: rejc.status, o: rejc.stdout.slice(0, 300), e: rejc.stderr.slice(0, 200) })}`);
      check(h.task(rc.id).rejected && h.shutdowns().length === 0, `the decision not recorded or the occupant shut down: ${js({ z: h.task(rc.id), c: h.shutdowns() })}`);
      check(existsSync(join(teamDirC, predictedC)), 'the foreign occupant was removed by the reject c');
      writeFileSync(stopC, '');
      check(await waitFor(() => h.shutdowns().some((x) => js(x.argv) === js(['team', 'shutdown', lateC, '--force'])), 30000), `the launcher did not remove the suffixed team: ${js(h.shutdowns())}`);
      // the cleaned stamp comes from the removal, start_error from the final write of the launcher: wait for the final write before reading start_error
      check(await waitFor(() => (h.task(rc.id) || {}).team === lateC && (h.task(rc.id) || {}).cleaned && (h.task(rc.id) || {}).start_exit_code === 0, 30000), `the record after the self-removal: ${js(h.task(rc.id))}`);
      check(h.task(rc.id).start_error === 'cancelled while the team was starting', js(h.task(rc.id)));
      check(existsSync(join(teamDirC, predictedC)), 'the foreign occupant removed after the self-removal');
    } finally { try { unlinkSync(stopC); } catch { /* already absent */ } }
    // (d) the task was cancelled while starting and no state of this task ever exists: the self-removal of the launcher does not shut the foreign name down
    const k = fixture();
    const teamDirD = await teamDirOf(k);
    mkdirSync(teamDirD, { recursive: true });
    const textD = 'Test a cancelled start with a foreign name';
    const rk = await k.start([textD], undefined, { FAKE_TEAM_HOLD_MS: '4000' });
    check(rk.status === 0 && /^[0-9a-f]{8}$/.test(rk.id), `start d: ${js(rk.stdout.slice(0, 200))}`);
    check(await waitFor(() => k.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start d: ${js(k.rows())}`);
    const predictedD = slugLocal(`ptask-${rk.id} ${textD}`);
    mkdirSync(join(teamDirD, predictedD), { recursive: true });
    writeFileSync(join(teamDirD, predictedD, 'config.json'), js({ name: predictedD, task: 'a foreign team with its own task text' }));
    k.put(rk.id, { ...k.task(rk.id), rejected: new Date().toISOString() });
    check(await waitFor(() => (k.task(rk.id) || {}).start_exit_code === 0, 30000), `start_exit_code d: ${js(k.task(rk.id))}`);
    check(k.shutdowns().length === 0, `the foreign occupant was shut down by the launcher: ${js(k.shutdowns())}`);
    check(existsSync(join(teamDirD, predictedD)), 'the foreign occupant removed d');
    check(k.task(rk.id).start_error === 'cancelled while the team was starting', js(k.task(rk.id)));
  }, 180000);
  it('(R3) reject on a record that an automatic sweep already cleaned (a saved verdict, no persisted rejection): the decision is recorded before the row, the row reports the persisted stamp, no shutdown runs, status shows rejected', () => {
    const f = fixture();
    f.put('aa555002', { id: 'aa555002', team: 'ptask-aa555002-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-aa555002 x', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z', cleaned: new Date().toISOString() });
    const r = f.run(['reject', 'aa555002'], f.scenario({}));
    check(r.status === 0, `reject exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
    const z = f.task('aa555002');
    const out = JSON.parse(r.stdout);
    check(typeof z.rejected === 'string' && !Number.isNaN(Date.parse(z.rejected)), `the decision not recorded: ${js(z)}`);
    check(out.rejected === z.rejected, `the row claims a stamp the record does not carry: ${js({ o: out, z })}`);
    check(f.shutdowns().length === 0, `a shutdown ran for a cleaned task: ${js(f.shutdowns())}`);
    check(JSON.parse(f.run(['status', 'aa555002'], f.scenario({})).stdout).status === 'rejected', 'status rejected after the late decision');
  });
  it('(R4) a tasks directory that cannot be enumerated is a failed sweep and a failed list (exit 1, a failed row, not an empty success); a missing directory stays an empty task set', () => {
    const f = fixture();
    mkdirSync(f.state, { recursive: true });
    writeFileSync(f.tasks, 'not a directory');
    const r = f.run(['sweep', '--tak'], f.scenario({}));
    check(r.status === 1, `sweep exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
    const out = JSON.parse(r.stdout);
    check(out.failed.length === 1 && out.failed[0].id === null && /not a directory/i.test(out.failed[0].detail), js(out));
    check(f.omcCalls().length === 0, `omc called despite the scan failure: ${js(f.omcCalls())}`);
    const rl = f.run(['list'], f.scenario({}));
    check(rl.status === 1 && /cannot be read/.test(rl.stderr), `list exit code ${rl.status}, err ${rl.stderr.slice(0, 300)}`);
    unlinkSync(f.tasks);
    const r2 = f.run(['sweep', '--tak'], f.scenario({}));
    const out2 = JSON.parse(r2.stdout);
    check(r2.status === 0 && out2.plan.length === 0 && out2.removed.length === 0 && out2.failed.length === 0, `sweep on a missing directory: ${js({ s: r2.status, o: out2, e: r2.stderr.slice(0, 200) })}`);
    const rl2 = f.run(['list'], f.scenario({}));
    check(rl2.status === 0 && JSON.parse(rl2.stdout).length === 0, `list on a missing directory: ${js({ s: rl2.status, o: rl2.stdout.slice(0, 200) })}`);
  });
  it('(R5) a recorded team whose state carries the task text of another team is never shut down: kill refuses before the killed stamp (exit 1, no shutdown), sweep keeps the candidate as wrong_team_target in the dry run and with --tak alike (exit 5, no shutdown)', async () => {
    const f = fixture();
    f.put('aa555004', { id: 'aa555004', team: 'ptask-aa555004-x', start: '2026-11-14T11:00:00.000Z', cwd: f.cwd });
    const teamDir = await teamDirOf(f);
    mkdirSync(join(teamDir, 'ptask-aa555004-x'), { recursive: true });
    writeFileSync(join(teamDir, 'ptask-aa555004-x', 'config.json'), js({ name: 'ptask-aa555004-x', task: 'a foreign team with its own task text' }));
    const rk = f.run(['kill', 'aa555004'], f.scenario({}));
    check(rk.status === 1 && /carries the task text of another task/.test(rk.stderr), `kill exit code ${rk.status}, err ${rk.stderr.slice(0, 300)}`);
    check(!('killed' in f.task('aa555004')), `killed written despite the refusal: ${js(f.task('aa555004'))}`);
    check(f.shutdowns().length === 0, `shutdown with a foreign name: ${js(f.shutdowns())}`);
    f.put('aa555005', { id: 'aa555005', team: 'ptask-aa555005-x', start: new Date(Date.now() - 31 * 3600_000).toISOString(), cwd: f.cwd, text: 'x', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: new Date(Date.now() - 30 * 3600_000).toISOString() });
    mkdirSync(join(teamDir, 'ptask-aa555005-x'), { recursive: true });
    writeFileSync(join(teamDir, 'ptask-aa555005-x', 'config.json'), js({ name: 'ptask-aa555005-x', task: 'a foreign team with its own task text', lifecycle_state: 'stopped' }));
    const rs = f.run(['sweep', '--tak', '--age-h', '1'], f.scenario({}));
    const outs = JSON.parse(rs.stdout);
    check(rs.status === 5 && outs.failed.length === 0 && outs.removed.length === 0 && outs.plan.some((x) => x.id === 'aa555005' && x.action === 'kept' && x.reason === 'wrong_team_target' && /carries the task text of another task/.test(x.detail)), `sweep: ${js({ s: rs.status, o: outs, e: rs.stderr.slice(0, 200) })}`);
    const rd = f.run(['sweep', '--age-h', '1'], f.scenario({}));
    check(rd.status === 5 && JSON.parse(rd.stdout).plan.some((x) => x.id === 'aa555005' && x.action === 'kept' && x.reason === 'wrong_team_target'), `the dry run decides like --tak: ${js({ s: rd.status, o: rd.stdout.slice(0, 300) })}`);
    check(f.shutdowns().every((x) => x.argv[2] !== 'ptask-aa555005-x'), `the foreign team shut down by the sweep: ${js(f.shutdowns())}`);
    check(typeof f.task('aa555005').cleaned !== 'string', `cleaned stamped on a skipped removal: ${js(f.task('aa555005'))}`);
  });
  // Review round 11: the ownership of a team state is read as the team runtime reads it (readTeamConfig recovers a
  // manifest-only state with its task text), and an unknown ownership neither selects nor shuts down the predicted name
  // while a state of this task exists under another name.
  it('(R6) a manifest-only foreign occupant of the predicted name is decided by the task text of manifest.json: the record learns the suffixed state, reject targets it and the occupant survives, kill refuses the occupant; an undecided predicted state with a suffixed state of this task is never shut down by the predicted name, while an undecided predicted state alone still is', async () => {
    // (a) the launcher: a foreign team claims the predicted name with a manifest only (config.json not written)
    const f = fixture();
    const teamDir = await teamDirOf(f);
    mkdirSync(teamDir, { recursive: true });
    const stop = join(f.dir, 'team-stop-r6a');
    const text = 'Test a manifest-only foreign occupant';
    const r = await f.start([text], undefined, { FAKE_TEAM_DIR: teamDir, FAKE_TEAM_NAME: '2', FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_STOP: stop, FAKE_TEAM_WAIT_MS: '30000', OMC_PROVIDER_TASK_POLL_MS: '30000', OMC_FAKE_TEAM_DIR: teamDir });
    try {
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}, err ${r.stderr.slice(0, 200)}`);
      check(await waitFor(() => f.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start: ${js(f.rows())}`);
      const predicted = slugLocal(`ptask-${r.id} ${text}`);
      const late = `ptask-${r.id}-2`;
      mkdirSync(join(teamDir, predicted), { recursive: true });
      writeFileSync(join(teamDir, predicted, 'manifest.json'), js({ schema_version: 2, name: predicted, task: 'a foreign team with its own task text', workers: [] }));
      writeFileSync(stop, '');
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0, 30000), `start_exit_code: ${js(f.task(r.id))}`);
      check(f.task(r.id).team === late, `the record kept the predicted name of a manifest-only foreign team: ${js(f.task(r.id))}`);
      const rej = f.run(['reject', r.id], f.scenario({}), { OMC_FAKE_TEAM_DIR: teamDir });
      check(rej.status === 0 && f.shutdowns().length === 1 && js(f.shutdowns()[0].argv) === js(['team', 'shutdown', late, '--force']), `the reject shutdown: ${js({ s: rej.status, c: f.shutdowns() })}`);
      check(existsSync(join(teamDir, predicted)), 'the manifest-only foreign occupant did not survive the reject');
    } finally { try { unlinkSync(stop); } catch { /* already absent */ } }
    // (b) a record that still carries the predicted name of a manifest-only foreign team: kill refuses before the killed stamp
    const g = fixture();
    const teamDirB = await teamDirOf(g);
    g.put('aa666001', { id: 'aa666001', team: 'ptask-aa666001-x', start: '2026-11-14T11:00:00.000Z', cwd: g.cwd, text: 'ptask-aa666001 x' });
    mkdirSync(join(teamDirB, 'ptask-aa666001-x'), { recursive: true });
    writeFileSync(join(teamDirB, 'ptask-aa666001-x', 'manifest.json'), js({ schema_version: 2, name: 'ptask-aa666001-x', task: 'a foreign team with its own task text', workers: [] }));
    const rk = g.run(['kill', 'aa666001'], g.scenario({}));
    check(rk.status === 1 && /carries the task text of another task/.test(rk.stderr), `kill exit code ${rk.status}, err ${rk.stderr.slice(0, 300)}`);
    check(!('killed' in g.task('aa666001')) && g.shutdowns().length === 0, `kill on a manifest-only foreign team: ${js({ z: g.task('aa666001'), c: g.shutdowns() })}`);
    // a manifest that carries this task text decides for this task: kill shuts the team down
    writeFileSync(join(teamDirB, 'ptask-aa666001-x', 'manifest.json'), js({ schema_version: 2, name: 'ptask-aa666001-x', task: 'ptask-aa666001 x', workers: [] }));
    const rk2 = g.run(['kill', 'aa666001'], g.scenario({}));
    check(rk2.status === 0 && g.shutdowns().length === 1 && js(g.shutdowns()[0].argv) === js(['team', 'shutdown', 'ptask-aa666001-x', '--force']), `kill of an own manifest-only team: ${js({ s: rk2.status, c: g.shutdowns(), e: rk2.stderr.slice(0, 200) })}`);
    // (c) the predicted state does not decide (no state file yet) and a suffixed state of this task exists: kill, reject and sweep refuse the predicted name
    const h = fixture();
    const teamDirC = await teamDirOf(h);
    const textC = 'ptask-aa666002 Test an undecided predicted state';
    const predictedC = slugLocal(textC);
    h.put('aa666002', { id: 'aa666002', team: predictedC, start: new Date(Date.now() - 31 * 3600_000).toISOString(), cwd: h.cwd, text: textC, verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: new Date(Date.now() - 30 * 3600_000).toISOString() });
    mkdirSync(join(teamDirC, predictedC), { recursive: true });
    mkdirSync(join(teamDirC, 'ptask-aa666002-2'), { recursive: true });
    const extraC = { OMC_FAKE_TEAM_DIR: teamDirC };
    const rkc = h.run(['kill', 'aa666002'], h.scenario({}), extraC);
    check(rkc.status === 1 && /the state of this task is ptask-aa666002-2/.test(rkc.stderr), `kill on an undecided predicted name: ${js({ s: rkc.status, e: rkc.stderr.slice(0, 300) })}`);
    check(!('killed' in h.task('aa666002')) && h.shutdowns().length === 0, `kill wrote or shut down: ${js({ z: h.task('aa666002'), c: h.shutdowns() })}`);
    const rjc = h.run(['reject', 'aa666002'], h.scenario({}), extraC);
    const outc = rjc.stdout ? JSON.parse(rjc.stdout) : {};
    check(rjc.status === 1 && outc.shutdown && outc.shutdown.outcome === 'skipped' && typeof h.task('aa666002').rejected === 'string' && h.shutdowns().length === 0, `reject on an undecided predicted name: ${js({ s: rjc.status, o: outc, c: h.shutdowns() })}`);
    const rsc = h.run(['sweep', '--tak', '--age-h', '1'], h.scenario({}), extraC);
    const outs = JSON.parse(rsc.stdout);
    check(rsc.status === 5 && outs.failed.length === 0 && outs.plan.some((x) => x.id === 'aa666002' && x.action === 'kept' && x.reason === 'wrong_team_target' && /the state of this task is/.test(x.detail)) && h.shutdowns().length === 0, `sweep on an undecided predicted name: ${js({ s: rsc.status, o: outs, c: h.shutdowns() })}`);
    check(existsSync(join(teamDirC, predictedC)) && existsSync(join(teamDirC, 'ptask-aa666002-2')), 'a state removed');
    // without a state of this task under another name the undecided predicted name is still the target (a team that is still starting)
    const k = fixture();
    const teamDirD = await teamDirOf(k);
    const textD = 'ptask-aa666003 Test an undecided predicted state alone';
    const predictedD = slugLocal(textD);
    k.put('aa666003', { id: 'aa666003', team: predictedD, start: '2026-11-14T11:00:00.000Z', cwd: k.cwd, text: textD });
    mkdirSync(join(teamDirD, predictedD), { recursive: true });
    const rkd = k.run(['kill', 'aa666003'], k.scenario({}));
    check(rkd.status === 0 && k.shutdowns().length === 1 && js(k.shutdowns()[0].argv) === js(['team', 'shutdown', predictedD, '--force']), `kill of an undecided predicted name alone: ${js({ s: rkd.status, c: k.shutdowns(), e: rkd.stderr.slice(0, 200) })}`);
  }, 120000);
  // Review round 11: on a system without /proc (macOS) start records start_pid_starttime null, so a finished launcher
  // must not stay alive through its bare pid. The record is the one such a start writes (as the missing-task cases with
  // a null start time do); a live peer process plays the unrelated process that reuses the pid.
  it('(R7) a launcher that wrote its end into the record is not alive when no start time was recorded and another process holds its pid: sweep removes the finished task (start_exit_code, or the start_error of a launcher cancelled before the start); a launcher without its end still keeps the task by the bare pid', async () => {
    const f = fixture();
    const peer = livePeer();
    try {
      check(alive(peer.pid), 'the peer is not alive');
      const done = { start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z', start_pid: peer.pid, start_pid_starttime: null };
      f.put('aa777001', { id: 'aa777001', team: 'ptask-aa777001-x', text: 'x', ...done, start_exit_code: 0, start_error: null });
      f.put('aa777002', { id: 'aa777002', team: 'ptask-aa777002-y', text: 'y', ...done, rejected: '2026-01-01T02:00:00.000Z', start_error: 'cancelled before the team was started' });
      f.put('aa777003', { id: 'aa777003', team: 'ptask-aa777003-z', text: 'z', ...done });
      const r = f.run(['sweep', '--tak'], f.scenario({}));
      const out = JSON.parse(r.stdout);
      const removed = out.removed.map((x) => x.id).sort();
      check(js(removed) === js(['aa777001', 'aa777002']), `the finished launchers kept the tasks: ${js({ s: r.status, o: out, e: r.stderr.slice(0, 300) })}`);
      check((out.plan.find((p) => p.id === 'aa777003') || {}).reason === 'launcher_alive' && r.status === 5, `a launcher without its end: ${js({ s: r.status, o: out })}`);
      check(typeof f.task('aa777001').cleaned === 'string' && typeof f.task('aa777002').cleaned === 'string' && typeof f.task('aa777003').cleaned !== 'string', js([f.task('aa777001'), f.task('aa777002'), f.task('aa777003')]));
    } finally {
      try { peer.kill('SIGKILL'); } catch { /* already gone */ }
      await waitProcessGone(peer.pid);
    }
  });
  // Review round 11: one record whose task file lock stays held over the limit must not end the opportunistic sweep
  // (every later task would be skipped on every status/result/list) nor the list.
  it('(R8) a record whose task file lock is held over the limit: the opportunistic sweep reports it and still removes the later rejected task, list prints every row with the failed one marked and exits 1', async () => {
    const f = fixture();
    const peer = livePeer();
    try {
      f.put('eeee1001', { id: 'eeee1001', team: 'ptask-eeee1001-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'x', rejected: '2026-01-01T03:00:00.000Z' });
      writeFileSync(join(f.tasks, 'eeee1001.json.lock'), js({ pid: peer.pid, ts: Date.now() }));
      f.put('eeee1002', { id: 'eeee1002', team: 'ptask-eeee1002-gone', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'y', rejected: '2026-01-01T03:00:00.000Z' });
      const extra = { OMC_PROVIDER_TASK_LOCK_LIMIT_MS: '300' };
      const s = f.run(['status', 'eeee1002'], f.scenario({}), extra);
      check(s.status === 0 && JSON.parse(s.stdout).status === 'rejected', `status: ${js({ s: s.status, o: s.stdout.slice(0, 200), e: s.stderr.slice(0, 200) })}`);
      const sweepLog = () => { try { return readFileSync(join(f.tasks, 'sweep.log'), 'utf8'); } catch { return ''; } };
      check(await waitFor(() => /auto cleanup of eeee1002: removed ptask-eeee1002-gone/.test(sweepLog()), 10000), `the later task was not removed: ${js({ z: f.task('eeee1002'), log: sweepLog().slice(-500) })}`);
      check(typeof f.task('eeee1002').cleaned === 'string' && /auto cleanup of eeee1001: failed \(.*lock/.test(sweepLog()), `sweep log: ${sweepLog().slice(-500)}`);
      check(f.shutdowns().length === 1 && js(f.shutdowns()[0].argv) === js(['team', 'shutdown', 'ptask-eeee1002-gone', '--force']), js(f.shutdowns()));
      const l = f.run(['list'], f.scenario({}), extra);
      let rows = null;
      try { rows = JSON.parse(l.stdout); } catch { rows = null; }
      check(l.status === 1 && Array.isArray(rows) && rows.length === 2, `list: ${js({ s: l.status, o: l.stdout.slice(0, 300), e: l.stderr.slice(0, 300) })}`);
      check(rows[0].id === 'eeee1001' && rows[0].status === 'unknown' && /lock/.test(rows[0].error || '') && rows[1].id === 'eeee1002' && rows[1].status === 'rejected', js(rows));
    } finally {
      try { peer.kill('SIGKILL'); } catch { /* already gone */ }
      await waitProcessGone(peer.pid);
    }
  });
  // Review round 12: a verdict that waits for the leader must not be taken for a cancellation or for a permission to clean up.
  // The verdicts below are produced by the real evaluator (lib/task-result.cjs), not assembled by hand: the evaluator gives
  // a dead worker the status worker_dead with a null cause, and a blocked task any cause or none.
  const evaluate = (input) => require(RESULT_MODULE).evaluateResult(input, { now: Date.parse('2026-01-02T00:00:00.000Z') });
  const inProgress = { id: 't-1', status: 'in_progress', owner: 'w-1' };
  const completed = (result) => ({ id: 't-1', status: 'completed', owner: 'w-1', result });
  const VERDICT_CASES = [
    { name: 'blocked_worker', input: { task: inProgress, workerStatus: { state: 'blocked', reason: 'waits for a call' }, taskFile: {} }, status: 'blocked', cause: null, waits: true },
    { name: 'blocked_task', input: { task: { id: 't-1', status: 'blocked', owner: 'w-1', result: 'NEED: a choice' }, taskFile: {} }, status: 'blocked', cause: null, waits: true },
    { name: 'blocked_need_failed', input: { task: { id: 't-1', status: 'failed', owner: 'w-1', error: 'NEED: a choice' }, taskFile: {} }, status: 'blocked', cause: 'needs_decision', waits: true },
    { name: 'blocked_need_completed', input: { task: completed('NEED: a choice'), taskFile: {} }, status: 'blocked', cause: 'needs_decision', waits: true },
    { name: 'blocked_declared_cause', input: { task: completed('Summary: stuck\nStatus: blocked\nCause: no_access'), taskFile: {} }, status: 'blocked', cause: 'no_access', waits: true },
    { name: 'worker_dead_status', input: { task: inProgress, workerStatus: { state: 'failed' }, taskFile: {} }, status: 'worker_dead', cause: null, waits: true },
    { name: 'worker_dead_heartbeat', input: { task: inProgress, heartbeat: { alive: false }, taskFile: {} }, status: 'worker_dead', cause: null, waits: true },
    { name: 'unknown_declared_cause_worker_dead', input: { task: completed('Summary: lost\nStatus: failed\nCause: worker_dead'), taskFile: {} }, status: 'unknown', cause: null, waits: false },
    { name: 'failed_error', input: { task: { id: 't-1', status: 'failed', owner: 'w-1', error: 'boom' }, taskFile: {} }, status: 'failed', cause: 'boom', waits: false },
    { name: 'failed_no_error', input: { task: { id: 't-1', status: 'failed', owner: 'w-1' }, taskFile: {} }, status: 'failed', cause: null, waits: false },
    { name: 'failed_empty_response', input: { task: completed(''), taskFile: {} }, status: 'failed', cause: 'empty_response', waits: false },
    { name: 'success', input: { task: completed('Summary: done\nStatus: success'), taskFile: {} }, status: 'success', cause: null, waits: false },
    { name: 'partial_success', input: { task: completed('Summary: half\nStatus: partial_success'), taskFile: {} }, status: 'partial_success', cause: null, waits: false },
    { name: 'capped', input: { task: completed('Summary: cap\nStatus: capped'), taskFile: {} }, status: 'capped', cause: null, waits: false },
    { name: 'budget_stopped', input: { task: completed('Summary: out\nStatus: budget_stopped'), taskFile: {} }, status: 'budget_stopped', cause: null, waits: false },
    { name: 'unknown_invalid_claim', input: { task: completed('free text without a key'), taskFile: {} }, status: 'unknown', cause: null, waits: false },
    { name: 'start_failed_environment', input: { task: null, taskFile: { start_exit_code: 1 } }, status: 'start_failed', cause: 'environment', waits: false },
    { name: 'start_failed_quota', input: { task: null, taskFile: { start_exit_code: 4 } }, status: 'start_failed', cause: 'quota', waits: false },
  ];
  const verdictOfCase = (c) => {
    const v = evaluate(c.input);
    check(v.status === c.status && v.cause === c.cause, `the evaluator changed the verdict of ${c.name}: ${js(v)}`);
    return v;
  };
  it('(R9) sweep and the opportunistic sweep keep every verdict of the real evaluator that waits for the leader (blocked with any cause, worker_dead) and clean every other one; only a rejection after such a verdict is the leader decision that cleans, a kill alone keeps it', async () => {
    const f = fixture();
    const ids = new Map();
    VERDICT_CASES.forEach((c, i) => {
      const id = `bb90${String(i).padStart(4, '0')}`;
      ids.set(c.name, id);
      f.put(id, { id, team: `ptask-${id}-m`, start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: c.name, verdict: verdictOfCase(c), verdict_ts: '2026-01-01T01:00:00.000Z' });
    });
    const dead = verdictOfCase(VERDICT_CASES.find((c) => c.name === 'worker_dead_status'));
    const blocked = verdictOfCase(VERDICT_CASES.find((c) => c.name === 'blocked_worker'));
    const hexKill = 'bb91a001';
    const hexRej = 'bb91a002';
    f.put(hexKill, { id: hexKill, team: `ptask-${hexKill}-m`, start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'k', killed: '2026-01-01T02:00:00.000Z', verdict: blocked, verdict_ts: '2026-01-01T01:00:00.000Z' });
    f.put(hexRej, { id: hexRej, team: `ptask-${hexRej}-m`, start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'r', rejected: '2026-01-01T02:00:00.000Z', verdict: dead, verdict_ts: '2026-01-01T01:00:00.000Z' });
    const r = f.run(['sweep', '--tak'], f.scenario({}));
    const out = JSON.parse(r.stdout);
    const removed = out.removed.map((x) => x.id).sort();
    const expectRemoved = [...VERDICT_CASES.filter((c) => !c.waits).map((c) => ids.get(c.name)), hexRej].sort();
    check(js(removed) === js(expectRemoved), `removed ${js(removed)} expected ${js(expectRemoved)}: ${js({ s: r.status, plan: out.plan })}`);
    for (const c of VERDICT_CASES.filter((x) => x.waits)) {
      const row = out.plan.find((p) => p.id === ids.get(c.name));
      check(row && row.action === 'kept' && row.reason === 'waiting_for_leader', `${c.name}: ${js(row)}`);
      check(!f.task(ids.get(c.name)).cleaned, `${c.name} was stamped cleaned`);
    }
    const killedRow = out.plan.find((p) => p.id === hexKill);
    check(killedRow && killedRow.reason === 'waiting_for_leader' && !f.task(hexKill).cleaned, `kill alone: ${js(killedRow)}`);
    check(r.status === 5, `sweep exit code ${r.status}`);
    check(f.shutdowns().length === expectRemoved.length && !f.shutdowns().some((x) => VERDICT_CASES.some((c) => c.waits && x.argv[2] === `ptask-${ids.get(c.name)}-m`)), js(f.shutdowns()));
    // the opportunistic sweep (a repository without worker branches is a leader event): the same split
    const g = fixture();
    const git = (args) => spawnSync('git', args, { cwd: g.cwd, encoding: 'utf8' });
    check(git(['init', '-q']).status === 0, 'git init failed');
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    writeFileSync(join(g.cwd, 'file.txt'), 'one\n');
    git(['add', 'file.txt']);
    git(['commit', '-q', '-m', 'base']);
    const pick = (name) => VERDICT_CASES.find((c) => c.name === name);
    const sample = [['worker_dead_status', 'cc900001'], ['blocked_worker', 'cc900002'], ['unknown_declared_cause_worker_dead', 'cc900003'], ['success', 'cc900004'], ['failed_error', 'cc900005']];
    for (const [name, id] of sample) g.put(id, { id, team: `ptask-${id}-m`, start: '2026-01-01T00:00:00.000Z', cwd: g.cwd, text: name, verdict: verdictOfCase(pick(name)), verdict_ts: '2026-01-01T01:00:00.000Z' });
    const st = g.run(['status', 'cc900004'], g.scenario({}));
    check(st.status === 0, `status exit code ${st.status}, err ${st.stderr.slice(0, 300)}`);
    const sweepLog = () => { try { return readFileSync(join(g.tasks, 'sweep.log'), 'utf8'); } catch { return ''; } };
    check(await waitFor(() => [3, 4, 5].every((n) => new RegExp(`auto cleanup of cc90000${n}: removed`).test(sweepLog())), 10000), `sweep log: ${sweepLog().slice(-600)}`);
    for (const id of ['cc900001', 'cc900002']) {
      check(new RegExp(`auto cleanup of ${id}: kept \\(waiting_for_leader\\)`).test(sweepLog()) && !g.task(id).cleaned, `${id}: ${sweepLog().slice(-600)}`);
    }
    check(g.shutdowns().length === 3 && g.shutdowns().every((x) => /cc90000[345]/.test(x.argv[2])), js(g.shutdowns()));
  }, 120000);
  // The launcher after provider-team ended: only killed, rejected or a start_failed verdict take the started team away.
  const startedTeam = async (f, text, writeVerdict) => {
    const teamDir = await teamDirOf(f);
    mkdirSync(teamDir, { recursive: true });
    const stop = join(f.dir, 'team-stop');
    const r = await f.start([text], undefined, { FAKE_TEAM_DIR: teamDir, FAKE_TEAM_NAME: 'slug', FAKE_TEAM_STOP: stop, FAKE_TEAM_WAIT_MS: '30000', OMC_FAKE_TEAM_DIR: teamDir });
    try {
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}, err ${r.stderr.slice(0, 200)}`);
      check(await waitFor(() => f.rows().some((x) => 'taskModel' in x), 15000), `the fake provider-team did not start: ${js(f.rows())}`);
      const team = slugLocal(`ptask-${r.id} ${text}`);
      check(await waitFor(() => existsSync(join(teamDir, team)), 10000), 'the team state does not exist');
      writeVerdict(r.id);
      writeFileSync(stop, '');
      check(await waitFor(() => (f.task(r.id) || {}).start_exit_code === 0, 20000), `the launcher did not end: ${js(f.task(r.id))}`);
      return { id: r.id, team, teamDir };
    } finally { try { unlinkSync(stop); } catch { /* already absent */ } }
  };
  const saveVerdict = (f, id, verdict) => {
    const p = join(f.tasks, `${id}.json`);
    const d = JSON.parse(readFileSync(p, 'utf8'));
    writeFileSync(p, js({ ...d, verdict, verdict_ts: new Date().toISOString() }));
  };
  it('(R10) a verdict of the real evaluator saved while provider-team starts does not take the started team away unless it ends the start (start_failed): blocked, worker_dead, failed and success keep the team, its state and the record unstamped; start_failed removes it', async () => {
    for (const name of ['blocked_worker', 'blocked_need_completed', 'worker_dead_status', 'worker_dead_heartbeat', 'unknown_declared_cause_worker_dead', 'failed_error', 'success']) {
      const f = fixture();
      const c = VERDICT_CASES.find((x) => x.name === name);
      const t = await startedTeam(f, `Test a verdict ${name} while starting`, (id) => saveVerdict(f, id, verdictOfCase(c)));
      const z = f.task(t.id);
      check(f.shutdowns().length === 0 && existsSync(join(t.teamDir, t.team)), `${name}: the started team was shut down: ${js({ c: f.shutdowns(), z })}`);
      check(!z.cleaned && !z.start_error && z.verdict && z.verdict.status === c.status, `${name}: ${js(z)}`);
    }
    const f = fixture();
    const c = VERDICT_CASES.find((x) => x.name === 'start_failed_environment');
    const t = await startedTeam(f, 'Test a start_failed verdict while starting', (id) => saveVerdict(f, id, verdictOfCase(c)));
    check(await waitFor(() => f.shutdowns().length === 1, 20000) && js(f.shutdowns()[0].argv) === js(['team', 'shutdown', t.team, '--force']), `start_failed: ${js({ c: f.shutdowns(), z: f.task(t.id) })}`);
    check(f.task(t.id).start_error === 'cancelled while the team was starting', js(f.task(t.id)));
    // a kill that wrote its stamp while the team started is a cancellation as well, with a leader-pending verdict saved before it
    const g = fixture();
    const t2 = await startedTeam(g, 'Test a kill while starting', (id) => {
      const p = join(g.tasks, `${id}.json`);
      writeFileSync(p, js({ ...JSON.parse(readFileSync(p, 'utf8')), verdict: verdictOfCase(VERDICT_CASES.find((x) => x.name === 'blocked_worker')), verdict_ts: new Date().toISOString(), killed: new Date().toISOString() }));
    });
    check(await waitFor(() => g.shutdowns().length === 1, 20000) && js(g.shutdowns()[0].argv) === js(['team', 'shutdown', t2.team, '--force']), `kill: ${js({ c: g.shutdowns(), z: g.task(t2.id) })}`);
  }, 300000);
  it('(R11) result saves a blocked verdict while provider-team is still starting: the leader answer is awaited, the team state survives the end of the launcher and a sweep keeps it', async () => {
    const f = fixture();
    let id = null;
    const t = await startedTeam(f, 'Test a blocked result while starting', (taskId) => {
      id = taskId;
      const scenario = f.scenario({
        listTasks: { ok: true, data: { count: 1, tasks: [{ id: 'task-1', subject: `ptask-${taskId} Test a blocked result while starting`, status: 'in_progress', owner: 'worker-1' }] } },
        readTask: { 'task-1': { id: 'task-1', status: 'in_progress', owner: 'worker-1' } },
        workerStatus: { state: 'blocked', reason: 'waits for a decision' },
      });
      const rr = f.run(['result', taskId], scenario, { OMC_PROVIDER_TASK_RESULT_MODULE: RESULT_MODULE, OMC_PROVIDER_TASK_LOG_MODULE: LOG_MODULE });
      check(rr.status === 0 && JSON.parse(rr.stdout).status === 'blocked', `result: ${js({ s: rr.status, o: rr.stdout.slice(0, 300), e: rr.stderr.slice(0, 300) })}`);
    });
    const z = f.task(id);
    check(z.verdict && z.verdict.status === 'blocked' && !z.cleaned && f.shutdowns().length === 0 && existsSync(join(t.teamDir, t.team)), `blocked: ${js({ z, c: f.shutdowns() })}`);
    const aged = { ...f.task(id), verdict_ts: '2026-01-01T01:00:00.000Z' };
    f.put(id, aged);
    const sw = f.run(['sweep', '--tak', '--age-h', '1'], f.scenario({}));
    const row = JSON.parse(sw.stdout).plan.find((p) => p.id === id);
    check(row && row.reason === 'waiting_for_leader' && f.shutdowns().length === 0 && existsSync(join(t.teamDir, t.team)), `sweep: ${js({ s: sw.status, o: sw.stdout.slice(0, 400), c: f.shutdowns() })}`);
  }, 120000);
  // ===== cleanup of finished tasks (reject, sweep, opportunistic sweep) =====

  it('(C1) reject: rejected written before the shutdown, the exact shutdown argv, cleaned after exit 0, a second reject is a no-op, status shows rejected', () => {
    const f = fixture();
    f.put('aaa11111', { id: 'aaa11111', team: 'ptask-aaa11111-old', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-aaa11111 old', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z' });
    const r = f.run(['reject', 'aaa11111'], f.scenario({}));
    check(r.status === 0, `reject exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
    const z = f.task('aaa11111');
    check(typeof z.rejected === 'string' && !Number.isNaN(Date.parse(z.rejected)) && typeof z.cleaned === 'string', js(z));
    const out = JSON.parse(r.stdout);
    check(out.id === 'aaa11111' && out.cleaned === true && out.rejected === z.rejected, js(out));
    const sh = f.shutdowns();
    check(sh.length === 1 && js(sh[0].argv) === js(['team', 'shutdown', 'ptask-aaa11111-old', '--force']), `shutdowns: ${js(sh)}`);
    const r2 = f.run(['reject', 'aaa11111'], f.scenario({}));
    check(r2.status === 0 && f.shutdowns().length === 1 && JSON.parse(r2.stdout).rejected === z.rejected, js({ s: r2.status, o: r2.stdout, rows: f.rows() }));
    const st = f.run(['status', 'aaa11111'], f.scenario({}));
    check(st.status === 0 && JSON.parse(st.stdout).status === 'rejected', js({ s: st.status, o: st.stdout.slice(0, 300) }));
    const ls = f.run(['list'], f.scenario({}));
    check(JSON.parse(ls.stdout)[0].status === 'rejected', js(ls.stdout.slice(0, 300)));
  });

  it('(C2) reject of a preserved shutdown: exit code 5, rejected stays, no cleaned stamp; reject without an id and of a missing task: exit code 2', () => {
    const f = fixture();
    f.put('bbb22222', { id: 'bbb22222', team: 'ptask-bbb22222-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-bbb22222 x', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z' });
    const r = f.run(['reject', 'bbb22222'], f.scenario({ preserved: true }));
    check(r.status === 5, `reject exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
    const z = f.task('bbb22222');
    check(typeof z.rejected === 'string' && !z.cleaned, js(z));
    const out = JSON.parse(r.stdout);
    check(out.shutdown && out.shutdown.outcome === 'preserved' && /Team shutdown preserved/.test(out.shutdown.detail) && out.cleaned === false, js(out));
    const noId = f.run(['reject'], f.scenario({}));
    check(noId.status === 2 && /Usage/.test(noId.stderr), js({ s: noId.status, e: noId.stderr.slice(0, 200) }));
    const missing = f.run(['reject', 'cccc3333'], f.scenario({}));
    check(missing.status === 2 && /no task file/.test(missing.stderr), js({ s: missing.status, e: missing.stderr.slice(0, 200) }));
  });

  it('(C3) sweep without --tak: the plan names the candidate (would_remove) and the kept tasks with reasons, omc is not called, nothing is written; a verdict that waits for the leader gives exit code 5', () => {
    const f = fixture();
    f.put('aaa11111', { id: 'aaa11111', team: 'ptask-aaa11111-old', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'x', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z' });
    f.put('bbb22222', { id: 'bbb22222', team: 'ptask-bbb22222-blocked', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'y', verdict: { status: 'blocked', cause: 'needs_decision', handoff: true, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z' });
    f.put('ccc33333', { id: 'ccc33333', team: 'ptask-ccc33333-fresh', start: new Date().toISOString(), cwd: f.cwd, text: 'z', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: new Date().toISOString() });
    const r = f.run(['sweep'], f.scenario({}));
    check(r.status === 5, `sweep exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
    const out = JSON.parse(r.stdout);
    check(out.dry === true && out.age_h === 24, js(out));
    const rowOf = (id) => out.plan.find((p) => p.id === id);
    check(rowOf('aaa11111') && rowOf('aaa11111').action === 'would_remove', js(rowOf('aaa11111')));
    check(rowOf('bbb22222') && rowOf('bbb22222').action === 'kept' && rowOf('bbb22222').reason === 'waiting_for_leader', js(rowOf('bbb22222')));
    check(rowOf('ccc33333') && rowOf('ccc33333').action === 'kept' && rowOf('ccc33333').reason === 'below_age', js(rowOf('ccc33333')));
    check(f.omcCalls().length === 0, `omc called by the dry run: ${js(f.omcCalls())}`);
    check(!f.task('aaa11111').cleaned && !f.task('aaa11111').rejected, 'the dry run wrote to the task file');
    // without the blocked task the dry run ends with exit code 0
    const g = fixture();
    g.put('aaa11111', { id: 'aaa11111', team: 'ptask-aaa11111-old', start: '2026-01-01T00:00:00.000Z', cwd: g.cwd, text: 'x', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z' });
    g.put('ccc33333', { id: 'ccc33333', team: 'ptask-ccc33333-fresh', start: new Date().toISOString(), cwd: g.cwd, text: 'z', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: new Date().toISOString() });
    const r2 = g.run(['sweep'], g.scenario({}));
    check(r2.status === 0, `sweep exit code ${r2.status}, err ${r2.stderr.slice(0, 300)}`);
    const out2 = JSON.parse(r2.stdout);
    check(out2.plan.length === 2 && out2.plan.every((p) => p.action === 'would_remove' || (p.action === 'kept' && p.reason === 'below_age')), js(out2));
  });

  it('(C4) sweep --tak: the candidate is removed (shutdown argv, cleaned stamp, exit 0), a preserved shutdown gives exit code 5 and no stamp, waiting_for_leader is kept', () => {
    const f = fixture();
    f.put('aaa11111', { id: 'aaa11111', team: 'ptask-aaa11111-old', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'x', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z' });
    f.put('bbb22222', { id: 'bbb22222', team: 'ptask-bbb22222-blocked', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'y', verdict: { status: 'blocked', cause: 'needs_decision', handoff: true, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z' });
    const r = f.run(['sweep', '--tak'], f.scenario({}));
    check(r.status === 5, `sweep exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
    const out = JSON.parse(r.stdout);
    check(out.removed.length === 1 && out.removed[0].id === 'aaa11111', js(out));
    check(out.preserved.length === 0 && out.plan.length === 1 && out.plan[0].reason === 'waiting_for_leader', js(out));
    check(typeof f.task('aaa11111').cleaned === 'string' && !f.task('bbb22222').cleaned, js({ a: f.task('aaa11111').cleaned, b: f.task('bbb22222').cleaned }));
    const sh = f.shutdowns();
    check(sh.length === 1 && js(sh[0].argv) === js(['team', 'shutdown', 'ptask-aaa11111-old', '--force']), `shutdowns: ${js(sh)}`);
    const g = fixture();
    g.put('ddd44444', { id: 'ddd44444', team: 'ptask-ddd44444-stuck', start: '2026-01-01T00:00:00.000Z', cwd: g.cwd, text: 'w', killed: '2026-01-01T02:00:00.000Z', verdict: { status: 'failed', cause: 'environment', handoff: true, errors: [] }, verdict_ts: '2026-01-01T02:00:00.000Z' });
    const r2 = g.run(['sweep', '--tak'], g.scenario({ preserved: true }));
    check(r2.status === 5, `sweep exit code ${r2.status}, err ${r2.stderr.slice(0, 300)}`);
    const out2 = JSON.parse(r2.stdout);
    check(out2.removed.length === 0 && out2.preserved.length === 1 && out2.preserved[0].id === 'ddd44444', js(out2));
    check(!g.task('ddd44444').cleaned, 'a preserved shutdown stamped the record');
  });

  it('(C5) the sweep age threshold: a task ended 30 h ago is a candidate (default 24 h), 20 h is below_age; --age-h 12 turns the 20 h one into a candidate; --age-h 0 and an unknown flag are usage errors', () => {
    const f = fixture();
    const now = Date.now();
    f.put('aaa11111', { id: 'aaa11111', team: 'ptask-aaa11111-old', start: new Date(now - 31 * 3600_000).toISOString(), cwd: f.cwd, text: 'x', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: new Date(now - 30 * 3600_000).toISOString() });
    f.put('bbb22222', { id: 'bbb22222', team: 'ptask-bbb22222-new', start: new Date(now - 21 * 3600_000).toISOString(), cwd: f.cwd, text: 'y', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: new Date(now - 20 * 3600_000).toISOString() });
    const dry = JSON.parse(f.run(['sweep'], f.scenario({})).stdout);
    check(dry.plan.find((p) => p.id === 'aaa11111').action === 'would_remove', js(dry));
    check(dry.plan.find((p) => p.id === 'bbb22222').action === 'kept' && dry.plan.find((p) => p.id === 'bbb22222').reason === 'below_age', js(dry));
    const dry12 = JSON.parse(f.run(['sweep', '--age-h', '12'], f.scenario({})).stdout);
    check(dry12.age_h === 12 && dry12.plan.every((p) => p.action === 'would_remove'), js(dry12));
    const taken = f.run(['sweep', '--tak', '--age-h', '12'], f.scenario({}));
    check(taken.status === 0 && JSON.parse(taken.stdout).removed.length === 2, js({ s: taken.status, o: taken.stdout }));
    const badAge = f.run(['sweep', '--age-h', '0'], f.scenario({}));
    check(badAge.status === 2 && /--age-h needs a positive number/.test(badAge.stderr), js({ s: badAge.status, e: badAge.stderr.slice(0, 200) }));
    const badFlag = f.run(['sweep', '--wat'], f.scenario({}));
    check(badFlag.status === 2 && /unknown flag/.test(badFlag.stderr), js({ s: badFlag.status, e: badFlag.stderr.slice(0, 200) }));
    const positional = f.run(['sweep', 'extra'], f.scenario({}));
    check(positional.status === 2 && /no positional arguments/.test(positional.stderr), js({ s: positional.status, e: positional.stderr.slice(0, 200) }));
  });

  it('(C6) live signals keep the task in sweep --tak: a live launcher, a live heartbeat pid, a team state active without heartbeats; after the launcher dies the task is removed', async () => {
    const f = fixture();
    const peer = livePeer();
    const heartbeatPeer = livePeer();
    try {
      const peerStart = startTimeOf(peer.pid);
      check(peerStart !== null, 'no /proc starttime for the live peer');
      f.put('aaa11111', { id: 'aaa11111', team: 'ptask-aaa11111-live', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'x', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z', start_pid: peer.pid, start_pid_starttime: peerStart });
      const teamDir = await teamDirOf(f);
      mkdirSync(join(teamDir, 'ptask-bbb22222-hb', 'workers', 'worker-1'), { recursive: true });
      writeFileSync(join(teamDir, 'ptask-bbb22222-hb', 'config.json'), JSON.stringify({ lifecycle_state: 'active' }));
      writeFileSync(join(teamDir, 'ptask-bbb22222-hb', 'workers', 'worker-1', 'heartbeat.json'), JSON.stringify({ pid: heartbeatPeer.pid, alive: true, turn_count: 3, last_turn_at: new Date().toISOString() }));
      mkdirSync(join(teamDir, 'ptask-ccc33333-active'), { recursive: true });
      writeFileSync(join(teamDir, 'ptask-ccc33333-active', 'config.json'), JSON.stringify({ lifecycle_state: 'active' }));
      f.put('bbb22222', { id: 'bbb22222', team: 'ptask-bbb22222-hb', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'y', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z' });
      f.put('ccc33333', { id: 'ccc33333', team: 'ptask-ccc33333-active', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'z', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z' });
      const r = f.run(['sweep', '--tak'], f.scenario({}));
      check(r.status === 5, `sweep exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
      const out = JSON.parse(r.stdout);
      const reasonOf = (id) => (out.plan.find((p) => p.id === id) || {}).reason;
      check(out.removed.length === 0 && reasonOf('aaa11111') === 'launcher_alive', js(out));
      check(reasonOf('bbb22222') === 'team_alive_heartbeat' && reasonOf('ccc33333') === 'team_state_active', js(out));
      check(f.shutdowns().length === 0, `shutdowns called for live tasks: ${js(f.shutdowns())}`);
      // the launcher dies: its task becomes a candidate (the team signals of the others stay)
      peer.kill('SIGKILL');
      await waitProcessGone(peer.pid);
      const r2 = f.run(['sweep', '--tak'], f.scenario({}));
      const out2 = JSON.parse(r2.stdout);
      check(out2.removed.length === 1 && out2.removed[0].id === 'aaa11111' && typeof f.task('aaa11111').cleaned === 'string', js({ s: r2.status, o: r2.stdout, z: f.task('aaa11111') }));
      check((out2.plan.find((p) => p.id === 'bbb22222') || {}).reason === 'team_alive_heartbeat', js(out2));
      check(f.shutdowns().length === 1 && js(f.shutdowns()[0].argv) === js(['team', 'shutdown', 'ptask-aaa11111-live', '--force']), js(f.shutdowns()));
    } finally {
      try { peer.kill('SIGKILL'); } catch { /* already gone */ }
      try { heartbeatPeer.kill('SIGKILL'); } catch { /* already gone */ }
      await waitProcessGone(peer.pid);
      await waitProcessGone(heartbeatPeer.pid);
    }
  });

  it('(C12) a manifest-only team state (config.json absent, manifest.json and a live worker heartbeat present) and an unreadable config.json are live or undecided shapes: sweep keeps the terminal tasks and forces no shutdown; dead heartbeats make the manifest-only team removable', async () => {
    const f = fixture();
    const heartbeatPeer = livePeer();
    try {
      const teamDir = await teamDirOf(f);
      // The shape that readTeamConfig recovers (src/team/monitor.ts): config.json not written, the manifest alone
      // carries the team, the worker has a heartbeat.
      mkdirSync(join(teamDir, 'ptask-bbb22222-mani', 'workers', 'worker-1'), { recursive: true });
      writeFileSync(join(teamDir, 'ptask-bbb22222-mani', 'manifest.json'), JSON.stringify({ schema_version: 2, name: 'ptask-bbb22222-mani', workers: [] }));
      writeFileSync(join(teamDir, 'ptask-bbb22222-mani', 'workers', 'worker-1', 'heartbeat.json'), JSON.stringify({ pid: heartbeatPeer.pid, alive: true, turn_count: 3, last_turn_at: new Date().toISOString() }));
      f.put('bbb22222', { id: 'bbb22222', team: 'ptask-bbb22222-mani', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'y', rejected: '2026-01-01T03:00:00.000Z' });
      // A sibling shape of the same catch: config.json unreadable (a broken write) with no heartbeat files. The
      // lifecycle cannot be decided, so the task is kept as team_state_unavailable until a heartbeat decides.
      mkdirSync(join(teamDir, 'ptask-ccc33333-bad'), { recursive: true });
      writeFileSync(join(teamDir, 'ptask-ccc33333-bad', 'config.json'), '{broken');
      f.put('ccc33333', { id: 'ccc33333', team: 'ptask-ccc33333-bad', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'z', rejected: '2026-01-01T03:00:00.000Z' });
      const extra = { OMC_FAKE_TEAM_DIR: teamDir };
      const r = f.run(['sweep', '--tak'], f.scenario({}), extra);
      check(r.status === 5, `sweep exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
      const out = JSON.parse(r.stdout);
      const reasonOf = (id) => (out.plan.find((p) => p.id === id) || {}).reason;
      check(out.removed.length === 0 && reasonOf('bbb22222') === 'team_alive_heartbeat' && reasonOf('ccc33333') === 'team_state_unavailable', js(out));
      check(f.shutdowns().length === 0, `shutdown forced on a live team: ${js(f.shutdowns())}`);
      check(typeof f.task('bbb22222').cleaned !== 'string' && typeof f.task('ccc33333').cleaned !== 'string', js({ b: f.task('bbb22222'), c: f.task('ccc33333') }));
      // The heartbeat dies: the panes heartbeated and none is alive, the team is provably dead and the task is removed.
      heartbeatPeer.kill('SIGKILL');
      await waitProcessGone(heartbeatPeer.pid);
      const r2 = f.run(['sweep', '--tak'], f.scenario({}), extra);
      const out2 = JSON.parse(r2.stdout);
      const reason2Of = (id) => (out2.plan.find((p) => p.id === id) || {}).reason;
      check(reason2Of('ccc33333') === 'team_state_unavailable', js(out2)); // the broken config stays undecided: kept
      check(out2.removed.length === 1 && out2.removed[0].id === 'bbb22222' && typeof f.task('bbb22222').cleaned === 'string', js({ s: r2.status, o: out2, z: f.task('bbb22222') }));
      check(f.shutdowns().length === 1 && js(f.shutdowns()[0].argv) === js(['team', 'shutdown', 'ptask-bbb22222-mani', '--force']), js(f.shutdowns()));
    } finally {
      try { heartbeatPeer.kill('SIGKILL'); } catch { /* already gone */ }
      await waitProcessGone(heartbeatPeer.pid);
    }
  });

  it('(C13) a legacy team config without lifecycle_state is a live shape (the team runtime defaults the missing lifecycle to active): sweep keeps the terminal task and forces no shutdown; a finished lifecycle (stopped) and all-dead heartbeats stay removable', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    // The legacy shape the team runtime recovers (readTeamConfig, src/team/monitor.ts): a readable config.json
    // without lifecycle_state, no heartbeat files yet. The runtime defaults the missing lifecycle to active, so the
    // panes are not provably dead: the task is kept like a team_state_active one.
    mkdirSync(join(teamDir, 'ptask-aaa11111-legacy'), { recursive: true });
    writeFileSync(join(teamDir, 'ptask-aaa11111-legacy', 'config.json'), JSON.stringify({ name: 'ptask-aaa11111-legacy', workers: [] }));
    f.put('aaa11111', { id: 'aaa11111', team: 'ptask-aaa11111-legacy', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'x', rejected: '2026-01-01T03:00:00.000Z' });
    // A finished lifecycle of a readable config stays without a live signal: removable.
    mkdirSync(join(teamDir, 'ptask-bbb22222-stopped'), { recursive: true });
    writeFileSync(join(teamDir, 'ptask-bbb22222-stopped', 'config.json'), JSON.stringify({ name: 'ptask-bbb22222-stopped', workers: [], lifecycle_state: 'stopped' }));
    f.put('bbb22222', { id: 'bbb22222', team: 'ptask-bbb22222-stopped', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'y', rejected: '2026-01-01T03:00:00.000Z' });
    // The heartbeats decide over the missing lifecycle too: heartbeated panes that are all dead are provably gone.
    mkdirSync(join(teamDir, 'ptask-ccc33333-legacy', 'workers', 'worker-1'), { recursive: true });
    writeFileSync(join(teamDir, 'ptask-ccc33333-legacy', 'config.json'), JSON.stringify({ name: 'ptask-ccc33333-legacy', workers: [] }));
    writeFileSync(join(teamDir, 'ptask-ccc33333-legacy', 'workers', 'worker-1', 'heartbeat.json'), JSON.stringify({ pid: deadPid(), alive: false, turn_count: 3, last_turn_at: '2026-01-01T00:30:00.000Z' }));
    f.put('ccc33333', { id: 'ccc33333', team: 'ptask-ccc33333-legacy', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'z', rejected: '2026-01-01T03:00:00.000Z' });
    const extra = { OMC_FAKE_TEAM_DIR: teamDir };
    const r = f.run(['sweep', '--tak'], f.scenario({}), extra);
    check(r.status === 5, `sweep exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
    const out = JSON.parse(r.stdout);
    const reasonOf = (id) => (out.plan.find((p) => p.id === id) || {}).reason;
    check(out.removed.length === 2 && out.removed.every((w) => w.id === 'bbb22222' || w.id === 'ccc33333'), js(out));
    check(reasonOf('aaa11111') === 'team_state_active', js(out));
    check(f.shutdowns().length === 2 && f.shutdowns().every((x) => x.argv[2] !== 'ptask-aaa11111-legacy'), `shutdown forced on a legacy live team: ${js(f.shutdowns())}`);
    check(typeof f.task('aaa11111').cleaned !== 'string' && typeof f.task('bbb22222').cleaned === 'string' && typeof f.task('ccc33333').cleaned === 'string', js({ a: f.task('aaa11111'), b: f.task('bbb22222'), c: f.task('ccc33333') }));
  });

  it('(C14) sweep --tak survives a record that cannot be read (the task file lock held over its limit): the record lands in failed, the remaining tasks are still processed, and the JSON result is still printed (exit 1)', async () => {
    const f = fixture();
    const peer = livePeer();
    try {
      const teamDir = await teamDirOf(f);
      mkdirSync(join(teamDir, 'ptask-eeee0002-gone'), { recursive: true });
      f.put('eeee0001', { id: 'eeee0001', team: 'ptask-eeee0001-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'x', rejected: '2026-01-01T03:00:00.000Z' });
      writeFileSync(join(f.tasks, 'eeee0001.json.lock'), js({ pid: peer.pid, ts: Date.now() }));
      f.put('eeee0002', { id: 'eeee0002', team: 'ptask-eeee0002-gone', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'y', killed: '2026-01-01T03:00:00.000Z' });
      const extra = { OMC_FAKE_TEAM_DIR: teamDir, OMC_PROVIDER_TASK_LOCK_LIMIT_MS: '300' };
      const r = f.run(['sweep', '--tak'], f.scenario({}), extra);
      check(r.status === 1, `sweep exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
      let out = null;
      try { out = JSON.parse(r.stdout); } catch { out = null; }
      check(out !== null && Array.isArray(out.failed) && out.failed.length === 1 && out.failed[0].id === 'eeee0001' && /lock/.test(out.failed[0].detail || ''), `no JSON result with the failed record: ${js({ s: r.status, o: r.stdout, e: r.stderr.slice(0, 300) })}`);
      check(out.removed.length === 1 && out.removed[0].id === 'eeee0002' && typeof f.task('eeee0002').cleaned === 'string', js(out));
      check(f.shutdowns().length === 1 && js(f.shutdowns()[0].argv) === js(['team', 'shutdown', 'ptask-eeee0002-gone', '--force']), js(f.shutdowns()));
    } finally {
      try { peer.kill('SIGKILL'); } catch { /* already gone */ }
      await waitProcessGone(peer.pid);
    }
  });

  it('(C7) the opportunistic sweep of status: a rejected dead task is removed by the detached _sweep (cleaned stamp, shutdown row), the stdout stays the status JSON, a blocked task is kept', async () => {
    const f = fixture();
    f.put('aaa11111', { id: 'aaa11111', team: 'ptask-aaa11111-gone', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'x', rejected: '2026-01-01T03:00:00.000Z' });
    f.put('bbb22222', { id: 'bbb22222', team: 'ptask-bbb22222-blocked', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'y', verdict: { status: 'blocked', cause: 'needs_decision', handoff: true, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z' });
    const st = f.run(['status', 'aaa11111'], f.scenario({}));
    check(st.status === 0 && JSON.parse(st.stdout).status === 'rejected', js({ s: st.status, o: st.stdout.slice(0, 300) }));
    check(!st.stdout.includes('auto cleanup'), 'the sweep wrote to stdout');
    check(await waitFor(() => typeof (f.task('aaa11111') || {}).cleaned === 'string', 10000), `cleaned stamp: ${js(f.task('aaa11111'))}`);
    check(await waitFor(() => f.shutdowns().some((x) => js(x.argv) === js(['team', 'shutdown', 'ptask-aaa11111-gone', '--force'])), 10000), `shutdowns: ${js(f.shutdowns())}`);
    check(!f.task('bbb22222').cleaned && !f.shutdowns().some((x) => js(x.argv).includes('ptask-bbb22222-blocked')), `blocked task touched: ${js(f.task('bbb22222'))}`);
  });

  it('(C8) the opportunistic sweep needs a leader event: a worker branch merged into HEAD is removed, an unmerged worker branch is kept (not_merged)', async () => {
    const f = fixture();
    mkdirSync(f.cwd, { recursive: true });
    const git = (args, cwd = f.cwd) => spawnSync('git', args, { cwd, encoding: 'utf8' });
    check(git(['init', '-q']).status === 0, 'git init failed');
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    writeFileSync(join(f.cwd, 'file.txt'), 'one\n');
    git(['add', 'file.txt']);
    git(['commit', '-q', '-m', 'base']);
    const merged = `omc-team/ptask-aaa11111-merged/worker-1`;
    const unmerged = `omc-team/ptask-bbb22222-open/worker-1`;
    git(['branch', merged]);
    git(['branch', unmerged]);
    git(['checkout', '-q', unmerged]);
    writeFileSync(join(f.cwd, 'file.txt'), 'one\ntwo\n');
    git(['add', 'file.txt']);
    git(['commit', '-q', '-m', 'worker work']);
    git(['checkout', '-q', '-']);
    f.put('aaa11111', { id: 'aaa11111', team: 'ptask-aaa11111-merged', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'x', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z' });
    f.put('bbb22222', { id: 'bbb22222', team: 'ptask-bbb22222-open', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'y', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z' });
    const st = f.run(['status', 'aaa11111'], f.scenario({}));
    check(st.status === 0, `status exit code ${st.status}, err ${st.stderr.slice(0, 300)}`);
    check(await waitFor(() => typeof (f.task('aaa11111') || {}).cleaned === 'string', 10000), `merged task not removed: ${js(f.task('aaa11111'))}`);
    check(await waitFor(() => f.shutdowns().some((x) => js(x.argv) === js(['team', 'shutdown', 'ptask-aaa11111-merged', '--force'])), 10000), `shutdowns: ${js(f.shutdowns())}`);
    // The diagnostics of the detached _sweep go to <tasksDir>/sweep.log: spawnSync of status is not held on the
    // inherited stderr pipe of the caller, and the kept task is reported in the log.
    const sweepLog = () => { try { return readFileSync(join(f.tasks, 'sweep.log'), 'utf8'); } catch { return ''; } };
    check(await waitFor(() => /auto cleanup of bbb22222: kept \(not_merged\)/.test(sweepLog()), 10000), `sweep log: ${sweepLog().slice(-500)}`);
    check(!/auto cleanup/.test(st.stderr), `sweep diagnostics in the captured stderr: ${st.stderr.slice(-500)}`);
    check(!f.task('bbb22222').cleaned, `unmerged task removed: ${js(f.task('bbb22222'))}`);
  });
  it('(C9) the terminal no-task exits of result fire the opportunistic sweep: a killed task without an OMC task and a start_failed verdict of the missing-task evaluation are removed by the detached _sweep', async () => {
    const f = fixture();
    // a repository with no worker branches: the leader event (no branch left) holds, so the sweep may remove
    const git = (args) => spawnSync('git', args, { cwd: f.cwd, encoding: 'utf8' });
    check(git(['init', '-q']).status === 0, 'git init failed');
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    writeFileSync(join(f.cwd, 'file.txt'), 'one\n');
    git(['add', 'file.txt']);
    git(['commit', '-q', '-m', 'base']);
    // (a) killed without an OMC task: result writes the verdict and exits through the terminal no-task path
    f.put('aaa11111', { id: 'aaa11111', team: 'ptask-aaa11111-gone', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'x', killed: '2026-01-01T02:00:00.000Z' });
    const ra = f.run(['result', 'aaa11111'], f.scenario({}));
    check(ra.status === 0 && JSON.parse(ra.stdout).status === 'killed', js({ s: ra.status, o: ra.stdout.slice(0, 300) }));
    check(f.task('aaa11111').verdict && f.task('aaa11111').verdict.status === 'killed', js(f.task('aaa11111')));
    check(await waitFor(() => typeof (f.task('aaa11111') || {}).cleaned === 'string', 10000), `cleaned stamp: ${js(f.task('aaa11111'))}`);
    check(await waitFor(() => f.shutdowns().some((x) => js(x.argv) === js(['team', 'shutdown', 'ptask-aaa11111-gone', '--force'])), 10000), `shutdowns: ${js(f.shutdowns())}`);
    // (b) the missing-task evaluation gives start_failed: the same terminal exit must fire the sweep
    f.put('bbb22222', { id: 'bbb22222', team: 'ptask-bbb22222-dead', start: new Date(Date.now() - 120_000).toISOString(), cwd: f.cwd, text: 'y' });
    const rb = f.run(['result', 'bbb22222'], f.scenario({}));
    check(rb.status === 0 && JSON.parse(rb.stdout).status === 'start_failed', js({ s: rb.status, o: rb.stdout.slice(0, 300) }));
    check(await waitFor(() => typeof (f.task('bbb22222') || {}).cleaned === 'string', 10000), `cleaned stamp: ${js(f.task('bbb22222'))}`);
    check(await waitFor(() => f.shutdowns().some((x) => js(x.argv) === js(['team', 'shutdown', 'ptask-bbb22222-dead', '--force'])), 10000), `shutdowns: ${js(f.shutdowns())}`);
  }, 120000);
  it('(C10) a zero exit of the shutdown stamps cleaned only when the team state is really gone: a legacy config without a valid instance id keeps the state (no stamp, sweep and reject alike), a real removal still stamps', async () => {
    // (a) the team state of a persisted legacy config without a valid instance id: omc team shutdown ends with 0
    // ("no shutdown needed") and the state remains - the record must not be stamped cleaned
    const f = fixture();
    const team = 'ptask-deadbeef-legacy';
    const stateDir = join(await teamDirOf(f), team);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, 'config.json'), `${JSON.stringify({ name: team, lifecycle_state: 'paused' })}\n`);
    f.put('deadbeef', { id: 'deadbeef', team, start: new Date().toISOString(), cwd: f.cwd, text: 'x', rejected: new Date().toISOString() });
    const s = f.run(['sweep', '--tak', '--age-h', '1'], f.scenario({}), { OMC_PROVIDER_TASK_NOW: String(Date.now() + 2 * 3600_000) });
    const out = JSON.parse(s.stdout);
    check(s.status === 1 && out.failed.length === 1 && out.failed[0].id === 'deadbeef', `sweep: ${js({ s: s.status, o: out })}`);
    check(/is still there/.test(out.failed[0].detail), js(out.failed));
    check(typeof f.task('deadbeef').cleaned !== 'string', `the record was stamped cleaned: ${js(f.task('deadbeef'))}`);
    check(existsSync(join(stateDir, 'config.json')), 'the team state vanished');
    // (b) a real removal (the state is gone after the zero exit) still stamps cleaned
    const g = fixture();
    const teamG = 'ptask-deadbeef-legacy';
    const stateDirG = join(await teamDirOf(g), teamG);
    mkdirSync(stateDirG, { recursive: true });
    writeFileSync(join(stateDirG, 'config.json'), `${JSON.stringify({ name: teamG, lifecycle_state: 'paused' })}\n`);
    g.put('deadbeef', { id: 'deadbeef', team: teamG, start: new Date().toISOString(), cwd: g.cwd, text: 'x', rejected: new Date().toISOString() });
    const s2 = g.run(['sweep', '--tak', '--age-h', '1'], g.scenario({}), { OMC_PROVIDER_TASK_NOW: String(Date.now() + 2 * 3600_000), OMC_FAKE_TEAM_DIR: await teamDirOf(g) });
    const out2 = JSON.parse(s2.stdout);
    check(s2.status === 0 && out2.removed.length === 1 && typeof g.task('deadbeef').cleaned === 'string', `sweep of a real removal: ${js({ s: s2.status, o: out2, z: g.task('deadbeef') })}`);
    check(!existsSync(stateDirG), 'the team state survived a real removal');
    // (c) reject on the same shape: the zero exit without a removal is a failed run, the record stays unstamped
    const h = fixture();
    const teamH = 'ptask-deadbeef-legacy';
    const stateDirH = join(await teamDirOf(h), teamH);
    mkdirSync(stateDirH, { recursive: true });
    writeFileSync(join(stateDirH, 'config.json'), `${JSON.stringify({ name: teamH, lifecycle_state: 'paused' })}\n`);
    h.put('deadbeef', { id: 'deadbeef', team: teamH, start: new Date().toISOString(), cwd: h.cwd, text: 'x' });
    const rej = h.run(['reject', 'deadbeef'], h.scenario({}));
    const outRej = JSON.parse(rej.stdout);
    check(rej.status === 1 && outRej.rejected && !outRej.cleaned && typeof h.task('deadbeef').cleaned !== 'string', `reject: ${js({ s: rej.status, o: outRej, z: h.task('deadbeef') })}`);
    check(/is still there/.test(outRej.shutdown.detail), js(outRej.shutdown));
    check(existsSync(join(stateDirH, 'config.json')), 'the team state vanished on reject');
  }, 120000);
  it('(C11) the diagnostics of the detached _sweep go to <tasksDir>/sweep.log instead of the inherited stderr: a caller that captures stderr sees no sweep output and is not held by the sweep', async () => {
    const f = fixture();
    f.put('aaa11111', { id: 'aaa11111', team: 'ptask-aaa11111-gone', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'x', rejected: '2026-01-01T03:00:00.000Z' });
    const st = f.run(['status', 'aaa11111'], f.scenario({}));
    check(st.status === 0 && JSON.parse(st.stdout).status === 'rejected', js({ s: st.status, o: st.stdout.slice(0, 300) }));
    check(!/auto cleanup/.test(st.stderr), `sweep diagnostics in the captured stderr: ${st.stderr.slice(-500)}`);
    const sweepLog = () => { try { return readFileSync(join(f.tasks, 'sweep.log'), 'utf8'); } catch { return ''; } };
    check(await waitFor(() => /auto cleanup of aaa11111/.test(sweepLog()), 10000), `sweep log: ${sweepLog().slice(-500)}`);
  });

  // ===== a cleaned stamp written while the team was starting, and a corrupt task file =====
  const sweepNow = () => ({ OMC_PROVIDER_TASK_NOW: String(Date.now() + 48 * 3600_000) });
  it('(F1) a reject in the start window stamps cleaned (no state yet), the launcher is killed, the team comes up: the stamp does not hide the team - sweep keeps it while it is active (exit 5, no shutdown), removes it once it is stopped', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    mkdirSync(teamDir, { recursive: true });
    const stop = join(f.dir, 'team-stop-f1');
    const text = 'Test a stamp over a starting team';
    const r = await f.start([text], undefined, { FAKE_TEAM_DIR: teamDir, FAKE_TEAM_NAME: 'slug', FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_CONFIG: 'active', FAKE_TEAM_STOP: stop, FAKE_TEAM_WAIT_MS: '30000', OMC_FAKE_TEAM_DIR: teamDir });
    try {
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}, err ${r.stderr.slice(0, 200)}`);
      check(await waitFor(() => f.rows().some((x) => 'taskModel' in x) && typeof (f.task(r.id) || {}).start_pid === 'number', 15000), `the launcher did not start the team: ${js(f.rows())} ${js(f.task(r.id))}`);
      const team = slugLocal(`ptask-${r.id} ${text}`);
      const rej = f.run(['reject', r.id], f.scenario({}));
      check(rej.status === 0 && f.task(r.id).rejected && f.task(r.id).cleaned, `reject: ${js({ s: rej.status, z: f.task(r.id) })}`);
      // the launcher dies before it can answer the cancellation; provider-team survives and creates the state
      const launcher = f.task(r.id).start_pid;
      process.kill(launcher, 'SIGKILL');
      await waitProcessGone(launcher);
      writeFileSync(stop, '');
      check(await waitFor(() => existsSync(join(teamDir, team, 'config.json')), 15000), 'the team state did not appear');
      check(f.task(r.id).cleaned && f.task(r.id).start_exit_code === undefined, `the dead launcher wrote nothing: ${js(f.task(r.id))}`);
      const before = f.shutdowns().length;
      const s1 = f.run(['sweep', '--tak'], f.scenario({}), { ...sweepNow(), OMC_FAKE_TEAM_DIR: teamDir });
      const o1 = JSON.parse(s1.stdout);
      check(s1.status === 5 && o1.plan.some((x) => x.id === r.id && x.action === 'kept' && x.reason === 'team_state_active'), `sweep of the active team: ${js({ s: s1.status, o: o1 })}`);
      check(f.shutdowns().length === before && existsSync(join(teamDir, team)), 'the active team was shut down');
      // the team stops: the same record is now removable although it carries the stamp
      writeFileSync(join(teamDir, team, 'config.json'), `${js({ name: team, task: `ptask-${r.id} ${text}`, lifecycle_state: 'stopped' })}\n`);
      const s2 = f.run(['sweep', '--tak'], f.scenario({}), { ...sweepNow(), OMC_FAKE_TEAM_DIR: teamDir });
      const o2 = JSON.parse(s2.stdout);
      check(s2.status === 0 && o2.removed.some((x) => x.id === r.id), `sweep of the stopped team: ${js({ s: s2.status, o: o2, e: s2.stderr.slice(0, 200) })}`);
      check(f.shutdowns().length === before + 1 && !existsSync(join(teamDir, team)) && f.task(r.id).cleaned, `the stopped team was not removed: ${js(f.shutdowns())}`);
      // with the state gone the stamp holds again: nothing more to do
      const s3 = f.run(['sweep', '--tak'], f.scenario({}), { ...sweepNow(), OMC_FAKE_TEAM_DIR: teamDir });
      check(s3.status === 0 && js(JSON.parse(s3.stdout).plan) === '[]' && f.shutdowns().length === before + 1, `sweep after the removal: ${s3.stdout.slice(0, 300)}`);
    } finally { try { unlinkSync(stop); } catch { /* already absent */ } }
  }, 120000);
  it('(F2) the same stamp seen by the neighbours: reject runs the shutdown over a stamped record whose team state exists, the opportunistic sweep removes a stopped team behind a stamp, a stamp over a foreign state or no state still holds', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    const state = (team, task, lifecycle = 'stopped') => { mkdirSync(join(teamDir, team), { recursive: true }); writeFileSync(join(teamDir, team, 'config.json'), `${js({ name: team, task, lifecycle_state: lifecycle })}\n`); };
    const stamped = new Date().toISOString();
    const extra = { OMC_FAKE_TEAM_DIR: teamDir };
    // (a) reject of a stamped record with a team state: the shutdown runs
    state('ptask-aa111111-x', 'ptask-aa111111 x');
    f.put('aa111111', { id: 'aa111111', team: 'ptask-aa111111-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-aa111111 x', verdict: { status: 'success', cause: null, handoff: false, errors: [] }, verdict_ts: '2026-01-01T01:00:00.000Z', cleaned: stamped });
    const ra = f.run(['reject', 'aa111111'], f.scenario({}), extra);
    check(ra.status === 0 && f.task('aa111111').rejected && f.shutdowns().length === 1 && !existsSync(join(teamDir, 'ptask-aa111111-x')), `reject: ${js({ s: ra.status, o: ra.stdout.slice(0, 200), c: f.shutdowns() })}`);
    check(JSON.parse(ra.stdout).cleaned === true, `the row: ${ra.stdout.slice(0, 200)}`);
    // (b) the opportunistic sweep of a rejected, stamped record whose stopped team is still there
    state('ptask-bb222222-x', 'ptask-bb222222 x');
    f.put('bb222222', { id: 'bb222222', team: 'ptask-bb222222-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-bb222222 x', rejected: '2026-01-01T03:00:00.000Z', cleaned: stamped });
    state('ptask-dd666666-x', 'ptask-dd666666 x', 'active');
    f.put('dd666666', { id: 'dd666666', team: 'ptask-dd666666-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-dd666666 x', rejected: '2026-01-01T03:00:00.000Z', cleaned: stamped });
    const st = f.run(['list'], f.scenario({}), extra);
    check(st.status === 0, `list: ${st.status} ${st.stderr.slice(0, 200)}`);
    const sweepLog = () => { try { return readFileSync(join(f.tasks, 'sweep.log'), 'utf8'); } catch { return ''; } };
    check(await waitFor(() => /auto cleanup of dd666666: kept \(team_state_active\)/.test(sweepLog()), 15000), `the stamped live team is not reported: ${sweepLog().slice(-400)}`);
    check(await waitFor(() => !existsSync(join(teamDir, 'ptask-bb222222-x')) && f.shutdowns().length === 2, 15000), `the opportunistic sweep did not remove the team behind the stamp: ${js(f.shutdowns())}`);
    // (c) a state of ANOTHER task under the recorded name does not make the stamp stale: no shutdown
    state('ptask-cc333333-x', 'ptask-dd444444 another task', 'active');
    f.put('cc333333', { id: 'cc333333', team: 'ptask-cc333333-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-cc333333 x', rejected: '2026-01-01T03:00:00.000Z', cleaned: stamped });
    // (d) no state at all: the stamp holds
    f.put('ee555555', { id: 'ee555555', team: 'ptask-ee555555-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-ee555555 x', rejected: '2026-01-01T03:00:00.000Z', cleaned: stamped });
    const sw = f.run(['sweep', '--tak'], f.scenario({}), { ...extra, ...sweepNow() });
    const out = JSON.parse(sw.stdout);
    check(sw.status === 5 && js(out.plan.map((x) => x.id)) === '["dd666666"]' && out.removed.length === 0 && out.failed.length === 0 && f.shutdowns().length === 2, `sweep: ${js({ s: sw.status, o: out })}`);
    check(existsSync(join(teamDir, 'ptask-cc333333-x')), 'the foreign state was touched');
  }, 120000);
  it('(F5) a repeated reject over the stamp of the start window: the first reject stamped rejected and cleaned before the state existed, the launcher died, the team state appeared afterwards - the second reject does not end at the rejection fast path, it runs the shutdown over the state and removes it, and the third reject over no state ends at the fast path again', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    mkdirSync(teamDir, { recursive: true });
    const stop = join(f.dir, 'team-stop-f5');
    const text = 'Test a repeated reject over a stale stamp';
    const r = await f.start([text], undefined, { FAKE_TEAM_DIR: teamDir, FAKE_TEAM_NAME: 'slug', FAKE_TEAM_DIR_AFTER_STOP: '1', FAKE_TEAM_CONFIG: 'active', FAKE_TEAM_STOP: stop, FAKE_TEAM_WAIT_MS: '30000', OMC_FAKE_TEAM_DIR: teamDir });
    try {
      check(r.status === 0 && /^[0-9a-f]{8}$/.test(r.id), `start: ${js(r.stdout.slice(0, 200))}, err ${r.stderr.slice(0, 200)}`);
      check(await waitFor(() => f.rows().some((x) => 'taskModel' in x) && typeof (f.task(r.id) || {}).start_pid === 'number', 15000), `the launcher did not start the team: ${js(f.rows())} ${js(f.task(r.id))}`);
      const team = slugLocal(`ptask-${r.id} ${text}`);
      const rej1 = f.run(['reject', r.id], f.scenario({}));
      check(rej1.status === 0 && f.task(r.id).rejected && f.task(r.id).cleaned, `the first reject: ${js({ s: rej1.status, z: f.task(r.id) })}`);
      // the launcher dies before it can answer the cancellation; provider-team survives and creates the state
      const launcher = f.task(r.id).start_pid;
      process.kill(launcher, 'SIGKILL');
      await waitProcessGone(launcher);
      writeFileSync(stop, '');
      check(await waitFor(() => existsSync(join(teamDir, team, 'config.json')), 15000), 'the team state did not appear');
      check(f.task(r.id).cleaned && f.task(r.id).start_exit_code === undefined, `the dead launcher wrote nothing: ${js(f.task(r.id))}`);
      const before = f.shutdowns().length;
      // the repeated reject asks the current team state: the stamp does not hide the team, the shutdown runs over it
      const rej2 = f.run(['reject', r.id], f.scenario({}), { OMC_FAKE_TEAM_DIR: teamDir });
      const out2 = JSON.parse(rej2.stdout);
      check(rej2.status === 0 && f.shutdowns().length === before + 1 && js(f.shutdowns().at(-1).argv) === js(['team', 'shutdown', team, '--force']), `the second reject: ${js({ s: rej2.status, o: rej2.stdout.slice(0, 200), c: f.shutdowns() })}`);
      check(out2.cleaned === true && !existsSync(join(teamDir, team)), `the row after the removal: ${rej2.stdout.slice(0, 200)}`);
      check(typeof f.task(r.id).rejected === 'string' && typeof f.task(r.id).cleaned === 'string', `the record after the removal: ${js(f.task(r.id))}`);
      // with the state gone the stamps hold again: a third reject ends at the fast path, no shutdown call
      const ts2 = f.task(r.id).rejected;
      const rej3 = f.run(['reject', r.id], f.scenario({}), { OMC_FAKE_TEAM_DIR: teamDir });
      check(rej3.status === 0 && f.shutdowns().length === before + 1 && JSON.parse(rej3.stdout).rejected === ts2 && JSON.parse(rej3.stdout).cleaned === true, `the third reject: ${js({ s: rej3.status, o: rej3.stdout.slice(0, 200) })}`);
    } finally { try { unlinkSync(stop); } catch { /* already absent */ } }
  }, 120000);
  it('(F6) a repeated reject over a preserved rejection whose team state exists: the shutdown runs again and ends 5, the row reports preserved and cleaned false, the state stays', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    mkdirSync(join(teamDir, 'ptask-aa777777-x'), { recursive: true });
    writeFileSync(join(teamDir, 'ptask-aa777777-x', 'config.json'), `${js({ name: 'ptask-aa777777-x', task: 'ptask-aa777777 x', lifecycle_state: 'active' })}\n`);
    f.put('aa777777', { id: 'aa777777', team: 'ptask-aa777777-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-aa777777 x', rejected: '2026-01-01T03:00:00.000Z' });
    const r = f.run(['reject', 'aa777777'], f.scenario({ preserved: true }), { OMC_FAKE_TEAM_DIR: teamDir });
    const out = JSON.parse(r.stdout);
    check(r.status === 5 && out.shutdown && out.shutdown.outcome === 'preserved' && out.cleaned === false, `reject: ${js({ s: r.status, o: r.stdout.slice(0, 300) })}`);
    check(f.shutdowns().length === 1 && typeof f.task('aa777777').rejected === 'string' && f.task('aa777777').rejected !== '2026-01-01T03:00:00.000Z', `the record: ${js({ z: f.task('aa777777'), c: f.shutdowns() })}`);
    check(existsSync(join(teamDir, 'ptask-aa777777-x', 'config.json')), 'the preserved state was touched');
  }, 60000);
  it('(F7) a repeated reject that reaches the wrong-target branch: a rejected record without a stamp, this task state under a suffixed name while the record carries the predicted name - the decision is recorded again, nothing is shut down by that name (exit 1, skipped), the state stays', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    const late = 'ptask-aa888888-actual';
    mkdirSync(join(teamDir, late), { recursive: true });
    writeFileSync(join(teamDir, late, 'config.json'), `${js({ name: late, task: 'ptask-aa888888 x', lifecycle_state: 'stopped' })}\n`);
    f.put('aa888888', { id: 'aa888888', team: 'ptask-aa888888-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-aa888888 x', rejected: '2026-01-01T03:00:00.000Z' });
    const r = f.run(['reject', 'aa888888'], f.scenario({}), { OMC_FAKE_TEAM_DIR: teamDir });
    const out = JSON.parse(r.stdout);
    check(r.status === 1 && out.shutdown && out.shutdown.outcome === 'skipped' && typeof f.task('aa888888').rejected === 'string' && f.task('aa888888').rejected !== '2026-01-01T03:00:00.000Z', `reject: ${js({ s: r.status, o: r.stdout.slice(0, 300), z: f.task('aa888888') })}`);
    check(f.shutdowns().length === 0 && existsSync(join(teamDir, late)), `the wrong name was shut down: ${js(f.shutdowns())}`);
  }, 60000);
  it('(F8) sweep with an unknown team-state lookup (a file in the place of the state team directory): a finished record behind a cleaned stamp is not skipped as already_cleaned - the plan reports kept team_state_unavailable (exit 5), nothing is removed or written, and the opportunistic sweep logs the kept reason for the stamped record too', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    mkdirSync(dirname(teamDir), { recursive: true });
    writeFileSync(teamDir, ''); // a regular file in the place of the directory: the readdir fails for root as well
    f.put('aa999001', { id: 'aa999001', team: 'ptask-aa999001-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-aa999001 x', rejected: '2026-01-01T03:00:00.000Z', cleaned: '2026-01-01T03:05:00.000Z' });
    f.put('aa999003', { id: 'aa999003', team: 'ptask-aa999003-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-aa999003 x', rejected: '2026-01-01T03:00:00.000Z' });
    const dry = f.run(['sweep'], f.scenario({}));
    const od = JSON.parse(dry.stdout);
    check(dry.status === 5 && od.plan.some((x) => x.id === 'aa999001' && x.action === 'kept' && x.reason === 'team_state_unavailable'), `dry run: ${js({ s: dry.status, o: od, e: dry.stderr.slice(0, 300) })}`);
    check(od.plan.some((x) => x.id === 'aa999003' && x.action === 'kept' && x.reason === 'team_state_unavailable'), `the unstamped record: ${js(od.plan)}`);
    const r = f.run(['sweep', '--tak'], f.scenario({}));
    const out = JSON.parse(r.stdout);
    check(r.status === 5 && out.removed.length === 0 && out.preserved.length === 0 && out.failed.length === 0 && out.plan.every((x) => x.action === 'kept' && x.reason === 'team_state_unavailable'), `sweep --tak: ${js({ s: r.status, o: out })}`);
    check(f.shutdowns().length === 0, `shutdowns: ${js(f.shutdowns())}`);
    check(f.task('aa999001').cleaned === '2026-01-01T03:05:00.000Z' && f.task('aa999003').rejected === '2026-01-01T03:00:00.000Z', `a record was written: ${js({ a: f.task('aa999001'), b: f.task('aa999003') })}`);
    f.run(['list'], f.scenario({}));
    const sweepLog = () => { try { return readFileSync(join(f.tasks, 'sweep.log'), 'utf8'); } catch { return ''; } };
    check(await waitFor(() => /auto cleanup of aa999001: kept \(team_state_unavailable\)/.test(sweepLog()), 10000), `sweep log: ${sweepLog().slice(-600)}`);
  }, 60000);
  it('(F9) a repeated reject whose team-state lookup is unknown: a rejected and cleaned record over a file in the place of the state team directory - the rejection fast path does not run over an unknown, no shutdown is made by a recorded name that the unlistable state root cannot vouch for, the honest row is skipped (exit 1, cleaned false), the decision is recorded and no new stamp is written', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    mkdirSync(dirname(teamDir), { recursive: true });
    writeFileSync(teamDir, '');
    f.put('aa999002', { id: 'aa999002', team: 'ptask-aa999002-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-aa999002 x', rejected: '2026-01-01T03:00:00.000Z', cleaned: '2026-01-01T03:05:00.000Z' });
    const r = f.run(['reject', 'aa999002'], f.scenario({}));
    const out = JSON.parse(r.stdout);
    check(r.status === 1 && out.cleaned === false && out.shutdown && out.shutdown.outcome === 'skipped', `reject: ${js({ s: r.status, o: r.stdout.slice(0, 300), e: r.stderr.slice(0, 300) })}`);
    check(f.shutdowns().length === 0, `shutdowns: ${js(f.shutdowns())}`);
    const z = f.task('aa999002');
    check(typeof z.rejected === 'string' && z.rejected !== '2026-01-01T03:00:00.000Z' && z.cleaned === '2026-01-01T03:05:00.000Z', `the record: ${js(z)}`);
    check(statSync(teamDir).isFile(), 'the unreadable root was touched');
  }, 60000);
  it('(F10) the state root missing outright is a proven absence, not an unknown: a stamped finished record is skipped as already_cleaned (no team_state_unavailable row), an unstamped one is planned for removal, and a repeated reject over the stamped record ends at the fast path without a shutdown', async () => {
    const f = fixture(); // the omc state root of the fixture is never created
    f.put('aa999004', { id: 'aa999004', team: 'ptask-aa999004-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-aa999004 x', rejected: '2026-01-01T03:00:00.000Z', cleaned: '2026-01-01T03:05:00.000Z' });
    f.put('aa999005', { id: 'aa999005', team: 'ptask-aa999005-x', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'ptask-aa999005 x', rejected: '2026-01-01T03:00:00.000Z' });
    const dry = f.run(['sweep'], f.scenario({}));
    const od = JSON.parse(dry.stdout);
    check(dry.status === 0 && !od.plan.some((x) => x.id === 'aa999004') && od.plan.some((x) => x.id === 'aa999005' && x.action === 'would_remove'), `dry run: ${js({ s: dry.status, o: od, e: dry.stderr.slice(0, 300) })}`);
    const r = f.run(['reject', 'aa999004'], f.scenario({}));
    const out = JSON.parse(r.stdout);
    check(r.status === 0 && out.cleaned === true && f.shutdowns().length === 0 && f.task('aa999004').rejected === '2026-01-01T03:00:00.000Z', `reject: ${js({ s: r.status, o: r.stdout.slice(0, 300), c: f.shutdowns() })}`);
  }, 60000);
  // A state root whose names cannot be listed while the lookup of a child path works (the shape of a directory without
  // the read bit): chmod 0o311 where it takes effect, and a preloaded fs wrapper (the module the script reads its
  // directory listings from) for root, where the mode is ignored. Returns the extra environment of the child and a restore.
  const denyListing = (f, teamDir) => {
    if (process.getuid && process.getuid() !== 0) {
      chmodSync(teamDir, 0o311);
      return { env: {}, restore: () => chmodSync(teamDir, 0o755) };
    }
    const preload = join(f.dir, 'deny-readdir.cjs');
    writeFileSync(preload, "const fs = require('node:fs');\nconst real = fs.readdirSync;\nfs.readdirSync = function (p, ...rest) {\n  if (String(p) === process.env.DENY_READDIR) { const e = new Error(`EACCES: permission denied, scandir '${p}'`); e.code = 'EACCES'; throw e; }\n  return real.call(this, p, ...rest);\n};\n");
    return { env: { NODE_OPTIONS: `--require=${preload}`, DENY_READDIR: teamDir }, restore: () => {} };
  };
  // A late team: its state carries a suffixed name of the task (the predicted name was taken when it started), the
  // recorded name has no state, the record still carries the predicted name.
  const lateTeamState = (teamDir, id, lifecycle = 'active') => {
    const dir = join(teamDir, `ptask-${id}-x-2`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), `${js({ name: `ptask-${id}-x-2`, task: `ptask-${id} x`, lifecycle_state: lifecycle })}\n`);
    return dir;
  };
  const lateRecord = (id, f, extra = {}) => ({ id, team: `ptask-${id}-x`, start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: `ptask-${id} x`, rejected: '2026-01-01T03:00:00.000Z', ...extra });
  it('(F11) sweep with a state root whose names cannot be listed while the recorded name looks up fine: a late team under a suffixed name is not judged by the recorded name alone - stamped and unstamped records are kept team_state_unavailable (exit 5), nothing is shut down, stamped or written, and the opportunistic sweep logs the kept reason', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    const late = [lateTeamState(teamDir, 'aa777001'), lateTeamState(teamDir, 'aa777002')];
    f.put('aa777001', lateRecord('aa777001', f, { cleaned: '2026-01-01T03:05:00.000Z' }));
    f.put('aa777002', lateRecord('aa777002', f));
    // a stamped record whose recorded name has its own finished state: the stamp is void (the state is there), but the listing that would settle it fails - kept, not removed on a lookup that decides nothing
    const own = join(teamDir, 'ptask-aa777007-x');
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'config.json'), `${js({ name: 'ptask-aa777007-x', task: 'ptask-aa777007 x', lifecycle_state: 'stopped' })}\n`);
    f.put('aa777007', lateRecord('aa777007', f, { cleaned: '2026-01-01T03:05:00.000Z' }));
    const deny = denyListing(f, teamDir);
    try {
      const dry = f.run(['sweep'], f.scenario({}), deny.env);
      const od = JSON.parse(dry.stdout);
      check(dry.status === 5 && ['aa777001', 'aa777002', 'aa777007'].every((id) => od.plan.some((x) => x.id === id && x.action === 'kept' && x.reason === 'team_state_unavailable')), `dry run: ${js({ s: dry.status, o: od, e: dry.stderr.slice(0, 300) })}`);
      const r = f.run(['sweep', '--tak'], f.scenario({}), deny.env);
      const out = JSON.parse(r.stdout);
      check(r.status === 5 && out.removed.length === 0 && out.preserved.length === 0 && out.failed.length === 0 && out.plan.every((x) => x.action === 'kept' && x.reason === 'team_state_unavailable'), `sweep --tak: ${js({ s: r.status, o: out })}`);
      check(f.shutdowns().length === 0, `shutdowns: ${js(f.shutdowns())}`);
      check(f.task('aa777001').cleaned === '2026-01-01T03:05:00.000Z' && f.task('aa777002').cleaned === undefined && f.task('aa777002').rejected === '2026-01-01T03:00:00.000Z', `a record was written: ${js({ a: f.task('aa777001'), b: f.task('aa777002') })}`);
      check(late.every((d) => existsSync(d)) && existsSync(own), 'a team state was removed');
      f.run(['list'], f.scenario({}), deny.env);
      const sweepLog = () => { try { return readFileSync(join(f.tasks, 'sweep.log'), 'utf8'); } catch { return ''; } };
      check(await waitFor(() => /auto cleanup of aa777001: kept \(team_state_unavailable\)/.test(sweepLog()), 10000), `sweep log: ${sweepLog().slice(-600)}`);
    } finally { deny.restore(); }
  }, 60000);
  it('(F12) reject and kill over a state root whose names cannot be listed, with a late team under a suffixed name: a repeated reject over a stamped record and a reject over an unstamped one record the decision but shut nothing down by the recorded name (exit 1, skipped, the stamp untouched), kill refuses before the killed stamp (exit 1)', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    const late = ['aa777003', 'aa777004', 'aa777005'].map((id) => lateTeamState(teamDir, id));
    f.put('aa777003', lateRecord('aa777003', f, { cleaned: '2026-01-01T03:05:00.000Z' }));
    f.put('aa777004', lateRecord('aa777004', f));
    f.put('aa777005', lateRecord('aa777005', f, { rejected: undefined }));
    const deny = denyListing(f, teamDir);
    try {
      for (const id of ['aa777003', 'aa777004']) {
        const r = f.run(['reject', id], f.scenario({}), deny.env);
        const out = JSON.parse(r.stdout);
        check(r.status === 1 && out.cleaned === false && out.shutdown && out.shutdown.outcome === 'skipped' && /cannot be listed/.test(out.shutdown.detail), `reject ${id}: ${js({ s: r.status, o: r.stdout.slice(0, 400), e: r.stderr.slice(0, 200) })}`);
        const z = f.task(id);
        check(typeof z.rejected === 'string' && z.rejected !== '2026-01-01T03:00:00.000Z' && z.cleaned === (id === 'aa777003' ? '2026-01-01T03:05:00.000Z' : undefined), `the record ${id}: ${js(z)}`);
      }
      const k = f.run(['kill', 'aa777005'], f.scenario({}), deny.env);
      check(k.status === 1 && /cannot be listed/.test(k.stderr) && f.task('aa777005').killed === undefined, `kill: ${js({ s: k.status, e: k.stderr.slice(0, 300), z: f.task('aa777005') })}`);
      check(f.shutdowns().length === 0, `shutdowns: ${js(f.shutdowns())}`);
      check(late.every((d) => existsSync(d)), 'a late team state was removed');
    } finally { deny.restore(); }
  }, 60000);
  it('(F13) a shutdown that removes the recorded name does not stamp cleaned while the names of the state root cannot be listed: the base state of the task is its own and finished, the shutdown removes it, but a suffixed state cannot be ruled out - the row fails (exit 1), the record stays unstamped, and the next sweep keeps it as team_state_unavailable', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    const base = join(teamDir, 'ptask-aa777006-x');
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, 'config.json'), `${js({ name: 'ptask-aa777006-x', task: 'ptask-aa777006 x', lifecycle_state: 'stopped' })}\n`);
    f.put('aa777006', lateRecord('aa777006', f));
    const deny = denyListing(f, teamDir);
    try {
      const r = f.run(['sweep', '--tak'], f.scenario({}), { ...deny.env, OMC_FAKE_TEAM_DIR: teamDir });
      const out = JSON.parse(r.stdout);
      check(r.status === 1 && out.removed.length === 0 && out.failed.length === 1 && out.failed[0].id === 'aa777006', `sweep --tak: ${js({ s: r.status, o: out, e: r.stderr.slice(0, 300) })}`);
      check(f.shutdowns().length === 1 && !existsSync(base), `shutdowns: ${js(f.shutdowns())}`);
      check(f.task('aa777006').cleaned === undefined, `cleaned stamped over an unknown listing: ${js(f.task('aa777006'))}`);
      const again = f.run(['sweep'], f.scenario({}), deny.env);
      check(again.status === 5 && JSON.parse(again.stdout).plan.some((x) => x.id === 'aa777006' && x.action === 'kept' && x.reason === 'team_state_unavailable'), `next sweep: ${js({ s: again.status, o: again.stdout.slice(0, 300) })}`);
      const r2 = f.run(['reject', 'aa777006'], f.scenario({}), { ...deny.env, OMC_FAKE_TEAM_DIR: teamDir });
      const out2 = JSON.parse(r2.stdout);
      check(r2.status === 1 && out2.cleaned !== true && out2.shutdown && out2.shutdown.outcome === 'skipped' && f.task('aa777006').cleaned === undefined, `reject: ${js({ s: r2.status, o: r2.stdout.slice(0, 300) })}`);
    } finally { deny.restore(); }
    const ok = f.run(['sweep'], f.scenario({}));
    check(ok.status === 0 && JSON.parse(ok.stdout).plan.some((x) => x.id === 'aa777006' && x.reason === 'below_age'), `with a listable root the record is judged on the evidence again: ${js({ s: ok.status, o: ok.stdout.slice(0, 300) })}`);
  }, 60000);
  // A state of the task found under a suffixed name is judged like the recorded one: lifecycle and heartbeats decide, an
  // undecidable one is unknown, and the dry run and --tak give the same decision for the same state.
  it('(F14) a late team under a suffixed name that lists fine is judged by its own state: starting, active and a live heartbeat keep the finished record in the dry run and with --tak alike (exit 5, no shutdown), an unreadable config is team_state_unavailable, a finished or provably dead state is kept wrong_team_target in both (never planned for removal and then refused), and reject and kill refuse by the recorded name', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    const cases = {
      aa888001: { want: 'team_state_active', make: (d) => writeFileSync(join(d, 'config.json'), js({ name: 'x', task: 'ptask-aa888001 x', lifecycle_state: 'starting' })) },
      aa888002: { want: 'team_state_active', make: (d) => writeFileSync(join(d, 'config.json'), js({ name: 'x', task: 'ptask-aa888002 x', lifecycle_state: 'active' })) },
      aa888003: { want: 'team_alive_heartbeat', make: (d) => {
        writeFileSync(join(d, 'config.json'), js({ name: 'x', task: 'ptask-aa888003 x', lifecycle_state: 'active' }));
        mkdirSync(join(d, 'workers', 'worker-1'), { recursive: true });
        writeFileSync(join(d, 'workers', 'worker-1', 'heartbeat.json'), js({ pid: process.pid, alive: true, turn_count: 1, last_turn_at: '2026-01-01T00:30:00.000Z' }));
      } },
      aa888004: { want: 'team_state_unavailable', make: (d) => writeFileSync(join(d, 'config.json'), '{"name": "x", "task": ') },
      aa888005: { want: 'wrong_team_target', make: (d) => writeFileSync(join(d, 'config.json'), js({ name: 'x', task: 'ptask-aa888005 x', lifecycle_state: 'stopped' })) },
      aa888006: { want: 'wrong_team_target', make: (d) => {
        writeFileSync(join(d, 'config.json'), js({ name: 'x', task: 'ptask-aa888006 x', lifecycle_state: 'active' }));
        mkdirSync(join(d, 'workers', 'worker-1'), { recursive: true });
        writeFileSync(join(d, 'workers', 'worker-1', 'heartbeat.json'), js({ pid: deadPid(), alive: false, turn_count: 3, last_turn_at: '2026-01-01T00:30:00.000Z' }));
      } },
    };
    const dirs = {};
    for (const [id, c] of Object.entries(cases)) {
      dirs[id] = join(teamDir, `ptask-${id}-x-2`);
      mkdirSync(dirs[id], { recursive: true });
      c.make(dirs[id]);
      f.put(id, lateRecord(id, f));
    }
    const seen = (o) => o.plan.map((x) => `${x.id}:${x.action}:${x.reason}`).sort();
    const dry = f.run(['sweep'], f.scenario({}));
    const od = JSON.parse(dry.stdout);
    for (const [id, c] of Object.entries(cases)) check(od.plan.some((x) => x.id === id && x.action === 'kept' && x.reason === c.want), `dry run ${id}: ${js({ s: dry.status, o: od, e: dry.stderr.slice(0, 300) })}`);
    check(dry.status === 5 && !od.plan.some((x) => x.action === 'would_remove'), `dry run status: ${js({ s: dry.status, o: od })}`);
    const r = f.run(['sweep', '--tak'], f.scenario({}));
    const out = JSON.parse(r.stdout);
    check(r.status === 5 && out.removed.length === 0 && out.preserved.length === 0 && out.failed.length === 0, `sweep --tak: ${js({ s: r.status, o: out, e: r.stderr.slice(0, 300) })}`);
    check(js(seen(out)) === js(seen(od)), `the dry run and --tak decide differently: ${js({ dry: seen(od), tak: seen(out) })}`);
    check(f.shutdowns().length === 0, `shutdowns: ${js(f.shutdowns())}`);
    check(Object.values(dirs).every((d) => existsSync(d)) && Object.keys(cases).every((id) => f.task(id).cleaned === undefined && f.task(id).rejected === '2026-01-01T03:00:00.000Z'), `a state or a record changed: ${js(Object.keys(cases).map((id) => f.task(id)))}`);
    // reject and kill by the recorded name: refused whatever the suffixed state says
    for (const id of ['aa888001', 'aa888005']) {
      const rr = f.run(['reject', id], f.scenario({}));
      const ro = JSON.parse(rr.stdout);
      check(rr.status === 1 && ro.shutdown && ro.shutdown.outcome === 'skipped' && ro.cleaned === false, `reject ${id}: ${js({ s: rr.status, o: rr.stdout.slice(0, 300), e: rr.stderr.slice(0, 200) })}`);
    }
    const k = f.run(['kill', 'aa888001'], f.scenario({}));
    check(k.status === 1 && f.task('aa888001').killed === undefined && f.shutdowns().length === 0 && Object.values(dirs).every((d) => existsSync(d)), `kill: ${js({ s: k.status, e: k.stderr.slice(0, 300) })}`);
    // the opportunistic sweep keeps them too and logs the reason
    f.run(['list'], f.scenario({}));
    const sweepLog = () => { try { return readFileSync(join(f.tasks, 'sweep.log'), 'utf8'); } catch { return ''; } };
    check(await waitFor(() => /auto cleanup of aa888001: kept \(team_state_active\)/.test(sweepLog()) && /auto cleanup of aa888005: kept \(wrong_team_target\)/.test(sweepLog()), 10000), `sweep log: ${sweepLog().slice(-600)}`);
    check(f.shutdowns().length === 0 && Object.values(dirs).every((d) => existsSync(d)), 'the opportunistic sweep removed a state');
  }, 120000);
  const CORRUPT_FILES = {
    aa000001: '{"id": "aa000001", "team": ',
    aa000002: '',
    aa000003: '[]',
    aa000004: '{"team":"ptask-aa000004-x","rejected":"2026-01-01T03:00:00.000Z"}',
    aa000005: 'null',
    aa000006: '"text"',
  };
  const putCorrupt = (f) => {
    mkdirSync(f.tasks, { recursive: true });
    for (const [id, text] of Object.entries(CORRUPT_FILES)) writeFileSync(join(f.tasks, `${id}.json`), text);
  };
  const corruptIntact = (f) => Object.entries(CORRUPT_FILES).every(([id, text]) => readFileSync(join(f.tasks, `${id}.json`), 'utf8') === text);
  it('(F3) sweep with a corrupt or non-record task file in the list: the file is reported as failed (exit 1, named), the rest of the list is still processed, the file stays untouched; a file that vanished (race with another cleanup) is no failure', async () => {
    const f = fixture();
    const teamDir = await teamDirOf(f);
    putCorrupt(f);
    f.put('bb000001', { id: 'bb000001', team: 'ptask-bb000001-gone', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'x', rejected: '2026-01-01T03:00:00.000Z' });
    // a listed file that is not there any more when it is read: a dangling link
    symlinkSync(join(f.dir, 'nowhere.json'), join(f.tasks, 'cc000001.json'));
    const dry = f.run(['sweep'], f.scenario({}));
    const od = JSON.parse(dry.stdout);
    check(dry.status === 1 && od.failed.length === Object.keys(CORRUPT_FILES).length && od.failed.every((x) => x.action === 'failed' && /task file/.test(x.detail) && x.detail.includes(x.id)), `dry run: ${js({ s: dry.status, o: od })}`);
    check(od.plan.some((x) => x.id === 'bb000001' && x.action === 'would_remove'), `the good record is still planned: ${js(od.plan)}`);
    const r = f.run(['sweep', '--tak'], f.scenario({}), { OMC_FAKE_TEAM_DIR: teamDir });
    const out = JSON.parse(r.stdout);
    check(r.status === 1, `sweep exit code ${r.status}, err ${r.stderr.slice(0, 300)}`);
    check(js(out.failed.map((x) => x.id).sort()) === js(Object.keys(CORRUPT_FILES).sort()), `failed: ${js(out.failed)}`);
    check(out.removed.length === 1 && out.removed[0].id === 'bb000001' && typeof f.task('bb000001').cleaned === 'string', `the later task was not processed: ${js({ removed: out.removed, z: f.task('bb000001') })}`);
    check(f.shutdowns().length === 1, `shutdowns: ${js(f.shutdowns())}`);
    check(corruptIntact(f), 'a corrupt file was changed or removed');
    check(/aa000001/.test(r.stderr) && /corrupt/.test(r.stderr), `stderr: ${r.stderr.slice(0, 400)}`);
    // only the vanished file: no failure
    const g = fixture();
    mkdirSync(g.tasks, { recursive: true });
    symlinkSync(join(g.dir, 'nowhere.json'), join(g.tasks, 'cc000001.json'));
    const rg = g.run(['sweep', '--tak'], g.scenario({}));
    check(rg.status === 0 && js(JSON.parse(rg.stdout).failed) === '[]', `a vanished file: ${js({ s: rg.status, o: rg.stdout.slice(0, 300) })}`);
  }, 120000);
  it('(F4) the other readers of a task file do not take a corrupt one for a missing one: status, result, kill and reject exit 1 naming the task (not the usage code 2), list prints an error row and exits 1, _start ends 1, nothing is shut down and the file stays', async () => {
    const f = fixture();
    putCorrupt(f);
    f.put('bb000001', { id: 'bb000001', team: 'ptask-bb000001-gone', start: '2026-01-01T00:00:00.000Z', cwd: f.cwd, text: 'x', rejected: '2026-01-01T03:00:00.000Z' });
    for (const id of Object.keys(CORRUPT_FILES)) {
      for (const command of ['status', 'result', 'kill', 'reject', '_start']) {
        const r = f.run([command, id], f.scenario({}));
        check(r.status === 1 && r.stderr.includes(id) && /task file/.test(r.stderr) && r.stdout === '', `${command} ${id}: ${js({ s: r.status, o: r.stdout.slice(0, 200), e: r.stderr.slice(0, 300) })}`);
      }
    }
    check(f.shutdowns().length === 0 && f.omcCalls().length === 0, `omc was called: ${js(f.omcCalls())}`);
    check(corruptIntact(f), 'a corrupt file was changed or removed');
    const l = f.run(['list'], f.scenario({}));
    const rows = JSON.parse(l.stdout);
    check(l.status === 1 && Object.keys(CORRUPT_FILES).every((id) => rows.some((x) => x.id === id && /task file/.test(x.error))), `list: ${js({ s: l.status, o: rows })}`);
    check(rows.some((x) => x.id === 'bb000001' && x.status === 'rejected'), `the good row is listed: ${js(rows)}`);
    // the detached sweep of the list reports each corrupt record and still removes the good one
    const sweepLog = () => { try { return readFileSync(join(f.tasks, 'sweep.log'), 'utf8'); } catch { return ''; } };
    check(await waitFor(() => /auto cleanup of aa000001: failed/.test(sweepLog()) && /auto cleanup of aa000005: failed/.test(sweepLog()), 10000), `sweep log: ${sweepLog().slice(-600)}`);
    check(await waitFor(() => typeof (f.task('bb000001') || {}).cleaned === 'string', 10000), `the good record was not cleaned: ${js(f.task('bb000001'))}`);
    check(corruptIntact(f), 'the opportunistic sweep changed a corrupt file');
  }, 120000);
});
