// Session audit bundle: the transcript reader and the bundle script, end to end, with fixtures only.
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    expect(text).toContain('[REDACTED]');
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
