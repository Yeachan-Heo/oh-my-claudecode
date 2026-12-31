import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { repoOf } from '../../../../scripts/lib/auto-check-config.mjs';
import { readClaudeUsage } from '../claude-usage.js';
import { collectUsage, projectOf } from '../collect.js';
import { readCodexUsage } from '../codex-usage.js';

const mocks = vi.hoisted(() => ({ loadConfig: vi.fn((): unknown => ({})) }));

vi.mock('../../../config/loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../config/loader.js')>()),
  loadConfig: mocks.loadConfig,
}));
vi.mock('../claude-usage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../claude-usage.js')>();
  return { ...actual, readClaudeUsage: vi.fn(actual.readClaudeUsage) };
});
vi.mock('../codex-usage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../codex-usage.js')>();
  return { ...actual, readCodexUsage: vi.fn(actual.readCodexUsage) };
});

const DAY = 86_400_000;
const daysAgo = (days: number): string => new Date(Date.now() - days * DAY).toISOString();
const sinceDays = (days: number): number => Date.now() - days * DAY;

const ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OMC_HOME'];
let root: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-collect-usage-'));
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.CODEX_HOME = join(root, 'codex');
  process.env.OMC_HOME = join(root, 'omc');
  mocks.loadConfig.mockReturnValue({});
  vi.mocked(readClaudeUsage).mockClear();
  vi.mocked(readCodexUsage).mockClear();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(root, { recursive: true, force: true });
});

// Writes a transcript as JSON lines, creating its directories.
function writeLines(file: string, lines: object[]): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return file;
}

// A Claude assistant row with a message id and output tokens; without a timestamp it is undated.
function claudeRow(messageId: string, output: number, ts?: string, cwd = '/work/app'): object {
  return {
    ...(ts === undefined ? {} : { timestamp: ts }),
    type: 'assistant',
    sessionId: 'session-1',
    cwd,
    message: {
      id: messageId,
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'PRIVATE CONVERSATION TEXT' }],
      usage: { input_tokens: 10, output_tokens: output },
    },
  };
}

// A Codex rollout of one turn with two token counts: input 600 + 500, cached 400 + 1000, output 50 + 70.
function codexLines(ts: string, turn: string, cwd: string): object[] {
  const usage = (input: number, cached: number, output: number) => ({
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: 0,
    output_tokens: output,
    reasoning_output_tokens: 0,
    total_tokens: input + output,
  });
  return [
    { timestamp: ts, type: 'session_meta', payload: { id: turn, cwd } },
    { timestamp: ts, type: 'turn_context', payload: { turn_id: turn, cwd, model: 'gpt-5-codex' } },
    {
      timestamp: ts,
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: usage(1000, 400, 50), last_token_usage: usage(1000, 400, 50) } },
    },
    {
      timestamp: ts,
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: usage(2500, 1400, 120), last_token_usage: usage(1500, 1000, 70) } },
    },
  ];
}

const claudeProjects = (...parts: string[]): string => join(root, 'claude', 'projects', ...parts);
const codexSessions = (...parts: string[]): string => join(root, 'codex', 'sessions', ...parts);
const memoFiles = (): string[] => readdirSync(join(root, 'omc', 'state', 'usage-report', 'v1')).filter((name) => name.endsWith('.json'));

// A git worktree of the repository `root/repo`, linked the way git links it: its admin folder under `.git/worktrees` and its `.git` file.
function addWorktree(name: string): { repo: string; worktree: string } {
  const repo = join(root, 'repo');
  const worktree = join(root, 'elsewhere', name);
  const admin = join(repo, '.git', 'worktrees', name);
  mkdirSync(admin, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(admin, 'commondir'), '../..\n');
  writeFileSync(join(admin, 'gitdir'), `${join(worktree, '.git')}\n`);
  writeFileSync(join(worktree, '.git'), `gitdir: ${admin}\n`);
  return { repo, worktree };
}

describe('collectUsage', () => {
  it('counts a 7-day and a 30-day window from the same memory, reading the file once', async () => {
    writeLines(claudeProjects('p', 's1.jsonl'), [claudeRow('old', 5, daysAgo(10)), claudeRow('new', 7, daysAgo(1))]);

    const week = await collectUsage({ sinceMs: sinceDays(7) });
    const month = await collectUsage({ sinceMs: sinceDays(30) });

    expect(week.events.map((event) => event.key)).toEqual(['claude:new']);
    expect(month.events.map((event) => event.key).sort()).toEqual(['claude:new', 'claude:old']);
    expect(vi.mocked(readClaudeUsage)).toHaveBeenCalledTimes(1);
  });

  it('counts rows without a readable time as undated, outside the events and their sums', async () => {
    writeLines(claudeProjects('p', 's1.jsonl'), [claudeRow('nodate', 20), claudeRow('dated', 7, daysAgo(1))]);

    const result = await collectUsage({ sinceMs: sinceDays(7) });

    expect(result.events.map((event) => event.key)).toEqual(['claude:dated']);
    expect(result.undated).toEqual({ rows: 1, tokens: 30 });
  });

  it('counts a forked Codex copy of the same turn once', async () => {
    const work = join(root, 'work');
    writeLines(codexSessions('a', 'rollout-a.jsonl'), codexLines(daysAgo(2), 'turn-1', work));
    writeLines(codexSessions('b', 'rollout-b.jsonl'), codexLines(daysAgo(1), 'turn-1', work));

    const result = await collectUsage({ sinceMs: sinceDays(7) });

    expect(result.events).toHaveLength(2);
    expect(result.events.reduce((sum, event) => sum + event.input, 0)).toBe(1100);
    expect(result.events.reduce((sum, event) => sum + event.cacheRead, 0)).toBe(1400);
  });

  it('keeps the original of a forked Codex turn when the copy is archived under a later name', async () => {
    const work = join(root, 'work');
    const original = daysAgo(2);
    writeLines(codexSessions('a', 'rollout-a.jsonl'), codexLines(original, 'turn-1', work));
    writeLines(join(root, 'codex', 'archived_sessions', 'rollout-b.jsonl'), codexLines(daysAgo(1), 'turn-1', work));

    const result = await collectUsage({ sinceMs: sinceDays(7) });

    expect(result.events).toHaveLength(2);
    expect(result.events.map((event) => event.ts)).toEqual([original, original]);
  });

  it('does not count a forked Codex turn again when its original is older than the window', async () => {
    const work = join(root, 'work');
    const original = writeLines(codexSessions('a', 'rollout-a.jsonl'), codexLines(daysAgo(10), 'turn-old', work));
    const tenDaysAgo = new Date(Date.now() - 10 * DAY);
    utimesSync(original, tenDaysAgo, tenDaysAgo);
    writeLines(codexSessions('b', 'rollout-b.jsonl'), codexLines(daysAgo(1), 'turn-old', work));

    const week = await collectUsage({ sinceMs: sinceDays(7) });
    const month = await collectUsage({ sinceMs: sinceDays(30) });

    expect(week.events).toEqual([]);
    expect(month.events).toHaveLength(2);
  });

  it('keeps the Claude copy of a message with more output', async () => {
    writeLines(claudeProjects('a', 's1.jsonl'), [claudeRow('m1', 5, daysAgo(1))]);
    writeLines(claudeProjects('b', 's2.jsonl'), [claudeRow('m1', 50, daysAgo(1))]);

    const result = await collectUsage({ sinceMs: sinceDays(7) });

    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({ key: 'claude:m1', output: 50 });
  });

  it('reads a file reached by two paths once', async () => {
    const first = writeLines(claudeProjects('a', 's1.jsonl'), [claudeRow('same', 5, daysAgo(1))]);
    mkdirSync(claudeProjects('b'), { recursive: true });
    linkSync(first, claudeProjects('b', 's2.jsonl'));

    const result = await collectUsage({ sinceMs: sinceDays(7) });

    expect(result.events).toHaveLength(1);
    expect(vi.mocked(readClaudeUsage)).toHaveBeenCalledTimes(1);
  });

  it('counts subagent transcripts (agent-*.jsonl) and not other files in the subagents folder', async () => {
    writeLines(claudeProjects('p', 's1', 'subagents', 'agent-1.jsonl'), [claudeRow('sub-1', 3, daysAgo(1))]);
    writeLines(claudeProjects('p', 's1', 'subagents', 'notes.jsonl'), [claudeRow('notes-1', 9, daysAgo(1))]);

    const result = await collectUsage({ sinceMs: sinceDays(7) });

    expect(result.events.map((event) => event.key)).toEqual(['claude:sub-1']);
  });

  it('counts the transcripts of the team account directories', async () => {
    const account = join(root, 'account');
    mocks.loadConfig.mockReturnValue({ team: { accounts: [{ id: 'work', type: 'cli', key: { dir: account } }] } });
    writeLines(join(account, 'sessions', 'rollout-r.jsonl'), codexLines(daysAgo(1), 'turn-acc', join(root, 'work')));

    const result = await collectUsage({ sinceMs: sinceDays(7) });

    expect(result.events).toHaveLength(2);
  });

  it('gives one warning for a configuration error and still counts the default directories', async () => {
    mocks.loadConfig.mockImplementation(() => {
      throw new Error('bad team config');
    });
    writeLines(claudeProjects('p', 's1.jsonl'), [claudeRow('m', 5, daysAgo(1))]);

    const result = await collectUsage({ sinceMs: sinceDays(7) });

    expect(result.events).toHaveLength(1);
    expect(result.warnings).toEqual([expect.stringContaining('team accounts are not read')]);
  });

  it('counts a compressed Codex rollout as not read and does not open it', async () => {
    mkdirSync(codexSessions('c'), { recursive: true });
    writeFileSync(codexSessions('c', 'rollout-x.jsonl.zst'), 'compressed bytes');

    const result = await collectUsage({ sinceMs: sinceDays(7) });

    expect(result.notRead).toBe(1);
    expect(result.events).toEqual([]);
    expect(vi.mocked(readCodexUsage)).not.toHaveBeenCalled();
  });

  it('does not open a transcript again when nothing changed, and reads only the changed file after an append', async () => {
    const claude = writeLines(claudeProjects('p', 's1.jsonl'), [claudeRow('first', 5, daysAgo(1))]);
    writeLines(codexSessions('rollout-r.jsonl'), codexLines(daysAgo(1), 'turn-2', join(root, 'work')));
    await collectUsage({ sinceMs: sinceDays(7) });

    const again = await collectUsage({ sinceMs: sinceDays(7) });
    expect(vi.mocked(readClaudeUsage)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(readCodexUsage)).toHaveBeenCalledTimes(1);
    expect(again.events).toHaveLength(3);

    appendFileSync(claude, `${JSON.stringify(claudeRow('added', 4, daysAgo(0)))}\n`);
    const changed = await collectUsage({ sinceMs: sinceDays(7) });
    expect(vi.mocked(readClaudeUsage)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(readCodexUsage)).toHaveBeenCalledTimes(1);
    expect(changed.events.map((event) => event.key)).toContain('claude:added');
  });

  it('leaves the memory of a deleted file out of the next run', async () => {
    const file = writeLines(claudeProjects('p', 's1.jsonl'), [claudeRow('gone', 5, daysAgo(1))]);
    await collectUsage({ sinceMs: sinceDays(7) });
    expect(memoFiles()).toHaveLength(1);

    rmSync(file);
    const result = await collectUsage({ sinceMs: sinceDays(7) });

    expect(result.events).toEqual([]);
    expect(memoFiles()).toEqual([]);
  });

  it('keeps the project of a worktree after the worktree is removed', async () => {
    const { repo, worktree } = addWorktree('feature');
    writeLines(codexSessions('rollout-w.jsonl'), codexLines(daysAgo(0), 'turn-w', worktree));
    const project = repoOf(repo).key;
    expect(repoOf(worktree).key).toBe(project);

    const result = await collectUsage({ sinceMs: sinceDays(7) });
    expect(result.events).toHaveLength(2);
    rmSync(worktree, { recursive: true, force: true });

    expect(projectOf(worktree)).toBe(project);
  });

  it('keeps the project of a worktree whose only use is before the window', async () => {
    const { repo, worktree } = addWorktree('old');
    const file = writeLines(codexSessions('a', 'rollout-a.jsonl'), codexLines(daysAgo(10), 'turn-old-w', worktree));
    const tenDaysAgo = new Date(Date.now() - 10 * DAY);
    utimesSync(file, tenDaysAgo, tenDaysAgo);
    const project = repoOf(repo).key;

    const result = await collectUsage({ sinceMs: sinceDays(7) });
    expect(result.events).toEqual([]);
    rmSync(worktree, { recursive: true, force: true });

    expect(projectOf(worktree)).toBe(project);
  });

  it('does not write over a worktree registry that cannot be read', async () => {
    const { worktree } = addWorktree('feature');
    const registry = join(root, 'omc', 'state', 'usage-report', 'v1', 'worktrees.json');
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(registry, 'not json');
    writeLines(codexSessions('rollout-w.jsonl'), codexLines(daysAgo(0), 'turn-w', worktree));

    const result = await collectUsage({ sinceMs: sinceDays(7) });

    expect(readFileSync(registry, 'utf8')).toBe('not json');
    expect(result.warnings).toEqual([expect.stringContaining('the worktrees are not saved')]);
  });

  it('reports a failed memory save as a warning and still returns the events', async () => {
    writeFileSync(join(root, 'blocked'), 'a file, not a folder');
    process.env.OMC_HOME = join(root, 'blocked');
    writeLines(claudeProjects('p', 's1.jsonl'), [claudeRow('m', 5, daysAgo(1))]);

    const result = await collectUsage({ sinceMs: sinceDays(7) });

    expect(result.events).toHaveLength(1);
    expect(result.warnings).toEqual([expect.stringContaining('is not saved')]);
  });

  it('keeps no conversation text in the result', async () => {
    writeLines(claudeProjects('p', 's1.jsonl'), [claudeRow('m', 5, daysAgo(1))]);

    const result = await collectUsage({ sinceMs: sinceDays(7) });

    expect(JSON.stringify(result)).not.toContain('PRIVATE CONVERSATION TEXT');
  });
});
