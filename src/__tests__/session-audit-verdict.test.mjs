// Session audit verdict: the critic's answer is checked against the control token of pending.json and
// written to verdict.md and latest.json. Fixtures only; no model is called.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BUNDLE = fileURLToPath(new URL('../../scripts/session-audit-bundle.mjs', import.meta.url));
const VERDICT = fileURLToPath(new URL('../../scripts/session-audit-verdict.mjs', import.meta.url));
const RUN = fileURLToPath(new URL('../../scripts/run.cjs', import.meta.url));
const TRACKER = fileURLToPath(new URL('../../scripts/subagent-tracker.mjs', import.meta.url));
const SID = 'sess-verdict';
const ts = (n) => `2026-12-18T09:00:0${n}.000Z`;

let root;
let cfg;
let work;
let stateDir;
let token;

function env(extra = {}) {
  const base = { ...process.env, CLAUDE_CONFIG_DIR: cfg, HOME: root, NODE_ENV: 'test' };
  delete base.CLAUDE_PLUGIN_ROOT;
  return { ...base, OMC_STATE_DIR: stateDir, ...extra };
}

function verdict(args, input, extraEnv) {
  return spawnSync(process.execPath, [VERDICT, ...args], { encoding: 'utf8', cwd: work, input, env: env(extraEnv), timeout: 60000 });
}

let auditRoot; // <state root>/audits, from the bundle path the script reported
const auditDir = () => join(auditRoot, SID);
const latestFile = () => join(auditRoot, 'latest.json');

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'audit-verdict-'));
  cfg = join(root, 'claude');
  work = join(root, 'work');
  stateDir = join(root, 'state');
  mkdirSync(work, { recursive: true });
  const dir = join(cfg, 'projects', 'p');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${SID}.jsonl`), [
    JSON.stringify({ type: 'user', sessionId: SID, timestamp: ts(1), message: { role: 'user', content: 'Napraw sumę.' } }),
  ].join('\n') + '\n');
  const made = spawnSync(process.execPath, [BUNDLE, '--session', SID, '--cwd', work], { encoding: 'utf8', env: env(), timeout: 60000 });
  expect(made.status, made.stderr).toBe(0);
  const summary = JSON.parse(made.stdout);
  token = summary.controlToken;
  auditRoot = dirname(dirname(summary.bundlePath));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const answer = (verdictWord, tok = token, summary = 'The test does not cover the zero case.') => [
  `TOKEN: ${tok}`,
  `VERDICT: ${verdictWord}`,
  `SUMMARY: ${summary}`,
  'SOURCE: sum.js:1',
].join('\n');

describe('session audit verdict', () => {
  it('writes verdict.md and latest.json (consumed false) for a right token and VERDICT: ITERATE', () => {
    const r = verdict(['--session', SID, '--cwd', work], answer('ITERATE'));
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'ok', verdict: 'ITERATE' });
    expect(readFileSync(join(auditDir(), 'verdict.md'), 'utf8')).toContain('VERDICT: ITERATE');
    const latest = JSON.parse(readFileSync(latestFile(), 'utf8'));
    expect(latest).toEqual({ sessionId: SID, verdictPath: join(auditDir(), 'verdict.md'), verdict: 'ITERATE', publishedAt: expect.any(String), consumed: false });
    expect(Date.now() - Date.parse(latest.publishedAt)).toBeLessThan(60000);
  });

  it('accepts the four verdict words of the audit profile', () => {
    for (const word of ['OKAY', 'REJECT', 'INSUFFICIENT_EVIDENCE']) {
      const r = verdict(['--session', SID, '--cwd', work], answer(word));
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout).verdict).toBe(word);
    }
  });

  it('refuses an answer without the token: status invalid, exit 3, latest.json unchanged', () => {
    rmSync(latestFile(), { force: true });
    const r = verdict(['--session', SID, '--cwd', work], answer('OKAY', 'not-the-token'));
    expect(r.status).toBe(3);
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'invalid' });
    expect(existsSync(latestFile())).toBe(false);
  });

  it('refuses a verdict outside the four words: status invalid, exit 3, no latest.json', () => {
    rmSync(latestFile(), { force: true });
    const r = verdict(['--session', SID, '--cwd', work], answer('LGTM'));
    expect(r.status).toBe(3);
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'invalid' });
    expect(existsSync(latestFile())).toBe(false);
  });

  it('cuts advice of 5000 characters to 2000 in verdict.md and keeps the TOKEN and VERDICT lines', () => {
    const filler = Array.from({ length: 5000 / 50 }, (_, i) => `detail line ${i} with some plain words in it`).join('\n');
    const r = verdict(['--session', SID, '--cwd', work], `${answer('REJECT', token, 'Long advice follows.')}\n${filler}`);
    expect(r.status, r.stderr).toBe(0);
    const written = readFileSync(join(auditDir(), 'verdict.md'), 'utf8');
    expect(written.length).toBeLessThanOrEqual(2000);
    expect(written).toContain(`TOKEN: ${token}`);
    expect(written).toContain('VERDICT: REJECT');
  });

  it('reads the answer from --in <file> the same way', () => {
    const file = join(root, 'answer.txt');
    writeFileSync(file, answer('OKAY'));
    const r = verdict(['--session', SID, '--cwd', work, '--in', file]);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).verdict).toBe('OKAY');
  });

  it('SubagentStop with the verdict gate accepts token-validated audit verdicts', () => {
    const hook = (payload) => spawnSync(process.execPath, [RUN, TRACKER, 'stop'], {
      encoding: 'utf8', cwd: work, input: JSON.stringify(payload), env: env({ OMC_VERDICT_GATE: '1', OMC_VERDICT_GATE_AGENTS: 'critic' }), timeout: 60000,
    });
    for (const word of ['OKAY', 'INSUFFICIENT_EVIDENCE']) {
      rmSync(join(auditDir(), 'verdict.md'), { force: true });
      const r = hook({ hook_event_name: 'SubagentStop', session_id: SID, cwd: work, agent_type: 'oh-my-claudecode:critic', last_assistant_message: answer(word) });
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout).decision).not.toBe('block');
      expect(readFileSync(join(auditDir(), 'verdict.md'), 'utf8')).toContain(`VERDICT: ${word}`);
    }
    const invalid = hook({ hook_event_name: 'SubagentStop', session_id: SID, cwd: work, agent_type: 'oh-my-claudecode:critic', last_assistant_message: answer('OKAY', 'wrong-token') });
    expect(JSON.parse(invalid.stdout).decision).toBe('block');
  });

  it('SubagentStop through run.cjs and the tracker: the critic payload with the token writes verdict.md; another agent writes nothing', () => {
    rmSync(join(auditDir(), 'verdict.md'), { force: true });
    const hook = (payload) => spawnSync(process.execPath, [RUN, TRACKER, 'stop'], {
      encoding: 'utf8', cwd: work, input: JSON.stringify(payload), env: env(), timeout: 60000,
    });
    const other = hook({ hook_event_name: 'SubagentStop', session_id: SID, cwd: work, agent_type: 'oh-my-claudecode:executor', last_assistant_message: answer('OKAY') });
    expect(other.status).toBe(0);
    expect(existsSync(join(auditDir(), 'verdict.md'))).toBe(false);
    const critic = hook({ hook_event_name: 'SubagentStop', session_id: SID, cwd: work, agent_type: 'oh-my-claudecode:critic', last_assistant_message: answer('OKAY') });
    expect(critic.status, critic.stderr).toBe(0);
    expect(readFileSync(join(auditDir(), 'verdict.md'), 'utf8')).toContain('VERDICT: OKAY');
  });
});
