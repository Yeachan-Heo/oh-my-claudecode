/**
 * `omc dream` (opt-in: OMC_DREAM=1): the dry run writes nothing, submit/promote/reject/defer move proposals through the
 * wish store, and the loop template runs the dry run only.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dreamDecisionCommand, dreamDryRunCommand, dreamLoopTemplateCommand } from '../cli/dream.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { advanceWishTurn, captureWish, listWishes } from '../../scripts/lib/wishlist.mjs';

const DREAM_ON = { OMC_DREAM: '1' };
const DREAM_AND_WISHES = { OMC_DREAM: '1', OMC_WISHLIST: '1' };
const DAY_MS = 24 * 60 * 60 * 1000;

interface Proposal {
  id: string;
  classification: string;
  text: string;
  evidence: string;
}

interface Preview {
  advisory: boolean;
  execution_allowed: boolean;
  delivery_spend_allowed: boolean;
  proposals: Proposal[];
}

let repo: string;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'dream-'));
  git(repo, ['init', '-q']);
  writeRepoFile('.gitignore', '.omc/\n');
  git(repo, ['add', '.gitignore']);
  git(repo, ['commit', '-q', '-m', 'init']);
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=dream-test', '-c', 'user.email=dream-test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function writeRepoFile(relPath: string, content: string): void {
  const path = join(repo, relPath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** Commits a new content of one file; each call is one commit that touches the file. */
function commitTo(relPath: string, content: string): void {
  writeRepoFile(relPath, content);
  git(repo, ['add', relPath]);
  git(repo, ['commit', '-q', '-m', `change ${relPath}`]);
}

/** Every entry under a folder with its size and mtime, so a write into any subfolder shows up. */
function snapshotTree(dir: string): string[] {
  const entries: string[] = [];
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder).sort()) {
      const path = join(folder, name);
      const info = statSync(path);
      entries.push(`${relative(dir, path)} ${info.size} ${info.mtimeMs}`);
      if (info.isDirectory()) walk(path);
    }
  };
  walk(dir);
  return entries;
}

function omcDir(): string {
  return join(repo, '.omc');
}

function dryRunPreview(): Preview {
  const result = dreamDryRunCommand({ json: true, limit: 20 }, { cwd: repo, env: DREAM_ON });
  expect(result.code).toBe(0);
  return JSON.parse(result.stdout) as Preview;
}

/** Four commits that touch src/a.ts: the refactor warning case. */
function fourCommitsOnOneFile(): void {
  commitTo('src/a.ts', 'export const a = 1;\n');
  commitTo('src/a.ts', 'export const a = 2;\n');
  commitTo('src/a.ts', 'export const a = 3;\n');
  commitTo('src/a.ts', 'export const a = 4;\n');
}

describe('omc dream from a subdirectory', () => {
  it('reads and writes the state of the repo root, not of the subdirectory', () => {
    // The project lives under the home directory and keeps its own .omc (no OMC_STATE_DIR), as a real repo does.
    const project = realpathSync(mkdtempSync(join(homedir(), 'dream-subdir-')));
    try {
      git(project, ['init', '-q']);
      git(project, ['commit', '-q', '--allow-empty', '-m', 'init']);
      const subdir = join(project, 'packages', 'app');
      mkdirSync(subdir, { recursive: true });
      const omcRoot = getOmcRoot(project);
      captureWish(omcRoot, { wish_key: 'ux:a', kind: 'question', text: 'Keep the menu?', evidence: 'src/menu.ts:3' });

      const preview = JSON.parse(dreamDryRunCommand({ json: true, limit: 20 }, { cwd: subdir, env: DREAM_AND_WISHES }).stdout) as Preview;
      const proposal = preview.proposals.find((item) => item.classification === 'dreaming_exploration_proposal');
      expect(proposal?.text).toContain('Keep the menu?');

      advanceWishTurn(omcRoot);
      const id = proposal?.id ?? '';
      expect(dreamDecisionCommand('submit', id, { cwd: subdir, env: DREAM_AND_WISHES }).code).toBe(0);
      expect(listWishes(omcRoot).map((record) => record.wish_key)).toContain(`dream:${id}`);
      expect(existsSync(getOmcRoot(subdir))).toBe(false);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe('omc dream dry-run', () => {
  it('is off without OMC_DREAM=1', () => {
    const result = dreamDryRunCommand({ json: false, limit: 20 }, { cwd: repo, env: {} });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('OMC_DREAM=1');
  });

  it('reports a refactor warning for a file changed in 4 commits and writes nothing', () => {
    fourCommitsOnOneFile();
    mkdirSync(join(omcDir(), 'state'), { recursive: true });
    writeFileSync(join(omcDir(), 'state', 'keep.json'), '{}\n');
    const before = snapshotTree(omcDir());

    const preview = dryRunPreview();

    expect(preview.advisory).toBe(true);
    expect(preview.execution_allowed).toBe(false);
    expect(preview.delivery_spend_allowed).toBe(false);
    const refactor = preview.proposals.find((proposal) => proposal.classification === 'dreaming_refactor_warning');
    expect(refactor?.text).toContain('src/a.ts');
    expect(git(repo, ['status', '--porcelain'])).toBe('');
    expect(snapshotTree(omcDir())).toEqual(before);
  });

  it('does not report a file changed in fewer than 3 of the commits', () => {
    commitTo('src/a.ts', 'export const a = 1;\n');
    commitTo('src/a.ts', 'export const a = 2;\n');

    const preview = dryRunPreview();

    expect(preview.proposals.filter((proposal) => proposal.classification === 'dreaming_refactor_warning')).toEqual([]);
  });

  it('reports a memory consolidation when the same blocker text is in two goal_user_blocked rows', () => {
    mkdirSync(join(omcDir(), 'ultragoal'), { recursive: true });
    writeFileSync(
      join(omcDir(), 'ultragoal', 'ledger.jsonl'),
      [
        { event: 'goal_user_blocked', goalId: 'g1', status: 'in_progress', evidence: 'waiting for the  API key' },
        { event: 'goal_user_blocked', goalId: 'g2', status: 'in_progress', evidence: 'waiting for the API key' },
        { event: 'goal_completed', goalId: 'g3', evidence: 'waiting for the API key' },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    );

    const consolidation = dryRunPreview().proposals.filter((proposal) => proposal.classification === 'dreaming_memory_consolidation');

    expect(consolidation).toHaveLength(1);
    expect(consolidation[0].text).toContain('waiting for the API key');
    expect(consolidation[0].evidence).toContain('2 blocker rows');
  });

  it('does not report a single goal_blocked row as consolidation', () => {
    mkdirSync(join(omcDir(), 'ultragoal'), { recursive: true });
    writeFileSync(
      join(omcDir(), 'ultragoal', 'ledger.jsonl'),
      `${JSON.stringify({ event: 'goal_blocked', goalId: 'g1', evidence: 'waiting for the API key' })}\n`,
    );

    const preview = dryRunPreview();

    expect(preview.proposals.filter((proposal) => proposal.classification === 'dreaming_memory_consolidation')).toEqual([]);
  });

  it('suggests archiving plans in .omc that are older than 30 days', () => {
    mkdirSync(join(omcDir(), 'plans'), { recursive: true });
    writeFileSync(join(omcDir(), 'plans', 'old.md'), '# old\n');
    writeFileSync(join(omcDir(), 'plans', 'fresh.md'), '# fresh\n');
    const old = new Date(Date.now() - 40 * DAY_MS);
    utimesSync(join(omcDir(), 'plans', 'old.md'), old, old);

    const archive = dryRunPreview().proposals.filter((proposal) => proposal.classification === 'dreaming_archive_suggestion');

    expect(archive).toHaveLength(1);
    expect(archive[0].evidence).toBe('.omc/plans/old.md');
  });

  it('turns open wishes into exploration proposals, but not the wishes that came from dream proposals', () => {
    advanceWishTurn(getOmcRoot(repo));
    captureWish(getOmcRoot(repo), { wish_key: 'ux:a', kind: 'question', text: 'Keep the menu?', evidence: 'src/menu.ts:3' });
    advanceWishTurn(getOmcRoot(repo));
    captureWish(getOmcRoot(repo), { wish_key: 'dream:0123456789ab', kind: 'idea', text: 'From a dream', evidence: 'git log -20' });

    const exploration = dryRunPreview().proposals.filter((proposal) => proposal.classification === 'dreaming_exploration_proposal');

    expect(exploration.map((proposal) => proposal.text)).toEqual(['Open wish ux:a: Keep the menu?']);
  });

  it('prints the proposals as text without the JSON flag', () => {
    fourCommitsOnOneFile();

    const result = dreamDryRunCommand({ json: false, limit: 20 }, { cwd: repo, env: DREAM_ON });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('dreaming_refactor_warning');
    expect(result.stdout).toContain('nothing was written');
  });
});

describe('omc dream submit, promote, reject and defer', () => {
  function refactorId(): string {
    const id = dryRunPreview().proposals.find((proposal) => proposal.classification === 'dreaming_refactor_warning')?.id;
    if (!id) throw new Error('fixture has no refactor proposal');
    return id;
  }

  it('refuses submit without OMC_WISHLIST=1', () => {
    fourCommitsOnOneFile();
    const result = dreamDecisionCommand('submit', refactorId(), { cwd: repo, env: DREAM_ON });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('OMC_WISHLIST=1');
  });

  it('submits a proposal as an idea wish under the dream key', () => {
    fourCommitsOnOneFile();
    const id = refactorId();

    const result = dreamDecisionCommand('submit', id, { cwd: repo, env: DREAM_AND_WISHES });

    expect(result.code).toBe(0);
    const wish = listWishes(getOmcRoot(repo)).find((record) => record.wish_key === `dream:${id}`);
    expect(wish?.kind).toBe('idea');
    expect(wish?.status).toBe('open');
    expect(wish?.evidence.length).toBeGreaterThan(0);
  });

  it('refuses an id that no dry run proposes', () => {
    fourCommitsOnOneFile();
    const result = dreamDecisionCommand('submit', 'ffffffffffff', { cwd: repo, env: DREAM_AND_WISHES });
    expect(result.code).toBe(1);
  });

  it('refuses submit in the same turn as another wish', () => {
    fourCommitsOnOneFile();
    const id = refactorId();
    captureWish(getOmcRoot(repo), { wish_key: 'ux:a', kind: 'question', text: 'Keep the menu?', evidence: 'src/menu.ts:3' });

    const result = dreamDecisionCommand('submit', id, { cwd: repo, env: DREAM_AND_WISHES });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('later turn');
  });

  it('promotes a submitted proposal: marks it done, prints its text and changes no repo file', () => {
    fourCommitsOnOneFile();
    const id = refactorId();
    expect(dreamDecisionCommand('submit', id, { cwd: repo, env: DREAM_AND_WISHES }).code).toBe(0);
    const statusBefore = git(repo, ['status', '--porcelain']);
    const fileBefore = readFileSync(join(repo, 'src', 'a.ts'), 'utf8');

    const result = dreamDecisionCommand('promote', id, { cwd: repo, env: DREAM_AND_WISHES });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('src/a.ts');
    expect(listWishes(getOmcRoot(repo)).find((record) => record.wish_key === `dream:${id}`)?.status).toBe('done');
    expect(git(repo, ['status', '--porcelain'])).toBe(statusBefore);
    expect(readFileSync(join(repo, 'src', 'a.ts'), 'utf8')).toBe(fileBefore);
  });

  it('refuses to promote a proposal that was never submitted', () => {
    fourCommitsOnOneFile();
    const result = dreamDecisionCommand('promote', refactorId(), { cwd: repo, env: DREAM_AND_WISHES });
    expect(result.code).toBe(1);
  });

  it('defers a submitted proposal and keeps it open, then rejects it and refuses later decisions', () => {
    fourCommitsOnOneFile();
    const id = refactorId();
    expect(dreamDecisionCommand('submit', id, { cwd: repo, env: DREAM_AND_WISHES }).code).toBe(0);

    const deferred = dreamDecisionCommand('defer', id, { cwd: repo, env: DREAM_AND_WISHES });
    expect(deferred.code).toBe(0);
    expect(listWishes(getOmcRoot(repo)).find((record) => record.wish_key === `dream:${id}`)?.status).toBe('open');

    const rejected = dreamDecisionCommand('reject', id, { cwd: repo, env: DREAM_AND_WISHES });
    expect(rejected.code).toBe(0);
    expect(listWishes(getOmcRoot(repo)).find((record) => record.wish_key === `dream:${id}`)?.status).toBe('dropped');

    expect(dreamDecisionCommand('promote', id, { cwd: repo, env: DREAM_AND_WISHES }).code).toBe(1);
  });

  it('tells the truth when a rejected proposal is submitted again', () => {
    fourCommitsOnOneFile();
    const id = refactorId();
    expect(dreamDecisionCommand('submit', id, { cwd: repo, env: DREAM_AND_WISHES }).code).toBe(0);
    expect(dreamDecisionCommand('reject', id, { cwd: repo, env: DREAM_AND_WISHES }).code).toBe(0);
    const stateBefore = snapshotTree(omcDir());

    const again = dreamDecisionCommand('submit', id, { cwd: repo, env: DREAM_AND_WISHES });

    expect(again.stdout).toContain('nothing changed');
    expect(snapshotTree(omcDir())).toEqual(stateBefore);

    expect(again.code).toBe(1);
    expect(again.stdout).toContain('dropped');
    expect(listWishes(getOmcRoot(repo)).find((record) => record.wish_key === `dream:${id}`)?.status).toBe('dropped');
  });
});

describe('omc dream loop-template', () => {
  it('is off without OMC_DREAM=1', () => {
    expect(dreamLoopTemplateCommand({ env: {} }).code).toBe(1);
  });

  it('runs the dry run and never submits', () => {
    const result = dreamLoopTemplateCommand({ env: DREAM_ON });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('omc dream dry-run');
    expect(result.stdout).not.toContain('submit');
  });
});
