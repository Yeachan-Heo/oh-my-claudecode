import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, delimiter, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');
const COLLECTOR = join(SKILLS_DIR, 'repo-health', 'scripts', 'collect-metrics.mjs');
const CSV_HEADER = 'date,open_issues,open_prs,prs_merged_7d,median_pr_merge_hours_7d,untriaged_issues';

function readSkill(name: string): string {
  return readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8');
}

describe('actions-audit skill', () => {
  it('numbers its checklist 1 to 18 without repeats', () => {
    const numbers = [...readSkill('actions-audit').matchAll(/^(\d+)\. \*\*/gm)].map((match) => Number(match[1]));
    expect(numbers).toEqual(Array.from({ length: 18 }, (_, index) => index + 1));
  });

  it('keeps the approval contract, the staged-diff scope and the workflow rules', () => {
    const body = readSkill('actions-audit');
    for (const text of ['[APPROVED]', '[REJECTED]', 'git diff --staged', '--report-only', 'pull_request_target', 'permissions:']) {
      expect(body, text).toContain(text);
    }
  });

  it('does not depend on the gemini-cli policy file', () => {
    expect(readSkill('actions-audit')).not.toContain('ci-policy.toml');
  });

  it('names the Apache-2.0 source file it ports', () => {
    expect(readSkill('actions-audit')).toContain('gemini-cli/tools/gemini-cli-bot/.gemini/skills/critique/SKILL.md');
  });
});

describe('repo-health skill', () => {
  it('names the CSV columns the collector writes', () => {
    expect(readSkill('repo-health')).toContain(CSV_HEADER);
  });

  it('names the Apache-2.0 source file it ports', () => {
    expect(readSkill('repo-health')).toContain('gemini-cli/tools/gemini-cli-bot/.gemini/skills/metrics/SKILL.md');
  });

  it('runs the collector through the skill-directory fallback lookup', () => {
    const body = readSkill('repo-health');
    expect(body).toContain('"${CLAUDE_SKILL_DIR}"');
    expect(body).toContain('node "$H/scripts/collect-metrics.mjs" --date YYYY-MM-DD');
    expect(body).not.toContain('{skill_dir}');
  });

  it('requires three distinct dates before measuring a trend', () => {
    expect(readSkill('repo-health')).toContain('three distinct dates');
  });
});

function rows(count: number, make: (number: number) => object): object[] {
  return Array.from({ length: count }, (_, index) => make(index + 1));
}

const ISSUES = [
  { number: 1, labels: [] },
  { number: 2, labels: [] },
  { number: 3, labels: [{ name: 'bug' }] },
  { number: 4, labels: [{ name: 'enhancement' }] },
];

const THREE_OPEN_PRS = [
  { number: 10, state: 'OPEN', createdAt: '2026-12-14T00:00:00Z', mergedAt: null },
  { number: 11, state: 'OPEN', createdAt: '2026-12-15T00:00:00Z', mergedAt: null },
  { number: 12, state: 'OPEN', createdAt: '2026-12-15T12:00:00Z', mergedAt: null },
];

const MERGED_AND_OPEN_PRS = [
  // 10 h to merge, merged inside the 7 days ending on 2026-12-16
  { number: 20, state: 'MERGED', createdAt: '2026-12-10T00:00:00Z', mergedAt: '2026-12-10T10:00:00Z' },
  // 24 h to merge, merged inside the window
  { number: 21, state: 'MERGED', createdAt: '2026-12-12T00:00:00Z', mergedAt: '2026-12-13T00:00:00Z' },
  // merged before the window: not counted
  { number: 22, state: 'MERGED', createdAt: '2026-11-30T00:00:00Z', mergedAt: '2026-12-01T00:00:00Z' },
  { number: 23, state: 'OPEN', createdAt: '2026-12-15T00:00:00Z', mergedAt: null },
];

// Fake gh on PATH. The pull request list answers `--state merged` with `merged` and every other state with `open`.
// A null pull request list makes the fake exit 1, as gh does when it fails.
function writeFakeGh(
  dir: string,
  pulls: { open: unknown[]; merged: unknown[] } | null,
  issues: unknown[] = ISSUES,
): void {
  mkdirSync(dir, { recursive: true });
  const prBody = (rows: unknown[]) => `cat <<'EOF'\n${JSON.stringify(rows)}\nEOF`;
  const prOutput = pulls === null
    ? 'exit 1'
    : `case "$*" in
      *"--state merged"*)
        ${prBody(pulls.merged)}
        ;;
      *)
        ${prBody(pulls.open)}
        ;;
    esac`;
  const script = `#!/bin/sh
if [ -n "$GH_ARGS_LOG" ]; then printf '%s\\n' "$*" >> "$GH_ARGS_LOG"; fi
case "$1 $2" in
  "issue list")
    cat <<'EOF'
${JSON.stringify(issues)}
EOF
    ;;
  "pr list")
    ${prOutput}
    ;;
  *) exit 1 ;;
esac
`;
  const path = join(dir, 'gh');
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

function runCollector(fakeDir: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [COLLECTOR, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fakeDir}${delimiter}${process.env.PATH ?? ''}`, ...extraEnv },
  });
}

function readRows(path: string): string[] {
  return readFileSync(path, 'utf8').trimEnd().split('\n');
}

function repositoryId(repo: string): string {
  const git = (args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  const top = git(['rev-parse', '--show-toplevel']).stdout.trim();
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim();
  const primary = basename(common) === '.git' && !common.includes('/.git/modules/') && dirname(common) !== top
    ? dirname(common)
    : top;
  const remote = git(['remote', 'get-url', 'origin']);
  const source = remote.status === 0 && remote.stdout.trim() ? remote.stdout.trim() : primary;
  const name = basename(primary).replace(/[^a-zA-Z0-9_-]/g, '_') || 'repo';
  return `${name}-${createHash('sha256').update(source).digest('hex').slice(0, 16)}`;
}

describe.skipIf(process.platform === 'win32')('repo-health collect-metrics.mjs', () => {
  let root: string;
  let okDir: string;
  let mergedDir: string;
  let failDir: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-repo-health-'));
    okDir = join(root, 'gh-open');
    mergedDir = join(root, 'gh-merged');
    failDir = join(root, 'gh-fail');
    writeFakeGh(okDir, { open: THREE_OPEN_PRS, merged: [] });
    writeFakeGh(mergedDir, {
      open: MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'OPEN'),
      merged: MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'MERGED'),
    });
    writeFakeGh(failDir, null);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('adds the header and one row on the first run', () => {
    const out = join(root, 'first.csv');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('adds a record separator when the existing CSV has no trailing newline', () => {
    const out = join(root, 'no-newline.csv');
    writeFileSync(out, `${CSV_HEADER}\n2026-12-15,4,3,0,,1`);
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-15,4,3,0,,1', '2026-12-16,4,3,0,,2']);
  });

  it('appends the next day without repeating the header', () => {
    const out = join(root, 'first.csv');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-17']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2', '2026-12-17,4,3,0,,2']);
  });

  it('exits 2 and leaves the file unchanged when the date already has a row', () => {
    const out = join(root, 'duplicate.csv');
    const first = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(first.status, first.stderr).toBe(0);
    const before = readFileSync(out, 'utf8');
    const second = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(second.status).toBe(2);
    expect(second.stderr).toMatch(/date already present/);
    expect(readFileSync(out, 'utf8')).toBe(before);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('counts merged pull requests and the median merge time inside the 7-day window', () => {
    const out = join(root, 'merged.csv');
    const result = runCollector(mergedDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,1,2,17,2']);
  });

  it('bounds the merged pull request search at the requested date', () => {
    const out = join(root, 'bounded.csv');
    const argsLog = join(root, 'gh-args-bounded.log');
    const result = runCollector(mergedDir, ['--out', out, '--date', '2026-12-16'], { GH_ARGS_LOG: argsLog });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').split('\n');
    expect(lines).toContain(
      'pr list --state merged --search merged:2026-12-10..2026-12-16 --json number,createdAt,mergedAt --limit 1000',
    );
  });

  it('exits 2 and leaves an existing file unchanged when gh fails', () => {
    const out = join(root, 'fail.csv');
    writeFileSync(out, 'OLD\n');
    const result = runCollector(failDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status).toBe(2);
    expect(readFileSync(out, 'utf8')).toBe('OLD\n');
  });

  it('exits 2 and writes nothing when the open issue list reaches the 1000-row limit', () => {
    const limitDir = join(root, 'gh-issue-limit');
    writeFakeGh(limitDir, { open: THREE_OPEN_PRS, merged: [] }, rows(1000, (number) => ({ number, labels: [] })));
    const out = join(root, 'issue-limit.csv');
    const result = runCollector(limitDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/truncated at 1000/);
    expect(existsSync(out)).toBe(false);
  });

  it('exits 2 and writes nothing when the open pull request list reaches the 1000-row limit', () => {
    const limitDir = join(root, 'gh-pr-limit');
    writeFakeGh(limitDir, {
      open: rows(1000, (number) => ({ number, state: 'OPEN', createdAt: '2026-12-01T00:00:00Z', mergedAt: null })),
      merged: [],
    });
    const out = join(root, 'pr-limit.csv');
    const result = runCollector(limitDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/truncated at 1000/);
    expect(existsSync(out)).toBe(false);
  });

  it('writes the default output under the repo OMC state root when run from a subdirectory', () => {
    const repo = join(root, 'nested-repo');
    const sub = join(repo, 'pkg', 'deep');
    mkdirSync(sub, { recursive: true });
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: sub,
      encoding: 'utf8',
      env: { ...process.env, OMC_STATE_DIR: '', PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(join(repo, '.omc', 'repo-health', repositoryId(repo), 'metrics-timeseries.csv')))
      .toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('runs from a standalone install layout with helpers under hooks/lib', () => {
    const standalone = join(root, 'standalone');
    cpSync(join(SKILLS_DIR, 'repo-health'), join(standalone, 'skills', 'repo-health'), { recursive: true });
    mkdirSync(join(standalone, 'hooks', 'lib'), { recursive: true });
    for (const helper of ['state-root.mjs', 'windows-search.mjs']) {
      cpSync(join(REPO_ROOT, 'scripts', 'lib', helper), join(standalone, 'hooks', 'lib', helper));
    }
    const out = join(root, 'standalone.csv');
    const result = spawnSync(
      process.execPath,
      [join(standalone, 'skills', 'repo-health', 'scripts', 'collect-metrics.mjs'), '--out', out, '--date', '2026-12-16'],
      {
        cwd: standalone,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('keeps remote-backed checkouts and their linked worktrees on one series and other repositories separate', () => {
    const workspace = join(root, 'worktree-workspace');
    const central = join(root, 'worktree-state');
    const repoA = join(workspace, 'alpha');
    const repoB = join(workspace, 'beta');
    const worktree = join(workspace, 'alpha-worktree');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-wt' }));
    expect(spawnSync('git', ['init', '-q', repoA]).status).toBe(0);
    expect(spawnSync('git', ['init', '-q', repoB]).status).toBe(0);
    expect(spawnSync('git', ['-C', repoA, 'remote', 'add', 'origin', 'https://github.com/example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repoB, 'remote', 'add', 'origin', 'https://github.com/example/beta.git']).status).toBe(0);
    writeFileSync(join(repoA, 'README.md'), 'alpha\n');
    expect(spawnSync('git', ['-C', repoA, 'add', 'README.md']).status).toBe(0);
    expect(spawnSync('git', ['-C', repoA, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init']).status).toBe(0);
    expect(spawnSync('git', ['-C', repoA, 'worktree', 'add', '-q', '-b', 'wt', worktree]).status).toBe(0);
    const run = (repo: string, date: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const checkout = run(repoA, '2026-12-16');
    const linked = run(worktree, '2026-12-17');
    const other = run(repoB, '2026-12-16');
    expect(checkout.status, checkout.stderr).toBe(0);
    expect(linked.status, linked.stderr).toBe(0);
    expect(other.status, other.stderr).toBe(0);
    const workspaceId = `ws-wt-${createHash('sha256').update('ws-wt').digest('hex').slice(0, 16)}`;
    const seriesA = join(central, workspaceId, 'repo-health', repositoryId(repoA), 'metrics-timeseries.csv');
    const seriesB = join(central, workspaceId, 'repo-health', repositoryId(repoB), 'metrics-timeseries.csv');
    expect(readRows(seriesA)).toEqual([
      CSV_HEADER,
      '2026-12-16,4,3,0,,2',
      '2026-12-17,4,3,0,,2',
    ]);
    expect(readRows(seriesB)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(seriesB).not.toBe(seriesA);
  });

  it('keeps sibling repositories separate in a shared workspace state root', () => {
    const workspace = join(root, 'workspace');
    const central = join(root, 'central-state');
    const repoA = join(workspace, 'repo-a');
    const repoB = join(workspace, 'repo-b');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws' }));
    expect(spawnSync('git', ['init', '-q', repoA]).status).toBe(0);
    expect(spawnSync('git', ['init', '-q', repoB]).status).toBe(0);
    const run = (repo: string) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const first = run(repoA);
    const second = run(repoB);
    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);
    const workspaceId = `ws-${createHash('sha256').update('ws').digest('hex').slice(0, 16)}`;
    const seriesA = join(central, workspaceId, 'repo-health', repositoryId(repoA), 'metrics-timeseries.csv');
    const seriesB = join(central, workspaceId, 'repo-health', repositoryId(repoB), 'metrics-timeseries.csv');
    expect(readRows(seriesA)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(readRows(seriesB)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(seriesA).not.toBe(seriesB);
  });

  it('exits 2 and writes nothing for an impossible date', () => {
    const out = join(root, 'bad-date.csv');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-02-30']);
    expect(result.status).toBe(2);
    expect(existsSync(out)).toBe(false);
  });
});
