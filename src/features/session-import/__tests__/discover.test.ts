import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeProjectPath } from '../../../utils/encode-project-path.js';
import { discoverClaudeSessions, discoverCodexSessions } from '../discover.js';

describe('session discovery', () => {
  let root: string;
  let project: string;
  let previousClaudeDir: string | undefined;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-session-discover-')));
    project = join(root, 'app');
    mkdirSync(project);
    previousClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  });

  afterEach(() => {
    if (previousClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousClaudeDir;
    rmSync(root, { recursive: true, force: true });
  });

  it('lists only the Codex rollouts whose session cwd is the current directory', () => {
    const codexHome = join(root, 'codex');
    const day = join(codexHome, 'sessions', '2026', '12', '01');
    mkdirSync(day, { recursive: true });
    const meta = (cwd: string): string =>
      `${JSON.stringify({ type: 'session_meta', payload: { id: `id-${cwd.length}`, cwd } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'hi' } })}\n`;
    writeFileSync(join(day, 'rollout-2026-12-01T10-00-00-here.jsonl'), meta(project));
    writeFileSync(join(day, 'rollout-2026-12-01T11-00-00-elsewhere.jsonl'), meta(join(root, 'other')));

    const found = discoverCodexSessions(project, codexHome);

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ path: join(day, 'rollout-2026-12-01T10-00-00-here.jsonl'), cwd: project });
  });

  it.skipIf(process.platform === 'win32')('finds a Codex session recorded under the real path from a link to the directory', () => {
    const codexHome = join(root, 'codex');
    const day = join(codexHome, 'sessions', '2026', '12', '01');
    mkdirSync(day, { recursive: true });
    const link = join(root, 'app-link');
    symlinkSync(project, link, 'dir');
    const meta = `${JSON.stringify({ type: 'session_meta', payload: { id: 'real-path', cwd: project } })}\n`;
    writeFileSync(join(day, 'rollout-2026-12-01T10-00-00-real.jsonl'), meta);

    expect(discoverCodexSessions(link, codexHome).map((entry) => entry.sessionId)).toEqual(['real-path']);
  });

  it.skipIf(process.platform === 'win32')('finds a Codex session recorded under a link from the real path of the directory', () => {
    const codexHome = join(root, 'codex');
    const day = join(codexHome, 'sessions', '2026', '12', '01');
    mkdirSync(day, { recursive: true });
    const link = join(root, 'app-link');
    symlinkSync(project, link, 'dir');
    const meta = `${JSON.stringify({ type: 'session_meta', payload: { id: 'via-link', cwd: link } })}\n`;
    writeFileSync(join(day, 'rollout-2026-12-01T10-00-00-link.jsonl'), meta);

    expect(discoverCodexSessions(project, codexHome).map((entry) => entry.sessionId)).toEqual(['via-link']);
  });

  it.skipIf(process.platform === 'win32')('does not list a Codex session of another directory, even through a link', () => {
    const codexHome = join(root, 'codex');
    const day = join(codexHome, 'sessions', '2026', '12', '01');
    mkdirSync(day, { recursive: true });
    const other = join(root, 'other');
    mkdirSync(other);
    const link = join(root, 'other-link');
    symlinkSync(other, link, 'dir');
    const meta = `${JSON.stringify({ type: 'session_meta', payload: { id: 'other', cwd: other } })}\n`;
    writeFileSync(join(day, 'rollout-2026-12-01T10-00-00-other.jsonl'), meta);

    expect(discoverCodexSessions(project, codexHome)).toEqual([]);
    expect(discoverCodexSessions(link, codexHome).map((entry) => entry.sessionId)).toEqual(['other']);
  });

  it('finds no Codex session for a directory that does not exist, and does not throw', () => {
    const codexHome = join(root, 'codex');
    const day = join(codexHome, 'sessions', '2026', '12', '01');
    mkdirSync(day, { recursive: true });
    const meta = `${JSON.stringify({ type: 'session_meta', payload: { id: 'present', cwd: project } })}\n`;
    writeFileSync(join(day, 'rollout-2026-12-01T10-00-00-present.jsonl'), meta);

    expect(discoverCodexSessions(join(root, 'missing'), codexHome)).toEqual([]);
  });

  it('lists a Codex rollout whose session_meta line is longer than 64 KiB', () => {
    const codexHome = join(root, 'codex');
    const day = join(codexHome, 'sessions', '2026', '12', '01');
    mkdirSync(day, { recursive: true });
    // Current Codex versions can put the instructions into session_meta, so the first line can be large.
    const meta = { type: 'session_meta', payload: { id: 'long-meta', cwd: project, instructions: 'x'.repeat(100 * 1024) } };
    const event = { type: 'event_msg', payload: { type: 'user_message', message: 'hi' } };
    writeFileSync(join(day, 'rollout-2026-12-01T10-00-00-long.jsonl'), `${JSON.stringify(meta)}\n${JSON.stringify(event)}\n`);

    expect(discoverCodexSessions(project, codexHome).map((entry) => entry.sessionId)).toEqual(['long-meta']);
  });

  it('lists the matching Codex rollouts newest first', () => {
    const codexHome = join(root, 'codex');
    const day = join(codexHome, 'sessions', '2026', '12', '01');
    mkdirSync(day, { recursive: true });
    const meta = (id: string): string => `${JSON.stringify({ type: 'session_meta', payload: { id, cwd: project } })}\n`;
    const older = join(day, 'rollout-2026-12-01T10-00-00-older.jsonl');
    const newer = join(day, 'rollout-2026-12-01T11-00-00-newer.jsonl');
    writeFileSync(older, meta('older'));
    writeFileSync(newer, meta('newer'));
    utimesSync(older, new Date('2026-12-01T10:00:00Z'), new Date('2026-12-01T10:00:00Z'));
    utimesSync(newer, new Date('2026-12-02T10:00:00Z'), new Date('2026-12-02T10:00:00Z'));

    expect(discoverCodexSessions(project, codexHome).map((entry) => entry.sessionId)).toEqual(['newer', 'older']);
  });

  it('lists the transcripts of the current Claude Code project and nothing from other projects', () => {
    const projectDir = join(root, 'claude', 'projects', encodeProjectPath(project));
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, 's1.jsonl'), '{"type":"user","message":{"role":"user","content":"a"}}\n');
    writeFileSync(join(projectDir, 's2.jsonl'), '{"type":"user","message":{"role":"user","content":"b"}}\n');
    const other = join(root, 'claude', 'projects', encodeProjectPath(join(root, 'other')));
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 's3.jsonl'), '{"type":"user","message":{"role":"user","content":"c"}}\n');

    const found = discoverClaudeSessions(project);

    expect(found.map((entry) => entry.sessionId).sort()).toEqual(['s1', 's2']);
  });

  it('lists only top-level .jsonl transcripts of the project, not subagent logs or stray files', () => {
    const projectDir = join(root, 'claude', 'projects', encodeProjectPath(project));
    mkdirSync(join(projectDir, 's1', 'subagents'), { recursive: true });
    mkdirSync(join(projectDir, 's2'), { recursive: true });
    const turn = '{"type":"user","message":{"role":"user","content":"a"}}\n';
    writeFileSync(join(projectDir, 's1.jsonl'), turn);
    writeFileSync(join(projectDir, 's1', 'subagents', 'agent-1.jsonl'), turn);
    writeFileSync(join(projectDir, 's2', 'nested.jsonl'), turn);
    writeFileSync(join(projectDir, 'agent-7.jsonl'), turn);
    writeFileSync(join(projectDir, 'stray.json'), turn);

    const found = discoverClaudeSessions(project);

    expect(found.map((entry) => entry.sessionId)).toEqual(['s1']);
    expect(found[0].path).toBe(join(projectDir, 's1.jsonl'));
  });

  it('lists only the transcripts of the worktree itself, not those of its main repository or the worktree parent', () => {
    const repo = join(root, 'repo');
    const worktree = join(repo, '.claude', 'worktrees', 'feat-x');
    const mainDir = join(root, 'claude', 'projects', encodeProjectPath(repo));
    const worktreeDir = join(root, 'claude', 'projects', encodeProjectPath(worktree));
    mkdirSync(worktree, { recursive: true });
    mkdirSync(mainDir, { recursive: true });
    mkdirSync(worktreeDir, { recursive: true });
    const turn = '{"type":"user","message":{"role":"user","content":"a"}}\n';
    writeFileSync(join(mainDir, 'm1.jsonl'), turn);
    writeFileSync(join(worktreeDir, 'w1.jsonl'), turn);

    expect(discoverClaudeSessions(worktree).map((entry) => entry.sessionId)).toEqual(['w1']);
  });
});
