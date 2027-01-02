// Session audit bundle: the transcript reader and the bundle script, end to end, with fixtures only.
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BUNDLE = fileURLToPath(new URL('../../scripts/session-audit-bundle.mjs', import.meta.url));
const SID = 'sess-0001';
// Text of exactly n characters made of words and spaces (a run of 40+ word characters is a token and gets masked).
const wordsOf = (n) => Array.from({ length: n }, (_, i) => (i % 30 === 29 ? ' ' : 'a')).join('');
const ts = (n) => `2026-12-18T09:00:0${n}.000Z`;
const line = (o) => JSON.stringify(o);

// Main transcript: 3 user requests, 2 assistant texts with a marker, 1 thinking block, 2 tool calls with results (one result 5000 chars).
function mainTranscript(extraAssistant = []) {
  return [
    line({ type: 'user', sessionId: SID, timestamp: ts(1), message: { role: 'user', content: 'Napraw test sum.' } }),
    line({ type: 'assistant', sessionId: SID, timestamp: ts(2), message: { id: 'msg_1', role: 'assistant', content: [{ type: 'thinking', thinking: 'private reasoning' }, { type: 'text', text: 'ASSISTANT_PROSE_MARKER plan' }], usage: { input_tokens: 10, output_tokens: 4 } } }),
    line({ type: 'assistant', sessionId: SID, timestamp: ts(2), message: { id: 'msg_2', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'sum.js' } }] } }),
    line({ type: 'user', sessionId: SID, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: wordsOf(5000) }] } }),
    line({ type: 'user', sessionId: SID, timestamp: ts(4), message: { role: 'user', content: 'Dodaj test dla zera.' } }),
    line({ type: 'assistant', sessionId: SID, timestamp: ts(5), message: { id: 'msg_3', role: 'assistant', content: [{ type: 'text', text: 'ASSISTANT_PROSE_MARKER two' }, { type: 'tool_use', id: 'tu_2', name: 'Bash', input: { command: 'npm test' } }] } }),
    line({ type: 'user', sessionId: SID, timestamp: ts(6), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_2', content: 'ok' }] } }),
    line({ type: 'user', sessionId: SID, timestamp: ts(7), message: { role: 'user', content: 'Zatwierdz zmiany.' } }),
    ...extraAssistant,
  ].join('\n') + '\n';
}

// Text of a bundle field: long free text is stored as an array of chunks (lines stay under 2000 characters).
const textOf = (value) => (Array.isArray(value) ? value.join('') : String(value ?? ''));

let root;
let cfg;
let work;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'audit-bundle-'));
  cfg = join(root, 'claude');
  work = join(root, 'work');
  mkdirSync(work, { recursive: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// Runs the bundle script with an isolated config dir and state dir (the caller's OMC_STATE_DIR never leaks in).
function run(args, { env = {}, cwd = work } = {}) {
  const base = { ...process.env, CLAUDE_CONFIG_DIR: cfg, HOME: root, NODE_ENV: 'test' };
  delete base.OMC_STATE_DIR;
  delete base.CLAUDE_PLUGIN_ROOT;
  delete base.OMC_PRIVATE_TAGS;
  return spawnSync(process.execPath, [BUNDLE, ...args], { encoding: 'utf8', cwd, env: { ...base, ...env }, timeout: 60000 });
}

function writeSessionTranscript(sessionId, content, projectDir = 'proj-a') {
  const dir = join(cfg, 'projects', projectDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.jsonl`), content);
  return dir;
}

describe('session audit bundle', () => {
  it('writes the main transcript requests verbatim, one trace entry per tool call, and truncates a 5000-character result to 1500', () => {
    const stateDir = join(root, 'state-main');
    writeSessionTranscript(SID, mainTranscript());
    const r = run(['--session', SID, '--cwd', work], { env: { OMC_STATE_DIR: stateDir } });
    expect(r.status, r.stderr).toBe(0);
    const summary = JSON.parse(r.stdout);
    const bundle = JSON.parse(readFileSync(summary.bundlePath, 'utf8'));
    expect(bundle.userRequests.map((q) => textOf(q.text))).toEqual(['Napraw test sum.', 'Dodaj test dla zera.', 'Zatwierdz zmiany.']);
    expect(bundle.trace).toHaveLength(2);
    expect(bundle.trace[0]).toMatchObject({ tool: 'Read', resultChars: 5000, truncatedChars: 3500 });
    expect(readFileSync(summary.bundlePath, 'utf8')).not.toContain('ASSISTANT_PROSE_MARKER');
    expect(readFileSync(summary.bundlePath, 'utf8')).not.toContain('private reasoning');
    expect(r.stdout).not.toContain('Napraw test sum.');
    expect(summary.controlToken).toMatch(/^[0-9a-f]{16}$/);
    expect(bundle.controlToken).toBe(summary.controlToken);
    expect(bundlePathIsUnder(summary.bundlePath, stateDir)).toBe(true);
    expect(r.stdout.length).toBeLessThan(2000);
  });

  it('adds subagent transcript entries with an agent field; the main Agent call is one entry', () => {
    const sid = 'sess-sub';
    const dir = writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Zlec zadanie.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'agent_1', name: 'Agent', input: { subagent_type: 'executor' } }] } }),
    ].join('\n') + '\n');
    mkdirSync(join(dir, sid, 'subagents'), { recursive: true });
    writeFileSync(join(dir, sid, 'subagents', 'agent-a1.jsonl'), [
      line({ type: 'assistant', sessionId: sid, isSidechain: true, timestamp: ts(3), message: { id: 's1', role: 'assistant', content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: 'a.js' } }] } }),
      line({ type: 'assistant', sessionId: sid, isSidechain: true, timestamp: ts(4), message: { id: 's2', role: 'assistant', content: [{ type: 'tool_use', id: 'e2', name: 'Edit', input: { file_path: 'b.js' } }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-sub') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(bundle.trace).toHaveLength(3);
    expect(bundle.trace.filter((e) => e.agent).length).toBe(2);
    expect(bundle.trace.filter((e) => e.agent).every((e) => e.tool === 'Edit')).toBe(true);
  });

  it('masks secrets in tool results before the file is written', () => {
    const sid = 'sess-secret';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Sprawdz klucz.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'env' } }] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'KEY=sk-ant-abc123def456' }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-secret') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(text).not.toContain('abc123def456');
    expect(text).toContain('KEY=***');
  });

  it('withholds tool results read from credential paths', () => {
    const sid = 'sess-cred-read';
    const credWork = join(root, 'work-cred');
    mkdirSync(credWork, { recursive: true });
    writeFileSync(join(credWork, '.env'), 'DATABASE_PASSWORD=local-db-secret-37\n');
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Sprawdz konfiguracje.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '.env' } }] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'DATABASE_PASSWORD=local-db-secret-37' }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', credWork], { env: { OMC_STATE_DIR: join(root, 'state-cred-read') } });
    expect(r.status, r.stderr).toBe(0);
    const bundleText = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(bundleText).not.toContain('local-db-secret-37');
    const bundle = JSON.parse(bundleText);
    expect(bundle.trace.map((e) => [e.tool, e.resultWithheld === true, e.resultChars])).toEqual([['Read', true, 0]]);
  });

  it('withholds a Read by the key file names of the shared input, and keeps the other results', () => {
    const sid = 'sess-key-names';
    const keyWork = join(root, 'work-key-names');
    mkdirSync(keyWork, { recursive: true });
    const names = { '.env.local': true, '.envrc': true, '.env-prod': true, 'id_rsa_work': true, 'server.pem': true, 'id_rsa': true, 'id_rsa.bak': true, 'server.key': false, 'credentials.json': false };
    for (const name of Object.keys(names)) writeFileSync(join(keyWork, name), 'x\n');
    writeSessionTranscript(sid, Object.keys(names).flatMap((name, i) => [
      line({ type: 'assistant', sessionId: sid, timestamp: ts(i + 1), message: { id: `k${i}`, role: 'assistant', content: [{ type: 'tool_use', id: `u${i}`, name: 'Read', input: { file_path: name } }] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(i + 1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `u${i}`, content: 'file text' }] } }),
    ]).join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', keyWork], { env: { OMC_STATE_DIR: join(root, 'state-key-names') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(bundle.trace.map((e) => e.resultWithheld === true)).toEqual(Object.values(names));
  });

  it('withholds a Read of a protected path outside the repository', () => {
    const sid = 'sess-cred-read-outside';
    const credWork = join(root, 'work-cred-outside');
    mkdirSync(credWork, { recursive: true });
    const outside = join(root, 'outside-home', '.claude', 'settings.json');
    mkdirSync(dirname(outside), { recursive: true });
    writeFileSync(outside, '{"DATABASE_PASSWORD":"outsideSecret-37"}\n');
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Sprawdz konfiguracje globalna.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: outside } }] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: '{"DATABASE_PASSWORD":"outsideSecret-37"}' }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', credWork], { env: { OMC_STATE_DIR: join(root, 'state-cred-read-outside') } });
    expect(r.status, r.stderr).toBe(0);
    const bundleText = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(bundleText).not.toContain('outsideSecret-37');
    expect(JSON.parse(bundleText).trace.map((e) => [e.tool, e.resultWithheld === true])).toEqual([['Read', true]]);
  });

  it('collects a session-written deliverable in a sibling directory of the audit cwd', () => {
    const sid = 'sess-artifact-sibling';
    const repo = join(root, 'repo-sibling');
    mkdirSync(join(repo, 'src'), { recursive: true });
    mkdirSync(join(repo, 'reports'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    writeFileSync(join(repo, 'reports', 'result.md'), 'SIBLING_REPORT_BODY\n');
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Napisz raport.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: 'reports/result.md', content: 'SIBLING_REPORT_BODY\n' } }] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'File created successfully' }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', join(repo, 'src')], { env: { OMC_STATE_DIR: join(root, 'state-artifact-sibling') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(bundle.workspace.untracked.map((entry) => textOf(entry.path))).toContain('reports/result.md');
    expect(bundle.workspace.untracked.map((entry) => textOf(entry.content))).toContain('SIBLING_REPORT_BODY\n');
  });

  it('drops private tags and their text from the bundle only with OMC_PRIVATE_TAGS=1', () => {
    const sid = 'sess-private';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Deploy <private>secret plan</private> now.' } }),
    ].join('\n') + '\n');
    const on = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-private-on'), OMC_PRIVATE_TAGS: '1' } });
    expect(on.status, on.stderr).toBe(0);
    expect(readFileSync(JSON.parse(on.stdout).bundlePath, 'utf8')).not.toContain('secret plan');
    const off = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-private-off') } });
    expect(off.status, off.stderr).toBe(0);
    expect(readFileSync(JSON.parse(off.stdout).bundlePath, 'utf8')).toContain('secret plan');
  });

  it('drops private tags from a Bash result in the bundle only with OMC_PRIVATE_TAGS=1', () => {
    const sid = 'sess-private-result';
    writeSessionTranscript(sid, [
      line({ type: 'assistant', sessionId: sid, timestamp: ts(1), message: { id: 'msg_bash', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'cat config' } }], usage: { input_tokens: 1, output_tokens: 1 } } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: 'visible line <private>result secret</private> after' }] } }),
    ].join('\n') + '\n');
    const on = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-private-result-on'), OMC_PRIVATE_TAGS: '1' } });
    expect(on.status, on.stderr).toBe(0);
    const onBundle = readFileSync(JSON.parse(on.stdout).bundlePath, 'utf8');
    expect(onBundle).toContain('visible line');
    expect(onBundle).not.toContain('result secret');
    const off = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-private-result-off') } });
    expect(off.status, off.stderr).toBe(0);
    expect(readFileSync(JSON.parse(off.stdout).bundlePath, 'utf8')).toContain('result secret');
  });

  it('keeps every line of the bundle file under 2000 characters, even for an 8000-character request', () => {
    const sid = 'sess-long';
    const long = `${wordsOf(7980)} <tag> ${wordsOf(12)}`;
    writeSessionTranscript(sid, line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: long } }) + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-long') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    for (const l of text.split('\n')) expect(l.length).toBeLessThan(2000);
    const bundle = JSON.parse(text);
    expect(textOf(bundle.userRequests[0].text)).toBe(long);
    expect(text).not.toContain('<tag>');
  });

  it('writes the bundle under OMC_STATE_DIR and a missing transcript exits with code 2', () => {
    const stateDir = join(root, 'state-missing');
    const r = run(['--session', 'no-such-session', '--cwd', work], { env: { OMC_STATE_DIR: stateDir } });
    expect(r.status).toBe(2);
    expect(existsSync(stateDir)).toBe(false);
    expect(r.stderr).toMatch(/transcript/i);
  });

  it('reports a directory without git as not_git and a modified tracked file in workspace.diff', () => {
    const plain = join(root, 'plain');
    mkdirSync(plain, { recursive: true });
    const sid = 'sess-ws';
    writeSessionTranscript(sid, line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Hej.' } }) + '\n');
    const plainRun = run(['--session', sid, '--cwd', plain], { env: { OMC_STATE_DIR: join(root, 'state-ws1') } });
    expect(plainRun.status, plainRun.stderr).toBe(0);
    expect(JSON.parse(readFileSync(JSON.parse(plainRun.stdout).bundlePath, 'utf8')).workspace).toEqual({ kind: 'not_git' });

    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'changed-file.txt'), 'one\n');
    git('add', 'changed-file.txt');
    git('commit', '-q', '-m', 'base');
    writeFileSync(join(repo, 'changed-file.txt'), 'two\n');
    const repoRun = run(['--session', sid, '--cwd', repo], { env: { OMC_STATE_DIR: join(root, 'state-ws2') } });
    expect(repoRun.status, repoRun.stderr).toBe(0);
    const workspace = JSON.parse(readFileSync(JSON.parse(repoRun.stdout).bundlePath, 'utf8')).workspace;
    expect(workspace.kind).toBe('git');
    expect(textOf(workspace.diff)).toContain('changed-file.txt');
  });

  it('withholds the output of a Bash command that reads a key file, and masks secrets in Bash and Grep output', () => {
    const sid = 'sess-secrets';
    const call = (id, name, input) => line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: `m-${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
    const answer = (id, content) => line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Sprawdz konfiguracje.' } }),
      call('s1', 'Bash', { command: 'cat .env | head' }),
      answer('s1', 'DATABASE_PASSWORD=local-db-secret-37'),
      call('s2', 'Bash', { command: 'npm test' }),
      answer('s2', 'DATABASE_PASSWORD=local-db-secret-37\nplain line'),
      call('s3', 'Grep', { pattern: 'DATABASE_PASSWORD' }),
      answer('s3', 'config/app.env:1:DATABASE_PASSWORD=local-db-secret-37'),
      call('s4', 'Bash', { command: 'cat id' }),
      answer('s4', '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1\n-----END OPENSSH PRIVATE KEY-----'),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-secrets') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(text).not.toContain('local-db-secret-37');
    expect(text).not.toContain('AAAAB3NzaC1');
    const byTarget = Object.fromEntries(JSON.parse(text).trace.map((e) => [e.target, e]));
    expect(byTarget['cat .env | head']).toMatchObject({ resultWithheld: true, resultChars: 0 });
    expect(textOf(byTarget['npm test'].result)).toContain('plain line');
  });

  it('keeps the start and the end of a long tool result, where a test run reports its failures', () => {
    const sid = 'sess-head-tail';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Uruchom testy.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'h1', role: 'assistant', content: [{ type: 'tool_use', id: 'ht', name: 'Bash', input: { command: 'npm test' } }] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ht', content: `START ${wordsOf(3000)} FAILED 2 tests` }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-head-tail') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    const entry = bundle.trace.find((e) => e.target === 'npm test');
    expect(entry.resultChars).toBeGreaterThan(1500);
    expect(textOf(entry.result)).toContain('START');
    expect(textOf(entry.result)).toContain('FAILED 2 tests');
  });

  it('keeps the opening request and then the newest requests that fit the budget', () => {
    const sid = 'sess-requests';
    writeSessionTranscript(sid, Array.from({ length: 5 }, (_, i) => line({ type: 'user', sessionId: sid, timestamp: ts(i + 1), message: { role: 'user', content: `${i}${wordsOf(7999)}` } })).join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-requests') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(bundle.userRequests.map((q) => textOf(q.text)[0])).toEqual(['0', '3', '4']);
    expect(bundle.droppedRequests).toBe(2);
  });

  it('judges a repository under .claude/worktrees by its own components, so a plain command keeps its result', () => {
    const wt = join(root, 'claude-wt', '.claude', 'worktrees', 'w1');
    mkdirSync(wt, { recursive: true });
    const sid = 'sess-worktree';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Testy.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'w1', role: 'assistant', content: [{ type: 'tool_use', id: 'wt1', name: 'Bash', input: { command: 'npm test' } }] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'wt1', content: 'all 12 passed' }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', wt], { env: { OMC_STATE_DIR: join(root, 'state-worktree') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    const entry = bundle.trace.find((e) => e.target === 'npm test');
    expect(entry.resultWithheld).toBeUndefined();
    expect(textOf(entry.result)).toContain('all 12 passed');
  });

  it('takes commit SHAs only from the output of a git commit call, not from git log', () => {
    const repo = join(root, 'repo-log-sha');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    git('init', '-q');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    git('add', 'base.txt');
    git('commit', '-q', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD').trim();
    const sid = 'sess-log-sha';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Pokaz historie.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'l1', role: 'assistant', content: [{ type: 'tool_use', id: 'lg', name: 'Bash', input: { command: 'git log -1' } }] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'lg', content: `commit ${baseSha}\n    base` }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', repo], { env: { OMC_STATE_DIR: join(root, 'state-log-sha') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(bundle.artifactSnapshots.map((s) => textOf(s.path))).not.toContain('base.txt');
  });

  it('includes capped, masked contents of untracked files in the git workspace', () => {
    const repo = join(root, 'repo-untracked');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'tracked.txt'), 'base\n');
    git('add', 'tracked.txt');
    git('commit', '-q', '-m', 'base');
    writeFileSync(join(repo, 'new-file.js'), 'export const answer = 42;\nconst api_key = "sk-ant-api03-abcdefghijklmnop";\n');
    writeFileSync(join(repo, 'big.txt'), 'word '.repeat(8000));
    const sid = 'sess-untracked';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Dodaj plik.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: 'new-file.js' } }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', repo], { env: { OMC_STATE_DIR: join(root, 'state-untracked') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    const bundle = JSON.parse(text);
    expect(bundle.workspace.kind).toBe('git');
    const file = bundle.workspace.untracked.find((entry) => textOf(entry.path) === 'new-file.js');
    expect(file).toBeDefined();
    expect(textOf(file.content)).toContain('export const answer = 42;');
    expect(textOf(file.content)).toContain('const api_key = "***"');
    expect(textOf(file.content)).not.toContain('abcdefghijklmnop');
    expect(text).not.toContain('abcdefghijklmnop');
    const big = bundle.workspace.untracked.find((entry) => textOf(entry.path) === 'big.txt');
    expect(big).toBeDefined();
    expect(big.truncatedChars).toBeGreaterThan(0);
    expect(textOf(big.content).length).toBeLessThanOrEqual(8000);
    for (const l of text.split('\n')) expect(l.length).toBeLessThan(2000);
  });

  it('includes capped, masked snapshots of session-written tracked files after they are committed', () => {
    const repo = join(root, 'repo-committed');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    git('add', 'base.txt');
    git('commit', '-q', '-m', 'base');
    const sid = 'sess-committed';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Dodaj plik i zatwierdz.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: 'committed.js' } }] } }),
    ].join('\n') + '\n');
    writeFileSync(join(repo, 'committed.js'), 'export const committedMarker = 7;\nconst api_key = "sk-ant-api03-abcdefghijklmnop";\n');
    git('add', 'committed.js');
    git('commit', '-q', '-m', 'session work');
    const r = run(['--session', sid, '--cwd', repo], { env: { OMC_STATE_DIR: join(root, 'state-committed') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    const bundle = JSON.parse(text);
    expect(textOf(bundle.workspace.diff)).toBe('');
    expect(bundle.workspace.untracked).toEqual([]);
    const snapshot = bundle.artifactSnapshots.find((entry) => textOf(entry.path) === 'committed.js');
    expect(snapshot).toBeDefined();
    expect(textOf(snapshot.content)).toContain('committedMarker = 7');
    expect(textOf(snapshot.content)).toContain('const api_key = "***"');
    expect(textOf(snapshot.content)).not.toContain('abcdefghijklmnop');
    expect(text).not.toContain('abcdefghijklmnop');
  });

  it('excludes generated audit files from the untracked evidence budget', () => {
    const repo = join(root, 'repo-generated-audit');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    git('add', 'base.txt');
    git('commit', '-q', '-m', 'base');
    const oldAudit = join(repo, '.omc', 'audits', 'sess-old');
    mkdirSync(oldAudit, { recursive: true });
    writeFileSync(join(oldAudit, 'bundle.json'), 'a'.repeat(40000));
    writeFileSync(join(oldAudit, 'pending.json'), 'b'.repeat(40000));
    const sid = 'sess-generated-audit';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Dodaj plik.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: 'src/new.js' } }] } }),
    ].join('\n') + '\n');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'new.js'), 'export const implementationMarker = 1;\n');
    const r = run(['--session', sid, '--cwd', repo]);
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    const paths = bundle.workspace.untracked.map((entry) => textOf(entry.path));
    expect(paths).toContain('src/new.js');
    expect(paths.some((path) => path.startsWith('.omc/audits/'))).toBe(false);
    const file = bundle.workspace.untracked.find((entry) => textOf(entry.path) === 'src/new.js');
    expect(textOf(file.content)).toContain('implementationMarker');
  });

  it('excludes credential files from untracked evidence and tracked artifact snapshots', () => {
    const repo = join(root, 'repo-credentials');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    git('add', 'base.txt');
    git('commit', '-q', '-m', 'base');
    writeFileSync(join(repo, '.env'), 'DATABASE_PASSWORD=fixturePwd-123!\n');
    writeFileSync(join(repo, '.env.local'), 'LOCAL_SECRET=fixtureLocal-456!\n');
    writeFileSync(join(repo, 'visible.js'), 'export const visibleMarker = 9;\n');
    writeFileSync(join(repo, '.env.tracked'), 'TRACKED_PASSWORD=trackedSecret-789!\n');
    git('add', '.env.tracked');
    git('commit', '-q', '-m', 'tracked env');
    writeFileSync(join(repo, 'base.txt'), 'base\nvisibleDiffMarker\n');
    writeFileSync(join(repo, '.env.tracked'), 'TRACKED_PASSWORD=trackedSecret-789!\nDIFF_PASSWORD=diffSecret-000!\n');
    const sid = 'sess-credentials';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Zapisz plik.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: '.env.tracked' } }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', repo], { env: { OMC_STATE_DIR: join(root, 'state-credentials') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    const bundle = JSON.parse(text);
    expect(text).not.toContain('fixturePwd-123!');
    expect(text).not.toContain('fixtureLocal-456!');
    expect(text).not.toContain('trackedSecret-789!');
    expect(text).not.toContain('diffSecret-000!');
    expect(textOf(bundle.workspace.diff)).toContain('visibleDiffMarker');
    const untracked = bundle.workspace.untracked.map((entry) => textOf(entry.path));
    expect(untracked).toContain('visible.js');
    expect(untracked).not.toContain('.env');
    expect(untracked).not.toContain('.env.local');
    const snapshots = bundle.artifactSnapshots.map((entry) => textOf(entry.path));
    expect(snapshots).not.toContain('.env.tracked');
  });

  it('keeps tracked diff contents when --cwd is a repository subdirectory', () => {
    const repo = join(root, 'repo-subdir-diff');
    mkdirSync(join(repo, 'src'), { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'src', 'app.js'), 'export const before = 1;\n');
    git('add', 'src/app.js');
    git('commit', '-q', '-m', 'base');
    writeFileSync(join(repo, 'src', 'app.js'), 'export const subdirDiffMarker = 2;\n');
    const sid = 'sess-subdir-diff';
    writeSessionTranscript(sid, line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Zmień plik.' } }) + '\n');
    const r = run(['--session', sid, '--cwd', join(repo, 'src')], { env: { OMC_STATE_DIR: join(root, 'state-subdir-diff') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(textOf(bundle.workspace.diff)).toContain('subdirDiffMarker');
  });

  it('anchors protected-directory filtering at the repository root for subdirectory cwds', () => {
    const repo = join(root, 'repo-subdir-protected');
    mkdirSync(join(repo, '.claude'), { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    git('add', 'base.txt');
    git('commit', '-q', '-m', 'base');
    writeFileSync(join(repo, '.claude', 'settings.json'), '{"DATABASE_PASSWORD":"subdirProtectedSecret-123!"}\n');
    const sid = 'sess-subdir-protected';
    writeSessionTranscript(sid, line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Sprawdź.' } }) + '\n');
    const r = run(['--session', sid, '--cwd', join(repo, '.claude')], { env: { OMC_STATE_DIR: join(root, 'state-subdir-protected') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(text).not.toContain('subdirProtectedSecret-123!');
  });

  it('resolves symlink cwd paths against the canonical repository root', () => {
    const repo = join(root, 'repo-symlink-protected');
    mkdirSync(join(repo, '.claude'), { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    git('add', 'base.txt');
    git('commit', '-q', '-m', 'base');
    writeFileSync(join(repo, '.claude', 'settings.json'), '{"DATABASE_PASSWORD":"symlinkProtectedSecret-123!"}\n');
    symlinkSync('.claude', join(repo, 'config-alias'));
    const sid = 'sess-symlink-protected';
    writeSessionTranscript(sid, line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Sprawdź.' } }) + '\n');
    const r = run(['--session', sid, '--cwd', join(repo, 'config-alias')], { env: { OMC_STATE_DIR: join(root, 'state-symlink-protected') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(text).not.toContain('symlinkProtectedSecret-123!');
  });

  it('excludes deleted files under protected directories from the audit diff', () => {
    const repo = join(root, 'repo-protected-delete');
    mkdirSync(join(repo, '.claude'), { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, '.claude', 'settings.json'), '{"DATABASE_PASSWORD":"deletedProtectedSecret-123!"}\n');
    git('add', '.claude/settings.json');
    git('commit', '-q', '-m', 'protected file');
    rmSync(join(repo, '.claude', 'settings.json'));
    const sid = 'sess-protected-delete';
    writeSessionTranscript(sid, line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Usuń plik.' } }) + '\n');
    const r = run(['--session', sid, '--cwd', repo], { env: { OMC_STATE_DIR: join(root, 'state-protected-delete') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(text).not.toContain('deletedProtectedSecret-123!');
    const bundle = JSON.parse(text);
    expect(textOf(bundle.workspace.diff)).not.toContain('settings.json');
  });

  it('captures committed Bash-generated artifacts for tool-less audits', () => {
    const repo = join(root, 'repo-bash-commit-artifact');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    git('init', '-q');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    git('add', 'base.txt');
    git('commit', '-q', '-m', 'base');
    writeFileSync(join(repo, 'report.md'), '# Generated report\ncommittedBashMarker\n');
    git('add', 'report.md');
    git('commit', '-q', '-m', 'report');
    const sha = git('rev-parse', '--short=8', 'HEAD').trim();
    const sid = 'sess-bash-commit-artifact';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Wygeneruj raport.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'printf ... > report.md && git add report.md && git commit -m report' } }] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: `[main ${sha}] report` }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', repo], { env: { OMC_STATE_DIR: join(root, 'state-bash-commit-artifact') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    const bundle = JSON.parse(text);
    expect(textOf(bundle.workspace.diff)).toBe('');
    expect(bundle.workspace.untracked).toEqual([]);
    const snapshot = bundle.artifactSnapshots.find((entry) => textOf(entry.path) === 'report.md');
    expect(snapshot, 'the committed Bash artifact is snapshotted').toBeDefined();
    expect(textOf(snapshot.content)).toContain('committedBashMarker');
  });

  it('snapshots session-written planning documents under .omc/plans without credentials', () => {
    const repo = join(root, 'repo-plan-artifact');
    mkdirSync(join(repo, '.omc', 'plans'), { recursive: true });
    writeFileSync(join(repo, '.omc', 'plans', 'prd-search.md'), '# Search PRD\nplanArtifactMarker\n');
    writeFileSync(join(repo, '.omc', 'plans', '.env'), 'PLAN_SECRET=planSecret-123!\n');
    const sid = 'sess-plan-artifact';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Zapisz plan.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [
        { type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: '.omc/plans/prd-search.md' } },
        { type: 'tool_use', id: 'w2', name: 'Write', input: { file_path: '.omc/plans/.env' } },
      ] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', repo], { env: { OMC_STATE_DIR: join(root, 'state-plan-artifact') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(text).not.toContain('planSecret-123!');
    const bundle = JSON.parse(text);
    const paths = bundle.artifactSnapshots.map((entry) => textOf(entry.path));
    expect(paths).toContain('.omc/plans/prd-search.md');
    expect(paths).not.toContain('.omc/plans/.env');
    const plan = bundle.artifactSnapshots.find((entry) => textOf(entry.path) === '.omc/plans/prd-search.md');
    expect(textOf(plan.content)).toContain('planArtifactMarker');
  });

  it('captures staged changes when the repository has no HEAD commit', () => {
    const repo = join(root, 'repo-unborn-head');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'app.js'), 'export const unbornHeadMarker = 3;\n');
    git('add', 'app.js');
    const sid = 'sess-unborn-head';
    writeSessionTranscript(sid, line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Dodaj plik.' } }) + '\n');
    const r = run(['--session', sid, '--cwd', repo], { env: { OMC_STATE_DIR: join(root, 'state-unborn-head') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(textOf(bundle.workspace.diff)).toContain('unbornHeadMarker');
  });

  it('snapshots session-written artifacts that git ignores', () => {
    const repo = join(root, 'repo-ignored-artifact');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, '.gitignore'), 'reports/\n');
    git('add', '.gitignore');
    git('commit', '-q', '-m', 'ignore reports');
    mkdirSync(join(repo, 'reports'), { recursive: true });
    writeFileSync(join(repo, 'reports', 'result.md'), 'ignoredArtifactMarker\n');
    const sid = 'sess-ignored-artifact';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Zapisz raport.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: 'reports/result.md' } }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', repo], { env: { OMC_STATE_DIR: join(root, 'state-ignored-artifact') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    const untracked = bundle.workspace.untracked.map((entry) => textOf(entry.path));
    expect(untracked).not.toContain('reports/result.md');
    const snapshot = bundle.artifactSnapshots.find((entry) => textOf(entry.path) === 'reports/result.md');
    expect(snapshot, 'the ignored session artifact is snapshotted').toBeDefined();
    expect(textOf(snapshot.content)).toContain('ignoredArtifactMarker');
  });

  it('keeps task notifications out of user requests and retains them as evidence', () => {
    const sid = 'sess-notify';
    const notification = '<task-notification>\n<task-id>bg1</task-id>\n<status>completed</status>\n<summary>Background agent finished.</summary>\n</task-notification>';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Pierwsza prosba.' } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(2), message: { role: 'user', content: notification } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: 'Druga prosba.' } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-notify') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(bundle.userRequests.map((q) => textOf(q.text))).toEqual(['Pierwsza prosba.', 'Druga prosba.']);
    expect(bundle.taskNotifications).toHaveLength(1);
    expect(textOf(bundle.taskNotifications[0].text)).toContain('<task-id>bg1</task-id>');
    expect(textOf(bundle.taskNotifications[0].text)).toContain('Background agent finished.');
  });

  it('takes a task notification from its origin alone: a record without the envelope is evidence, not a user request', () => {
    const sid = 'sess-notify-origin';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Pierwsza prosba.' } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(2), origin: { kind: 'task-notification' }, message: { role: 'user', content: 'Background agent finished without an envelope.' } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: 'Druga prosba.' } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-notify-origin') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(bundle.userRequests.map((q) => textOf(q.text))).toEqual(['Pierwsza prosba.', 'Druga prosba.']);
    expect(bundle.taskNotifications.map((n) => textOf(n.text))).toEqual(['Background agent finished without an envelope.']);
  });

  it('keeps a system notice whose envelope follows a long preface out of user requests and in the evidence', () => {
    const sid = 'sess-notice-preface';
    const notice = '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n\n<task-notification>\n<task-id>bg2</task-id>\n<status>completed</status>\n<summary>Second agent finished.</summary>\n</task-notification>';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'First request.' } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(2), message: { role: 'user', content: notice } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: 'Second request.' } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-notice-preface') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(bundle.userRequests.map((q) => textOf(q.text))).toEqual(['First request.', 'Second request.']);
    expect(bundle.taskNotifications).toHaveLength(1);
    expect(textOf(bundle.taskNotifications[0].text)).toContain('<task-id>bg2</task-id>');
  });

  it('does not take the compact summary or a meta record for a user request', () => {
    const sid = 'sess-compact';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation. Summary: ASSISTANT_SUMMARY_MARKER all tests pass.' } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(2), isMeta: true, message: { role: 'user', content: 'ASSISTANT_META_MARKER local command caveat' } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: 'Prawdziwa prosba.' } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-compact') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(JSON.parse(text).userRequests.map((q) => textOf(q.text))).toEqual(['Prawdziwa prosba.']);
    expect(text).not.toContain('ASSISTANT_SUMMARY_MARKER');
    expect(text).not.toContain('ASSISTANT_META_MARKER');
  });

  it('carries the is_error flag of a tool result into its trace entry', () => {
    const sid = 'sess-is-error';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Uruchom testy.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test' } }, { type: 'tool_use', id: 'b2', name: 'Bash', input: { command: 'npm run build' } }] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', is_error: true, content: 'FAIL src/a.test.ts' }, { type: 'tool_result', tool_use_id: 'b2', content: 'built' }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-is-error') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(bundle.trace.map((e) => [e.target, e.isError])).toEqual([['npm test', true], ['npm run build', false]]);
  });

  it('masks npm auth tokens and URL passwords in tool results', () => {
    const sid = 'sess-auth-secrets';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Sprawdz konfiguracje.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'npm config list' } }, { type: 'tool_use', id: 'c2', name: 'Bash', input: { command: 'npm config get registry' } }] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: '//registry.npmjs.org/:_authToken=npmSecretToken4471\nregistry = "https://registry.npmjs.org/"' }, { type: 'tool_result', tool_use_id: 'c2', content: 'postgres://app:dbPassSecret9921@db.internal/app' }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-auth-secrets') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(text).not.toContain('npmSecretToken4471');
    expect(text).not.toContain('dbPassSecret9921');
    expect(text).toContain('db.internal');
  });

  it('masks Basic, token and Digest Authorization headers in commands and tool results, and keeps git SHAs', () => {
    const sid = 'sess-auth-schemes';
    const sha40 = 'a38abd09233ae92827b6ccb0c740af00649fbf25';
    const sha64 = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Sprawdz zapis.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [
        { type: 'tool_use', id: 'h1', name: 'Bash', input: { command: 'curl -H "Authorization: Basic dXNlcjpCYXNpY1NlY3JldDk4MTI=" https://x.example' } },
        { type: 'tool_use', id: 'h2', name: 'Bash', input: { command: `curl -H 'Authorization: Digest username="maciej", response="digestResp7731"' https://y.example` } },
        { type: 'tool_use', id: 'h3', name: 'Bash', input: { command: 'git log -1' } },
      ] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'h1', content: 'Authorization: token shortTok5518' },
        { type: 'tool_result', tool_use_id: 'h2', content: 'Authorization: Basic cmVzdWx0UGFzczQ0MjE=' },
        { type: 'tool_result', tool_use_id: 'h3', content: `commit ${sha40}\ntree ${sha64}` },
      ] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-auth-schemes') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    for (const secret of ['dXNlcjpCYXNpY1NlY3JldDk4MTI', 'digestResp7731', 'shortTok5518', 'cmVzdWx0UGFzczQ0MjE']) expect(text).not.toContain(secret);
    expect(text).toContain(sha40);
    expect(text).toContain(sha64);
  });

  it('masks a provider key with a 32 or 64 character hex prefix, in a git call and outside one', () => {
    const sid = 'sess-bare-key';
    const hex32 = 'b1946ac92492d2347c6235b4d2611184';
    const hex64 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const tail = 'Zk9xT3v2LmQw8RsB';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Sprawdz klucze.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'k1', role: 'assistant', content: [
        { type: 'tool_use', id: 'k1', name: 'Bash', input: { command: 'cat zai-config.txt' } },
        { type: 'tool_use', id: 'k2', name: 'Bash', input: { command: 'git config --list' } },
      ] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'k1', content: `${hex32}.${tail}\n${hex64}.${tail}` },
        { type: 'tool_result', tool_use_id: 'k2', content: `zai.key=${hex64}.${tail}` },
      ] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-bare-key') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(text).not.toContain(tail);
    expect(text).not.toContain(hex32);
    expect(text).not.toContain(hex64);
  });

  it('masks a bare hex run of 40 or 64 characters outside a git call, keeps a SHA next to commit or tree, and keeps the SHAs of git output', () => {
    const sid = 'sess-bare-hex';
    const hex64 = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
    const sha40 = 'a38abd09233ae92827b6ccb0c740af00649fbf25';
    const tree40 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Wygeneruj klucz i pokaz historie.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'b1', role: 'assistant', content: [
        { type: 'tool_use', id: 'o1', name: 'Bash', input: { command: 'openssl rand -hex 32' } },
        { type: 'tool_use', id: 'o2', name: 'Bash', input: { command: 'git log -1 --format=%H' } },
        { type: 'tool_use', id: 'o3', name: 'Bash', input: { command: 'cat notes.md' } },
      ] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'o1', content: hex64 },
        { type: 'tool_result', tool_use_id: 'o2', content: sha40 },
        { type: 'tool_result', tool_use_id: 'o3', content: `tree ${tree40}` },
      ] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-bare-hex') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(text).not.toContain(hex64);
    expect(text).toContain(sha40);
    expect(text).toContain(tree40);
  });

  it('masks secrets in the targets of tools that are not Bash, and takes only file_path, path and notebook_path as paths', () => {
    const sid = 'sess-targets';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Pobierz i szukaj.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 't1', role: 'assistant', content: [
        { type: 'tool_use', id: 'f1', name: 'WebFetch', input: { url: 'https://x.example/api?client_secret=urlSecret4417' } },
        { type: 'tool_use', id: 'g1', name: 'Grep', input: { pattern: 'password: hunter2' } },
      ] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-targets') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(text).not.toContain('urlSecret4417');
    expect(text).not.toContain('hunter2');
    expect(JSON.parse(text).trace.map((e) => e.tool)).toEqual(['WebFetch', 'Grep']);
  });

  it('masks DB_PASSWORD assignments in the tracked diff and in an untracked file', () => {
    const repo = join(root, 'repo-db-password');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'app-config.txt'), 'host=db.internal\n');
    git('add', 'app-config.txt');
    git('commit', '-q', '-m', 'init');
    writeFileSync(join(repo, 'app-config.txt'), 'host=db.internal\nDB_PASSWORD=trackedDbSecret3317\n');
    writeFileSync(join(repo, 'notes-db.txt'), 'DB_PASSWORD=untrackedDbSecret8842\n');
    const sid = 'sess-db-password';
    writeSessionTranscript(sid, line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Zmien ustawienia bazy.' } }) + '\n');
    const r = run(['--session', sid, '--cwd', repo], { env: { OMC_STATE_DIR: join(root, 'state-db-password') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(text).not.toContain('trackedDbSecret3317');
    expect(text).not.toContain('untrackedDbSecret8842');
    expect(text).toContain('DB_PASSWORD');
    expect(text).toContain('notes-db.txt');
  });

  it('keeps a long directory name in the workspace paths: path fields take no long-string rule', () => {
    const repo = join(root, 'repo-long-path');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'app.js'), 'export const v = 1;\n');
    git('add', 'app.js');
    git('commit', '-q', '-m', 'init');
    const dir = 'nazwa0123456789katalogu0123456789ghijklm';
    mkdirSync(join(repo, dir), { recursive: true });
    writeFileSync(join(repo, dir, 'notes.txt'), 'ok\n');
    const sid = 'sess-long-path';
    writeSessionTranscript(sid, line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Dodaj notatki.' } }) + '\n');
    const r = run(['--session', sid, '--cwd', repo], { env: { OMC_STATE_DIR: join(root, 'state-long-path') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(text).toContain(`${dir}/notes.txt`);
  });

  it('does not withhold the result of a git command whose pathspec excludes .git, and still withholds a read of .git', () => {
    const sid = 'sess-exclude-git';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Sprawdz repo.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'm1', role: 'assistant', content: [
        { type: 'tool_use', id: 'x1', name: 'Bash', input: { command: "git diff --stat -- . ':(exclude).git'" } },
        { type: 'tool_use', id: 'x2', name: 'Bash', input: { command: 'cat .git/config' } },
      ] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'x1', content: 'app.js | 1 +' },
        { type: 'tool_result', tool_use_id: 'x2', content: '[core]\n\trepositoryformatversion = 0' },
      ] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-exclude-git') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(bundle.trace).toHaveLength(2);
    expect(bundle.trace[0].resultWithheld).toBeUndefined();
    expect(textOf(bundle.trace[0].result)).toContain('app.js | 1 +');
    expect(bundle.trace[1].resultWithheld).toBe(true);
    expect(JSON.stringify(bundle.trace)).not.toContain('repositoryformatversion');
  });

  it('withholds a Bash result when a key file follows a pathspec exclusion with no space before the separator', () => {
    const sid = 'sess-exclude-chain';
    writeSessionTranscript(sid, [
      line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Sprawdz diff.' } }),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(2), message: { id: 'x1', role: 'assistant', content: [{ type: 'tool_use', id: 'xc', name: 'Bash', input: { command: 'git diff -- . :!a;cat<.env' } }] } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'xc', content: 'DATABASE_PASSWORD=excludeChainSecret55' }] } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', work], { env: { OMC_STATE_DIR: join(root, 'state-exclude-chain') } });
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8');
    expect(text).not.toContain('excludeChainSecret55');
    expect(JSON.parse(text).trace[0]).toMatchObject({ resultWithheld: true, resultChars: 0 });
  });

  it('marks the workspace diff as failed when git cannot produce it', () => {
    const repo = join(root, 'repo-diff-failed');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'app.js'), 'export const v = 1;\n');
    git('add', 'app.js');
    git('commit', '-q', '-m', 'init');
    // The branch names a commit that is not in the object store, so `git diff HEAD` fails.
    const ref = execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    writeFileSync(join(repo, '.git', ref), '1111111111111111111111111111111111111111\n');
    const sid = 'sess-diff-failed';
    writeSessionTranscript(sid, line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Zmien plik.' } }) + '\n');
    const r = run(['--session', sid, '--cwd', repo], { env: { OMC_STATE_DIR: join(root, 'state-diff-failed') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(bundle.workspace.kind).toBe('git');
    expect(bundle.workspace.diffFailed).toBe(true);
  });

  it('keeps the trace reserve when the requests, notifications and workspace fill the rest of the bundle', () => {
    const repo = join(root, 'repo-trace-reserve');
    mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    writeFileSync(join(repo, 'app.js'), 'export const v = 1;\n');
    git('add', 'app.js');
    git('commit', '-q', '-m', 'init');
    writeFileSync(join(repo, 'app.js'), `${wordsOf(40000)}\n`);
    for (let i = 1; i <= 4; i += 1) writeFileSync(join(repo, `notes-${i}.txt`), `${wordsOf(8000)}\n`);
    const sid = 'sess-trace-reserve';
    const user = (n, content) => line({ type: 'user', sessionId: sid, timestamp: ts(n), message: { role: 'user', content } });
    const note = (n) => `<task-notification>\n<task-id>bg${n}</task-id>\n<status>completed</status>\n<summary>${wordsOf(3900)}</summary>\n</task-notification>`;
    const reads = Array.from({ length: 8 }, (_, i) => ({ type: 'tool_use', id: `r${i}`, name: 'Read', input: { file_path: `f${i}.txt` } }));
    const results = Array.from({ length: 8 }, (_, i) => ({ type: 'tool_result', tool_use_id: `r${i}`, content: wordsOf(1500) }));
    writeSessionTranscript(sid, [
      user(1, wordsOf(8000)),
      user(2, wordsOf(8000)),
      user(3, wordsOf(8000)),
      user(4, note(1)),
      user(5, note(2)),
      line({ type: 'assistant', sessionId: sid, timestamp: ts(6), message: { id: 'm1', role: 'assistant', content: reads } }),
      line({ type: 'user', sessionId: sid, timestamp: ts(7), message: { role: 'user', content: results } }),
    ].join('\n') + '\n');
    const r = run(['--session', sid, '--cwd', repo, '--focus', wordsOf(2000)], { env: { OMC_STATE_DIR: join(root, 'state-trace-reserve') } });
    expect(r.status, r.stderr).toBe(0);
    const bundle = JSON.parse(readFileSync(JSON.parse(r.stdout).bundlePath, 'utf8'));
    expect(bundle.workspace.diffTruncatedChars).toBeGreaterThan(0);
    expect(bundle.droppedEntries).toBe(0);
    expect(bundle.trace).toHaveLength(8);
  });

  it('refuses --out: the bundle is written only under the audit directory, and no file is written at the given path', () => {
    const sid = 'sess-out';
    writeSessionTranscript(sid, line({ type: 'user', sessionId: sid, timestamp: ts(1), message: { role: 'user', content: 'Hej.' } }) + '\n');
    const target = join(root, 'out-target', 'CLAUDE.md');
    const r = run(['--session', sid, '--cwd', work, '--out', target], { env: { OMC_STATE_DIR: join(root, 'state-out') } });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/unknown argument: --out/);
    expect(existsSync(target)).toBe(false);
  });
});

// True when the file path lies under the directory (both resolved).
function bundlePathIsUnder(file, dir) {
  const rel = resolve(file);
  return rel.startsWith(resolve(dir) + '/') && dirname(rel).length > 0;
}
