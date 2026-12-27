import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getProjectIdentifier } from '../../src/lib/worktree-paths.js';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SCRIPTS = join(REPO, 'skills', 'project-journey', 'scripts');
const TIMELINE = join(SCRIPTS, 'build-timeline.mjs');
const WEEKS = join(SCRIPTS, 'split-weeks.mjs');
const YEAR = join(SCRIPTS, 'year-review.mjs');

let root: string;
let claudeDir: string;
let parent: string;

// The fixture repositories ignore the owner's global and system git config (signing, hooks, templates), and a failing command
// reports git's own message instead of an opaque one.
function git(cwd: string, args: string[], date?: string): void {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Owner',
    GIT_AUTHOR_EMAIL: 'owner@example.invalid',
    GIT_COMMITTER_NAME: 'Owner',
    GIT_COMMITTER_EMAIL: 'owner@example.invalid',
  };
  if (date) {
    env.GIT_AUTHOR_DATE = date;
    env.GIT_COMMITTER_DATE = date;
  }
  try {
    execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env, encoding: 'utf-8', stdio: 'pipe', timeout: 60_000 });
  } catch (error) {
    throw new Error(`git ${args.join(' ')} failed: ${(error as { stderr?: string }).stderr ?? ''}`);
  }
}

// Commits with an empty tree, written in one fast-import stream; the subjects are long enough to pass git's default output buffer.
function manyCommits(repo: string, count: number): void {
  const stream: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const subject = `commit ${String(index).padStart(6, '0')} ${'x'.repeat(40)}`;
    stream.push('commit refs/heads/bulk',`committer Owner <owner@example.invalid> ${1_798_000_000 + index} +0000`, `data ${subject.length + 1}`, subject, '');
  }
  execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], { input: `${stream.join('\n')}\n`, stdio: ['pipe', 'ignore', 'pipe'], timeout: 120_000 });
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
    timeout: 120_000,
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
  sources: { commits: number; sessions: number; decisions: number; verifications: number };
  transcripts_read: number;
  unplaced_transcripts: number;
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
    const state = join(parent, '.omc', getProjectIdentifier(parent, { ...process.env, OMC_DISABLE_MULTIREPO: '1' }), 'state');
    mkdirSync(state, { recursive: true });
    writeFileSync(
      join(state, 'verification-ledger.tsv'),
      'ts\tkind\tref\tsha\tverdict\tevidence\tverifier\n2026-12-16T12:00:00Z\tverify\t\t\tunit-test-verified\tnpm test passed\t\n',
    );
    writeFileSync(join(state, 'decision-trail-main.tsv'), 'ts\ttask\tdecision\trejected\tevidence\n2026-12-17T08:00:00Z\t{"taskSlug":"main","runId":"r1"}\tchose the export format\tfree-form notes\twhy: markdown first\n');
    // The legacy location of the trails, from before the project directories.
    mkdirSync(join(parent, '.omc', 'state'), { recursive: true });
    writeFileSync(join(parent, '.omc', 'state', 'decision-trail-old.tsv'), 'ts\ttask\tdecision\trejected\tevidence\n2026-12-17T09:00:00Z\t{"taskSlug":"old","runId":"r0"}\tkept the old parser\t\tlegacy row\n');
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], parent);
    expect(result.status, result.stderr).toBe(0);
    const text = readFileSync(join(out, 'timeline.md'), 'utf-8');
    expect(text).toContain('12:00 verify unit-test-verified: npm test passed');
    expect(text).toContain('08:00 decision chose the export format | free-form notes | why: markdown first');
    expect(text).toContain('09:00 decision kept the old parser | legacy row');
    expect(text).not.toContain('taskSlug');
    expect((JSON.parse(result.stdout) as Summary).events).toBe(10);
  });

  it('keeps the memory-tagged blocks and the values split over lines out of the timeline', () => {
    writeTranscript('-parent-proj', 's4.jsonl', [
      userPrompt('2026-12-18T09:00:00Z', parent, 's4', '<private>PRIVATE-NOTE</private>Here is the token:\n\nabc foo hunter2secret'),
    ]);
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], parent);
    expect(result.status, result.stderr).toBe(0);
    const text = readFileSync(join(out, 'timeline.md'), 'utf-8');
    expect(text).toContain('session S3 start: Here is the token:');
    expect(text).not.toContain('PRIVATE-NOTE');
    expect(text).not.toContain('hunter2secret');
  });

  it('masks a password split over the lines of a command, before and after the lines are joined', () => {
    // The password is assembled from parts, so the fixture holds no secret-shaped literal.
    const secret = ['S3cret', 'Pw9'].join('');
    writeTranscript('-parent-proj', 's5.jsonl', [
      userPrompt('2026-12-18T10:00:00Z', parent, 's5', ['Dump the shop database:', 'mysqldump -h db \\', '  -u root \\', `  -p${secret} shop`].join('\n')),
    ]);
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], parent);
    expect(result.status, result.stderr).toBe(0);
    const text = readFileSync(join(out, 'timeline.md'), 'utf-8');
    expect(text).toContain('Dump the shop database');
    expect(text).not.toContain(secret);
  });

  it('leaves out an owner prompt that an agent wrote in another transcript of the project', () => {
    const agentText = 'Please review the export parser carefully. It must handle "quoted" values and multi line input.\nThen write the summary for the team and list every open risk before you stop working today.';
    writeTranscript('-parent-proj', 'lead.jsonl', [
      { type: 'assistant', timestamp: '2026-12-18T08:00:00Z', cwd: parent, sessionId: 'lead', isSidechain: false, message: { role: 'assistant', id: 'lead1', model: 'claude-test', content: [{ type: 'tool_use', id: 'tu1', name: 'Task', input: { prompt: agentText } }] } },
    ]);
    writeTranscript('-parent-proj', 'worker.jsonl', [
      userPrompt('2026-12-18T09:00:00Z', parent, 'worker', agentText),
      userPrompt('2026-12-18T09:30:00Z', parent, 'worker', 'Owner typed this one'),
    ]);
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], parent);
    expect(result.status, result.stderr).toBe(0);
    const text = readFileSync(join(out, 'timeline.md'), 'utf-8');
    expect(text).not.toContain('Please review the export parser');
    expect(text).toContain('Owner typed this one');
  });

  it('reads the state of its own repository only, not the state of a sibling in the same workspace', () => {
    const workspace = join(root, 'ws');
    const repoA = join(workspace, 'a');
    const repoB = join(workspace, 'b');
    for (const repo of [repoA, repoB]) {
      mkdirSync(repo, { recursive: true });
      git(repo, ['init', '-q']);
    }
    writeFileSync(join(workspace, '.omc-workspace'), '{}\n');
    commitAt(repoA, 'a.txt', 'repo a subject', '2026-12-16T10:00:00Z');
    commitAt(repoB, 'b.txt', 'repo b subject', '2026-12-16T11:00:00Z');
    // OMC_STATE_DIR keeps the workspace state root where the test can name it: the workspace id and the project id are the native ones.
    const stateDir = join(root, 'omc-state');
    const env = { OMC_STATE_DIR: stateDir };
    const trail = (repo: string, name: string, row: string) => {
      const dir = join(stateDir, getProjectIdentifier(repo), getProjectIdentifier(repo, { ...process.env, OMC_DISABLE_MULTIREPO: '1' }), 'state');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `decision-trail-${name}.tsv`), `ts\ttask\tdecision\trejected\tevidence\n${row}\n`);
    };
    trail(repoA, 'a', '2026-12-16T12:00:00Z\t{"taskSlug":"a","runId":"ra"}\tdecided in repo a\t\twhy: repo a');
    trail(repoB, 'b', '2026-12-16T12:30:00Z\t{"taskSlug":"b","runId":"rb"}\tdecided in repo b\t\twhy: repo b');
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], repoA, env);
    expect(result.status, result.stderr).toBe(0);
    const text = readFileSync(join(out, 'timeline.md'), 'utf-8');
    expect(text).toContain('decided in repo a');
    expect(text).not.toContain('decided in repo b');
  });

  it('reads the verification ledger of a repository whose own root holds the workspace marker, for its own commits only', () => {
    const solo = join(root, 'solo');
    mkdirSync(solo, { recursive: true });
    git(solo, ['init', '-q']);
    writeFileSync(join(solo, '.omc-workspace'), '{"id":"solo"}\n');
    commitAt(solo, 'a.txt', 'solo subject', '2026-12-16T10:00:00Z');
    const sha = execFileSync('git', ['-C', solo, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
    // The verification ledger is written under the workspace id, in the repository's own .omc.
    const register = join(solo, '.omc', getProjectIdentifier(solo), 'state');
    mkdirSync(register, { recursive: true });
    writeFileSync(
      join(register, 'verification-ledger.tsv'),
      'ts\tkind\tref\tsha\tverdict\tevidence\tverifier\n' +
        `2026-12-16T12:00:00Z\tverify\t\t${sha}\tunit-test-verified\tsolo row\t\n` +
        '2026-12-16T12:30:00Z\tverify\t\tffffffffffffffffffffffffffffffffffffffff\tunit-test-verified\tforeign row\t\n' +
        '2026-12-16T12:45:00Z\tverify\t\t\tunit-test-verified\tno sha row\t\n',
    );
    // The decision trail of the repository, under the id the decision trail writer uses.
    const own = join(solo, '.omc', getProjectIdentifier(solo, { ...process.env, OMC_DISABLE_MULTIREPO: '1' }), 'state');
    mkdirSync(own, { recursive: true });
    writeFileSync(join(own, 'decision-trail-solo.tsv'), 'ts\ttask\tdecision\trejected\tevidence\n2026-12-16T11:00:00Z\t{"taskSlug":"solo","runId":"rs"}\tdecided in solo\t\twhy: solo\n');
    // A repository nested under the same root keeps its trail in the same .omc, under its own name.
    const nested = join(solo, '.omc', 'other-0123456789abcdef', 'state');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'decision-trail-other.tsv'), 'ts\ttask\tdecision\trejected\tevidence\n2026-12-16T13:00:00Z\t{"taskSlug":"other","runId":"ro"}\tdecided in the nested repo\t\twhy: nested\n');
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], solo);
    expect(result.status, result.stderr).toBe(0);
    const text = readFileSync(join(out, 'timeline.md'), 'utf-8');
    expect(text).toContain('12:00 verify unit-test-verified: solo row');
    expect(text).toContain('11:00 decision decided in solo');
    expect(text).not.toContain('foreign row');
    expect(text).not.toContain('no sha row');
    expect(text).not.toContain('decided in the nested repo');
  });

  it('keeps the history of a repository whose origin changed, read from the state written under the earlier origin', () => {
    const moved = join(root, 'moved');
    mkdirSync(moved, { recursive: true });
    git(moved, ['init', '-q']);
    git(moved, ['remote', 'add', 'origin', 'https://example.invalid/first.git']);
    commitAt(moved, 'm.txt', 'moved subject', '2026-12-16T10:00:00Z');
    const earlier = join(moved, '.omc', getProjectIdentifier(moved, { ...process.env, OMC_DISABLE_MULTIREPO: '1' }), 'state');
    mkdirSync(earlier, { recursive: true });
    writeFileSync(join(earlier, 'decision-trail-first.tsv'), 'ts\ttask\tdecision\trejected\tevidence\n2026-12-16T12:00:00Z\t{"taskSlug":"first","runId":"rf"}\tdecided before the move\t\twhy: first origin\n');
    git(moved, ['remote', 'set-url', 'origin', 'https://example.invalid/second.git']);
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], moved);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(out, 'timeline.md'), 'utf-8')).toContain('12:00 decision decided before the move');
  });

  it('excludes only the files it writes from git and writes them 0600, leaving the other files of the output folder tracked', () => {
    const out = join(parent, 'docs');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'my-notes.md'), 'notes\n');
    const result = run(TIMELINE, ['--out', out, '--usage'], parent);
    expect(result.status, result.stderr).toBe(0);
    const exclude = readFileSync(join(parent, '.git', 'info', 'exclude'), 'utf-8').split('\n');
    expect(exclude).toContain('/docs/timeline.md');
    expect(exclude).toContain('/docs/usage.md');
    expect(exclude).not.toContain('/docs/');
    const status = execFileSync('git', ['-C', parent, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf-8' });
    expect(status).toContain('?? docs/my-notes.md');
    expect(status).not.toContain('timeline.md');
    expect(statSync(join(out, 'timeline.md')).mode & 0o777).toBe(0o600);
    expect(statSync(join(out, 'usage.md')).mode & 0o777).toBe(0o600);
  });

  it('runs through a symbolic link to the script', () => {
    const link = join(root, 'timeline-link.mjs');
    symlinkSync(TIMELINE, link);
    const out = join(root, 'out');
    const result = run(link, ['--out', out], parent);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(out, 'timeline.md'))).toBe(true);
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

  it('counts the subagent transcripts of a session in the sidechain usage sums', () => {
    mkdirSync(join(claudeDir, 'projects', '-parent-proj', 's1', 'subagents'), { recursive: true });
    writeFileSync(
      join(claudeDir, 'projects', '-parent-proj', 's1', 'subagents', 'agent-1.jsonl'),
      `${JSON.stringify(assistantText('2026-12-16T11:05:00Z', parent, 's1', 'sa7', 'Subagent work', { input_tokens: 7, output_tokens: 2 }, true))}\n`,
    );
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out, '--usage'], parent);
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(join(out, 'usage.md'), 'utf-8').split('\n');
    // The fixture's own sidechain row (3 input, 1 output) plus the subagent transcript (7 input, 2 output).
    expect(lines).toContain('| 2026-W51 | sidechain | 10 | 3 |');
  });

  it('reads only the transcripts of the project it reports', () => {
    const other = join(root, 'other-proj');
    mkdirSync(other, { recursive: true });
    git(other, ['init', '-q']);
    writeTranscript('-other-proj', 'o1.jsonl', [userPrompt('2026-12-16T12:00:00Z', other, 'o1', 'Other project work')]);
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], parent);
    expect(result.status, result.stderr).toBe(0);
    expect((JSON.parse(result.stdout) as Summary).transcripts_read).toBe(2);
    expect(readFileSync(join(out, 'timeline.md'), 'utf-8')).not.toContain('Other project work');
  });

  it('reports the transcripts of a removed worktree as unplaced instead of dropping them silently', () => {
    writeTranscript('-gone-wt', 'g1.jsonl', [userPrompt('2026-12-16T13:00:00Z', join(root, 'gone-wt'), 'g1', 'Removed worktree work')]);
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], parent);
    expect(result.status, result.stderr).toBe(0);
    expect((JSON.parse(result.stdout) as Summary).unplaced_transcripts).toBe(1);
    expect(readFileSync(join(out, 'timeline.md'), 'utf-8')).not.toContain('Removed worktree work');
  });

  it('titles a slash command by the arguments the owner typed, without the command markup', () => {
    writeTranscript('-parent-proj', 'c1.jsonl', [
      userPrompt('2026-12-16T12:00:00Z', parent, 'c1', '<command-message>plan</command-message>\n<command-name>/plan</command-name>\n<command-args>MARKER-ARGS tidy the release notes</command-args>'),
    ]);
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], parent);
    expect(result.status, result.stderr).toBe(0);
    const timeline = readFileSync(join(out, 'timeline.md'), 'utf-8');
    expect(timeline).toContain('MARKER-ARGS tidy the release notes');
    expect(timeline).not.toContain('<command-');
  });

  it('counts every commit of a long history without a git output error', () => {
    manyCommits(parent, 20_000);
    const out = join(root, 'out');
    const result = run(TIMELINE, ['--out', out], parent);
    expect(result.status, result.stderr).toBe(0);
    // The three fixture commits and the 20000 of the long history.
    expect((JSON.parse(result.stdout) as Summary).sources.commits).toBe(20_003);
  }, 180_000);
});

describe('Windows executable search', () => {
  it('hardens the search in each project-journey script before it runs git', () => {
    for (const script of [TIMELINE, WEEKS, YEAR]) {
      const text = readFileSync(script, 'utf-8');
      expect(text, script).toMatch(/^import \{ hardenWindowsExeSearch \} from /m);
      expect(text, script).toMatch(/^hardenWindowsExeSearch\(\);$/m);
    }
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

  it('refuses to overwrite a README it did not write and keeps the notes beside the week files', () => {
    const { tl, out } = writeDemo();
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'README.md'), '# My notes\n');
    writeFileSync(join(out, '2026-W10-retro.md'), 'my retro\n');
    const result = run(WEEKS, [tl, '--out', out], root);
    expect(result.status).toBe(1);
    expect(readFileSync(join(out, 'README.md'), 'utf-8')).toBe('# My notes\n');
    expect(readFileSync(join(out, '2026-W10-retro.md'), 'utf-8')).toBe('my retro\n');
  });

  it('writes and verifies the week files while a note of the owner beside them stays', () => {
    const { tl, out } = writeDemo();
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, '2026-W10-retro.md'), 'my retro\n');
    const written = run(WEEKS, [tl, '--out', out], root);
    expect(written.status, written.stderr).toBe(0);
    expect(run(WEEKS, [tl, '--verify', out], root).status).toBe(0);
    expect(readFileSync(join(out, '2026-W10-retro.md'), 'utf-8')).toBe('my retro\n');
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

  // A directory outside any repository has the state root OMC_STATE_DIR/non-git: the owner's real state directory stays untouched.
  const yearRun = (args: string[], cwd: string) => run(YEAR, args, cwd, { OMC_STATE_DIR: join(root, 'state'), CLAUDE_PLUGIN_ROOT: '' });
  const yearHtml = (): string => join(root, 'state', 'non-git', 'journey', 'year-2026.html');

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
    const result = yearRun(['--year', '2026'], work);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('sessions: 3');
    const html = yearHtml();
    expect(result.stdout).toContain(html);
    const plain = readFileSync(html, 'utf-8');
    expect(plain).not.toContain('MARKER-ALPHA');
    expect(plain).not.toContain('MARKER-BETA');

    const withTitles = yearRun(['--year', '2026', '--with-titles'], work);
    expect(withTitles.status, withTitles.stderr).toBe(0);
    expect(readFileSync(html, 'utf-8')).toContain('MARKER-ALPHA');
    expect(readFileSync(html, 'utf-8')).not.toContain('MARKER-OLD');
  });

  it('reports no data and writes nothing when the history is empty', () => {
    const work = join(root, 'work');
    mkdirSync(work, { recursive: true });
    const result = yearRun(['--year', '2026'], work);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('no data: no sessions in 2026');
    expect(existsSync(yearHtml())).toBe(false);
  });

  it('writes under the .omc of a repository when it runs inside one', () => {
    writeYear();
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q']);
    commitAt(repo, 'README.md', 'start', '2026-01-02T10:00:00Z');
    const result = run(YEAR, ['--year', '2026'], repo, { OMC_STATE_DIR: '', CLAUDE_PLUGIN_ROOT: '' });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(repo, '.omc', 'journey', 'year-2026.html'))).toBe(true);
  });

  it('writes under the .omc of the main checkout when it runs inside a git worktree', () => {
    writeYear();
    const worktree = join(root, 'side-tree');
    git(parent, ['worktree', 'add', '-q', '-b', 'side', worktree]);
    const result = run(YEAR, ['--year', '2026'], worktree, { OMC_STATE_DIR: '', CLAUDE_PLUGIN_ROOT: '' });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(parent, '.omc', 'journey', 'year-2026.html'))).toBe(true);
    expect(existsSync(join(worktree, '.omc', 'journey'))).toBe(false);
  });

  it('writes under the .omc of the worktree of a bare repository', () => {
    writeYear();
    const bare = join(root, 'bare.git');
    const worktree = join(root, 'bare-tree');
    git(root, ['clone', '-q', '--bare', parent, bare]);
    git(bare, ['worktree', 'add', '-q', '-b', 'side', worktree]);
    const result = run(YEAR, ['--year', '2026'], worktree, { OMC_STATE_DIR: '', CLAUDE_PLUGIN_ROOT: '' });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(worktree, '.omc', 'journey', 'year-2026.html'))).toBe(true);
  });

  it('reports the figures of the year, counting only the sessions and commits inside it', () => {
    writeYear();
    // The year boundary: a prompt at 23:59 on the last day of 2025 and one at midnight on 1 January 2027 are outside 2026.
    writeTranscript('-parent-proj', 'edge-before.jsonl', [userPrompt('2025-12-31T23:59:00Z', parent, 'eb', 'EDGE-BEFORE')]);
    writeTranscript('-parent-proj', 'edge-after.jsonl', [userPrompt('2027-01-01T00:00:00Z', parent, 'ea', 'EDGE-AFTER')]);
    // Commits around the year boundary: the two after midnight on 1 January 2026 count, the two outside 2026 do not.
    commitAt(parent, 'edge-1.txt', 'edge before', '2025-12-31T23:30:00Z');
    commitAt(parent, 'edge-2.txt', 'edge first', '2026-01-01T00:30:00Z');
    commitAt(parent, 'edge-3.txt', 'edge second', '2026-01-01T01:00:00Z');
    commitAt(parent, 'edge-4.txt', 'edge after', '2027-01-01T00:30:00Z');
    const work = join(root, 'work');
    mkdirSync(work, { recursive: true });
    const result = yearRun(['--year', '2026'], work);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('sessions: 3\n');
    expect(result.stdout).toContain('prompts: 3\n');
    expect(result.stdout).toContain('tokens: 6\n');
    expect(result.stdout).toContain('cache_tokens: 0\n');
    expect(result.stdout).toContain('projects: 1\n');
    expect(result.stdout).toContain('busiest_day: 2026-02-01 (1)\n');
    expect(result.stdout).toContain('longest_streak_days: 1\n');
    // The commits of the fixture as git lists their committer dates, counted by the year they fall in: the three fixture commits of 2026 and
    // the two edge commits inside it.
    const dates = execFileSync('git', ['-C', parent, 'log', '--branches', '--format=%cI'], { encoding: 'utf-8' }).trim().split('\n');
    const expected = dates.filter((date) => date.startsWith('2026-')).length;
    expect(expected).toBe(5);
    expect(result.stdout).toContain(`commits: ${expected}\n`);
  });

  it('labels the commit figure as commits of the repositories, not as the owner\'s commits', () => {
    writeYear();
    const work = join(root, 'work');
    mkdirSync(work, { recursive: true });
    expect(yearRun(['--year', '2026'], work).status).toBe(0);
    expect(readFileSync(yearHtml(), 'utf-8')).toContain('<th>Commits in the repositories</th>');
  });

  it('counts the usage of the subagent transcripts of a counted session', () => {
    writeYear();
    mkdirSync(join(claudeDir, 'projects', '-parent-proj', 'y1', 'subagents'), { recursive: true });
    writeFileSync(
      join(claudeDir, 'projects', '-parent-proj', 'y1', 'subagents', 'agent-1.jsonl'),
      `${JSON.stringify(assistantText('2026-02-01T10:06:00Z', parent, 'y1', 'sa1', 'Subagent work', { input_tokens: 7, output_tokens: 2 }, true))}\n`,
    );
    const work = join(root, 'work');
    mkdirSync(work, { recursive: true });
    const result = yearRun(['--year', '2026'], work);
    expect(result.status, result.stderr).toBe(0);
    // The session's own usage (4 input, 2 output) and the subagent transcript (7 input, 2 output).
    expect(result.stdout).toContain('tokens: 15\n');
  });

  it('does not count a removed worktree as a project and reports its transcript as unplaced', () => {
    writeYear();
    writeTranscript('-gone-wt', 'gone.jsonl', [userPrompt('2026-07-01T10:00:00Z', join(root, 'gone-wt'), 'gone', 'MARKER-GONE work')]);
    const work = join(root, 'work');
    mkdirSync(work, { recursive: true });
    const result = yearRun(['--year', '2026'], work);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('projects: 1\n');
    expect(result.stdout).toContain('unplaced_transcripts: 1\n');
  });
});

describe('git helper isolation', () => {
  it('builds fixture commits under a global git config that cannot sign', () => {
    const config = join(root, 'signing.gitconfig');
    writeFileSync(config, '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /nonexistent/gpg-for-test\n');
    const saved = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = config;
    try {
      expect(() => commitAt(parent, 'd.txt', 'fourth subject', '2026-12-18T09:00:00Z')).not.toThrow();
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = saved;
    }
  });
});
