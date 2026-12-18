import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SCRIPTS = join(REPO, 'skills', 'project-journey', 'scripts');
const TIMELINE = join(SCRIPTS, 'build-timeline.mjs');
const WEEKS = join(SCRIPTS, 'split-weeks.mjs');
const YEAR = join(SCRIPTS, 'year-review.mjs');

let root: string;
let claudeDir: string;
let parent: string;

function git(cwd: string, args: string[], date?: string): void {
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Owner', GIT_AUTHOR_EMAIL: 'owner@example.invalid', GIT_COMMITTER_NAME: 'Owner', GIT_COMMITTER_EMAIL: 'owner@example.invalid' };
  if (date) {
    env.GIT_AUTHOR_DATE = date;
    env.GIT_COMMITTER_DATE = date;
  }
  execFileSync('git', args, { cwd, env, stdio: 'ignore' });
}

function commitAt(repo: string, name: string, subject: string, date: string): void {
  writeFileSync(join(repo, name), `${subject}\n`);
  git(repo, ['add', name]);
  git(repo, ['commit', '-q', '-m', subject], date);
}

function run(script: string, args: string[], cwd: string, extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf-8',
    env: { ...process.env, TZ: 'UTC', CLAUDE_CONFIG_DIR: claudeDir, ...extraEnv },
  });
}

function writeTranscript(folder: string, name: string, lines: unknown[]): void {
  mkdirSync(join(claudeDir, 'projects', folder), { recursive: true });
  writeFileSync(join(claudeDir, 'projects', folder, name), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
}

function userPrompt(timestamp: string, cwd: string, sessionId: string, text: string) {
  return { type: 'user', timestamp, cwd, sessionId, entrypoint: 'cli', origin: { kind: 'human' }, isSidechain: false, message: { role: 'user', content: text } };
}

function assistantText(timestamp: string, cwd: string, sessionId: string, messageId: string, text: string, usage?: Record<string, number>, isSidechain = false) {
  return {
    type: 'assistant',
    timestamp,
    cwd,
    sessionId,
    isSidechain,
    message: { role: 'assistant', id: messageId, model: 'claude-test', content: [{ type: 'text', text }], usage },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'project-journey-'));
  claudeDir = join(root, 'claude');
  parent = join(root, 'parent-proj');
  mkdirSync(parent, { recursive: true });
  git(parent, ['init', '-q']);
  commitAt(parent, 'a.txt', 'first subject', '2026-12-16T10:00:00Z');
  commitAt(parent, 'b.txt', 'second subject', '2026-12-16T15:00:00Z');
  commitAt(parent, 'c.txt', 'third subject', '2026-12-17T09:00:00Z');
  writeTranscript('-parent-proj', 's1.jsonl', [
    userPrompt('2026-12-16T10:30:00Z', parent, 's1', 'Add the export command'),
    assistantText('2026-12-16T11:00:00Z', parent, 's1', 'm1', 'Done.', { input_tokens: 10, output_tokens: 5 }),
    // The same message id written again in a later record counts once in the usage sums.
    assistantText('2026-12-16T11:01:00Z', parent, 's1', 'm1', 'Done.', { input_tokens: 10, output_tokens: 5 }),
    // A subagent row is listed on its own in the usage sums.
    assistantText('2026-12-16T11:02:00Z', parent, 's1', 'm9', 'Sub note', { input_tokens: 3, output_tokens: 1 }, true),
  ]);
  writeTranscript('-parent-proj', 's2.jsonl', [
    userPrompt('2026-12-17T12:00:00Z', parent, 's2', 'Fix the parser'),
    assistantText('2026-12-17T12:05:00Z', parent, 's2', 'm2', 'Fixed.'),
  ]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Summary {
  events: number;
  tokens: number;
  needs_consent: boolean;
  file: string;
}

function timelineRows(text: string): string[] {
  return text.split('\n').filter((line) => /^\d{2}:\d{2} /.test(line));
}

describe('build-timeline.mjs', () => {
  it('writes one heading per day, one row per commit and the S1 and S2 session boundaries', () => {
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], parent);
    expect(result.status, result.stderr).toBe(0);
    const text = readFileSync(join(out, 'timeline.md'), 'utf-8');
    expect(text.split('\n').filter((line) => line.startsWith('### '))).toEqual(['### Dec 16, 2026', '### Dec 17, 2026']);
    expect(timelineRows(text).filter((line) => / commit /.test(line))).toHaveLength(3);
    expect(text).toContain('S1');
    expect(text).toContain('S2');
    expect(text).toContain('10:30 session S1 start: Add the export command');
    const summary = JSON.parse(result.stdout) as Summary;
    expect(summary.events).toBe(7);
    expect(summary.needs_consent).toBe(false);
    expect(summary.file).toBe(join(out, 'timeline.md'));
  });

  it('names the project after the main checkout when run from a worktree', () => {
    const worktree = join(root, 'parent-proj-wt');
    git(parent, ['worktree', 'add', '-q', '-b', 'side', worktree]);
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], worktree);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(out, 'timeline.md'), 'utf-8')).toContain('# Timeline: parent-proj\n');
  });

  it('lists decision trail and verification ledger rows from the state directory', () => {
    const state = join(parent, '.omc', 'state');
    mkdirSync(state, { recursive: true });
    writeFileSync(
      join(state, 'verification-ledger.tsv'),
      'ts\tkind\tref\tsha\tverdict\tevidence\tverifier\n2026-12-16T12:00:00Z\tverify\t\t\tunit-test-verified\tnpm test passed\t\n',
    );
    writeFileSync(join(state, 'decision-trail-main.tsv'), '2026-12-17T08:00:00Z\tchose the export format\twhy: markdown first\n');
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], parent);
    expect(result.status, result.stderr).toBe(0);
    const text = readFileSync(join(out, 'timeline.md'), 'utf-8');
    expect(text).toContain('12:00 verify unit-test-verified: npm test passed');
    expect(text).toContain('08:00 decision chose the export format | why: markdown first');
    expect((JSON.parse(result.stdout) as Summary).events).toBe(9);
  });

  it('asks for consent above 100000 estimated tokens', () => {
    writeTranscript('-parent-proj', 's3.jsonl', [userPrompt('2026-12-18T08:00:00Z', parent, 's3', 'x'.repeat(450_000))]);
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], parent);
    expect(result.status, result.stderr).toBe(0);
    expect(statSync(join(out, 'timeline.md')).size).toBeGreaterThan(400_000);
    const summary = JSON.parse(result.stdout) as Summary;
    expect(summary.needs_consent).toBe(true);
    expect(summary.tokens).toBeGreaterThan(100_000);
  });

  it('writes usage sums by ISO week, counting a repeated message id once and keeping subagent rows apart', () => {
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out, '--usage'], parent);
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(join(out, 'usage.md'), 'utf-8').split('\n');
    const header = lines.find((line) => line.startsWith('| week |'));
    expect(header).toBeDefined();
    const columns = (header as string).split('|').map((cell) => cell.trim());
    const cells = (scope: string) => {
      const row = lines.find((line) => line.startsWith(`| 2026-W51 | ${scope} |`));
      expect(row, `${scope} row`).toBeDefined();
      return (row as string).split('|').map((cell) => cell.trim());
    };
    expect(cells('main')[columns.indexOf('input_tokens')]).toBe('10');
    expect(cells('sidechain')[columns.indexOf('input_tokens')]).toBe('3');
  });
});

describe('split-weeks.mjs', () => {
  const timeline = [
    '# Timeline: demo',
    '',
    'Events: 4.',
    '',
    '### Dec 22, 2025',
    '10:00 commit a1 first',
    '### Dec 31, 2025',
    '09:00 commit a2 second',
    '### Jan 01, 2026',
    '08:00 commit a3 third',
    '### Jan 05, 2026',
    '07:00 commit a4 fourth',
    '',
  ].join('\n');

  function writeDemo(): { tl: string; out: string } {
    const tl = join(root, 'timeline.md');
    writeFileSync(tl, timeline);
    return { tl, out: join(root, 'timeline-weeks') };
  }

  function weekFiles(dir: string): string[] {
    return readdirSync(dir).filter((name) => /^\d{4}-W\d{2}-.*\.md$/.test(name)).sort();
  }

  it('writes one file per ISO week with the ISO prefix, a README and rows that add up', () => {
    const { tl, out } = writeDemo();
    const result = run(WEEKS, [tl, '--out', out], root);
    expect(result.status, result.stderr).toBe(0);
    expect(weekFiles(out).map((name) => name.slice(0, 8))).toEqual(['2025-W52', '2026-W01', '2026-W02']);
    expect(existsSync(join(out, 'README.md'))).toBe(true);
    const rows = weekFiles(out).reduce((total, name) => total + timelineRows(readFileSync(join(out, name), 'utf-8')).length, 0);
    expect(rows).toBe(4);
  });

  it('exits with code 1 when a row is missing from a week file', () => {
    const { tl, out } = writeDemo();
    expect(run(WEEKS, [tl, '--out', out], root).status).toBe(0);
    expect(run(WEEKS, [tl, '--verify', out], root).status).toBe(0);
    const target = join(out, weekFiles(out)[1]);
    writeFileSync(target, readFileSync(target, 'utf-8').replace(/^09:00 commit a2 second\n/m, ''));
    expect(run(WEEKS, [tl, '--verify', out], root).status).toBe(1);
  });

  it('clips the carry-forward block to 350 words', () => {
    const digest = join(root, 'digest.md');
    const words = Array.from({ length: 351 }, (_, index) => `w${index}`);
    writeFileSync(digest, `# Week\n\n## Carry-forward\n\n${words.join(' ')}\n\n## Where We Are\n\nNot carried.\n`);
    const result = run(WEEKS, ['--carry', digest], root);
    expect(result.status, result.stderr).toBe(0);
    const emitted = result.stdout.trim().split(/\s+/);
    expect(emitted).toHaveLength(350);
    expect(emitted[349]).toBe('w349');
    expect(result.stdout).not.toContain('Not carried');
  });
});

describe('year-review.mjs', () => {
  beforeEach(() => {
    // Only the transcripts of this block: the shared fixture above is for the timeline tests.
    rmSync(join(claudeDir, 'projects'), { recursive: true, force: true });
  });

  function writeYear(): void {
    writeTranscript('-parent-proj', 'y1.jsonl', [
      userPrompt('2026-02-01T10:00:00Z', parent, 'y1', 'MARKER-ALPHA start the parser'),
      assistantText('2026-02-01T10:05:00Z', parent, 'y1', 'a1', 'ok', { input_tokens: 4, output_tokens: 2 }),
    ]);
    writeTranscript('-parent-proj', 'y2.jsonl', [userPrompt('2026-06-10T10:00:00Z', parent, 'y2', 'MARKER-BETA second task')]);
    writeTranscript('-parent-proj', 'y3.jsonl', [userPrompt('2026-09-05T10:00:00Z', parent, 'y3', 'MARKER-GAMMA third task')]);
    writeTranscript('-parent-proj', 'old.jsonl', [userPrompt('2025-05-05T10:00:00Z', parent, 'old', 'MARKER-OLD last year')]);
  }

  it('counts the sessions of the year and keeps prompt text out of the report unless asked', () => {
    writeYear();
    const work = join(root, 'work');
    mkdirSync(work, { recursive: true });
    const result = run(YEAR, ['--year', '2026'], work);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('sessions: 3');
    const html = join(work, '.omc', 'journey', 'year-2026.html');
    expect(result.stdout).toContain(html);
    const plain = readFileSync(html, 'utf-8');
    expect(plain).not.toContain('MARKER-ALPHA');
    expect(plain).not.toContain('MARKER-BETA');

    const withTitles = run(YEAR, ['--year', '2026', '--with-titles'], work);
    expect(withTitles.status, withTitles.stderr).toBe(0);
    expect(readFileSync(html, 'utf-8')).toContain('MARKER-ALPHA');
    expect(readFileSync(html, 'utf-8')).not.toContain('MARKER-OLD');
  });

  it('reports no data and writes nothing when the history is empty', () => {
    const work = join(root, 'work');
    mkdirSync(work, { recursive: true });
    const result = run(YEAR, ['--year', '2026'], work);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('brak danych');
    expect(existsSync(join(work, '.omc', 'journey', 'year-2026.html'))).toBe(false);
  });
});
