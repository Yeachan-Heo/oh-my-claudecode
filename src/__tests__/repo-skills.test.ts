import { spawn, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, delimiter, dirname, join, resolve } from 'path';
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

  it('resolves the collector through the skill directory or the plugin root', () => {
    const body = readSkill('repo-health');
    expect(body).toContain('"${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT:-}/skills/repo-health" "${OMC_PLUGIN_ROOT:-}/skills/repo-health"');
    expect(body).toContain('node "$H/scripts/collect-metrics.mjs"');
    expect(body).not.toContain('{skill_dir}');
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

// 20 h, 5 h and 12 h to merge: the unsorted durations have median 12.
const ODD_MERGED_AND_OPEN_PRS = [
  { number: 30, state: 'MERGED', createdAt: '2026-12-10T00:00:00Z', mergedAt: '2026-12-10T20:00:00Z' },
  { number: 31, state: 'MERGED', createdAt: '2026-12-11T00:00:00Z', mergedAt: '2026-12-11T05:00:00Z' },
  { number: 32, state: 'MERGED', createdAt: '2026-12-12T00:00:00Z', mergedAt: '2026-12-12T12:00:00Z' },
  { number: 33, state: 'OPEN', createdAt: '2026-12-15T00:00:00Z', mergedAt: null },
];

// 28 h and 10 h to merge: the unsorted even durations average to 19.
const EVEN_MERGED_AND_OPEN_PRS = [
  { number: 40, state: 'MERGED', createdAt: '2026-12-11T00:00:00Z', mergedAt: '2026-12-12T04:00:00Z' },
  { number: 41, state: 'MERGED', createdAt: '2026-12-10T00:00:00Z', mergedAt: '2026-12-10T10:00:00Z' },
  { number: 42, state: 'OPEN', createdAt: '2026-12-15T00:00:00Z', mergedAt: null },
];

const MERGED_AND_OPEN_PRS = [
  // merged exactly at the inclusive window start: 12 h to merge, counted
  { number: 19, state: 'MERGED', createdAt: '2026-12-09T12:00:00Z', mergedAt: '2026-12-10T00:00:00Z' },
  // 10 h to merge, merged inside the 7 days ending on 2026-12-16
  { number: 20, state: 'MERGED', createdAt: '2026-12-10T00:00:00Z', mergedAt: '2026-12-10T10:00:00Z' },
  // 24 h to merge, merged inside the window
  { number: 21, state: 'MERGED', createdAt: '2026-12-12T00:00:00Z', mergedAt: '2026-12-13T00:00:00Z' },
  // merged before the window: not counted
  { number: 22, state: 'MERGED', createdAt: '2026-11-30T00:00:00Z', mergedAt: '2026-12-01T00:00:00Z' },
  // merged exactly at the exclusive window end: not counted
  { number: 24, state: 'MERGED', createdAt: '2026-12-16T12:00:00Z', mergedAt: '2026-12-17T00:00:00Z' },
  // a merged list row without a timestamp is not a completed merge: not counted
  { number: 25, state: 'MERGED', createdAt: '2026-12-14T00:00:00Z', mergedAt: null },
  { number: 23, state: 'OPEN', createdAt: '2026-12-15T00:00:00Z', mergedAt: null },
];

// Fake gh on PATH. The pull request list answers `--state merged` with `merged` and every other state with `open`.
// A null pull request list makes the fake exit 1, as gh does when it fails.
function writeFakeGh(
  dir: string,
  pulls: { open: unknown[]; merged: unknown[] } | null,
  issues: unknown[] = ISSUES,
  logArgs = true,
  repoView: object | null = null,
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
${logArgs ? `printf '%s\\n' "$*" >> "${join(dir, 'args.log')}"\n` : ''}case "$1 $2" in
  "issue list")
    cat <<'EOF'
${JSON.stringify(issues)}
EOF
    ;;
  "pr list")
    ${prOutput}
    ;;
  "repo view")
    ${repoView ? `cat <<'EOF'\n${JSON.stringify(repoView)}\nEOF` : 'exit 1'}
    ;;
  *) exit 1 ;;
esac
`;
  const path = join(dir, 'gh');
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

function runCollector(fakeDir: string, args: string[]) {
  return spawnSync(process.execPath, [COLLECTOR, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GH_HOST: '', GH_REPO: '', PATH: `${fakeDir}${delimiter}${process.env.PATH ?? ''}` },
  });
}

function readRows(path: string): string[] {
  return readFileSync(path, 'utf8').trimEnd().split('\n');
}

function seriesDirectory(key: string, name: string): string {
  const safe = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-60) || 'repository';
  return `${safe}-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
}

function repositorySeries(stateRoot: string, repo: string): string {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: repo, encoding: 'utf8' });
  expect(top.status, top.stderr).toBe(0);
  const root = top.stdout.trim();
  return join(stateRoot, 'repo-health', seriesDirectory(root, basename(root)), 'metrics-timeseries.csv');
}

function holdSeriesLock(out: string, holdMs: number): { exit: Promise<void>; locked: Promise<void> } {
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { withStateFileLockSync } from ${JSON.stringify(join(REPO_ROOT, 'scripts', 'lib', 'atomic-write.mjs'))};
    const result = withStateFileLockSync(${JSON.stringify(out)}, () => {
      console.log('locked');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${holdMs});
    });
    if (!result.acquired) process.exit(1);
  `], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = new Promise<void>((resolve) => holder.once('exit', () => resolve()));
  const locked = new Promise<void>((resolve, reject) => {
    holder.stdout.setEncoding('utf8');
    holder.stdout.on('data', (chunk: string) => {
      if (chunk.includes('locked')) resolve();
    });
    holder.once('error', reject);
    holder.once('exit', (code) => reject(new Error(`lock holder exited early with ${code}`)));
  });
  return { exit, locked };
}

function workspaceStateRoot(stateDir: string, workspace: string): string {
  const name = basename(workspace).replace(/[^a-zA-Z0-9_-]/g, '_') || 'workspace';
  return join(stateDir, `${name}-${createHash('sha256').update(workspace).digest('hex').slice(0, 16)}`);
}

describe.skipIf(process.platform === 'win32')('repo-health collect-metrics.mjs', () => {
  let root: string;
  let okDir: string;
  let mergedDir: string;
  let oddDir: string;
  let evenDir: string;
  let noLogDir: string;
  let defaultDir: string;
  let githubDir: string;
  let enterpriseDir: string;
  let failDir: string;
  let canonicalDir: string;
  let portDir: string;

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'omc-repo-health-')));
    okDir = join(root, 'gh-open');
    mergedDir = join(root, 'gh-merged');
    oddDir = join(root, 'gh-odd');
    evenDir = join(root, 'gh-even');
    noLogDir = join(root, 'gh-no-log');
    defaultDir = join(root, 'gh-default');
    githubDir = join(root, 'gh-github');
    enterpriseDir = join(root, 'gh-enterprise');
    failDir = join(root, 'gh-fail');
    canonicalDir = join(root, 'gh-canonical');
    portDir = join(root, 'gh-port');
    writeFakeGh(okDir, { open: THREE_OPEN_PRS, merged: [] });
    writeFakeGh(mergedDir, {
      open: MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'OPEN'),
      merged: MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'MERGED'),
    });
    writeFakeGh(oddDir, {
      open: ODD_MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'OPEN'),
      merged: ODD_MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'MERGED'),
    });
    writeFakeGh(evenDir, {
      open: EVEN_MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'OPEN'),
      merged: EVEN_MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'MERGED'),
    });
    writeFakeGh(failDir, null);
    writeFakeGh(noLogDir, { open: THREE_OPEN_PRS, merged: [] }, ISSUES, false);
    writeFakeGh(defaultDir, { open: THREE_OPEN_PRS, merged: [] }, ISSUES, true, { url: 'https://ghe.one/alpha/one' });
    writeFakeGh(githubDir, { open: THREE_OPEN_PRS, merged: [] }, ISSUES, true, { url: 'https://github.com/alpha/one' });
    writeFakeGh(enterpriseDir, { open: THREE_OPEN_PRS, merged: [] }, ISSUES, true, { url: 'https://ghe.corp/alpha/one' });
    writeFakeGh(canonicalDir, { open: THREE_OPEN_PRS, merged: [] }, ISSUES, true, { url: 'https://github.com/Alpha/One' });
    writeFakeGh(portDir, { open: THREE_OPEN_PRS, merged: [] }, ISSUES, true, { url: 'https://ghe.corp:8443/o/r' });
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('writes the header and one row on the first run', () => {
    const out = join(root, 'first.csv');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('writes the header into an existing empty file', () => {
    const out = join(root, 'empty.csv');
    writeFileSync(out, '');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('appends the next day without repeating the header', () => {
    const out = join(root, 'first.csv');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-17']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2', '2026-12-17,4,3,0,,2']);
  });

  it('counts merged pull requests and the median merge time inside the 7-day window', () => {
    const out = join(root, 'merged.csv');
    const result = runCollector(mergedDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,1,3,12,2']);
  });

  it('takes the middle of an odd number of unsorted merge durations', () => {
    const out = join(root, 'odd.csv');
    const result = runCollector(oddDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,1,3,12,2']);
  });

  it('averages the middle pair of an even number of unsorted merge durations', () => {
    const out = join(root, 'even.csv');
    const result = runCollector(evenDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,1,2,19,2']);
  });

  it('bounds the merged search at the requested window end', () => {
    const log = join(mergedDir, 'args.log');
    writeFileSync(log, '');
    const result = runCollector(mergedDir, ['--out', join(root, 'window-search.csv'), '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    const calls = readFileSync(log, 'utf8');
    expect(calls).toContain('merged:2026-12-10..2026-12-16');
    expect(calls).not.toContain('merged:>=2026-12-10');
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

  it('exits 2 and writes nothing when the merged pull request list reaches the 1000-row limit', () => {
    const limitDir = join(root, 'gh-merged-limit');
    writeFakeGh(limitDir, {
      open: THREE_OPEN_PRS,
      merged: rows(1000, (number) => ({ number, state: 'MERGED', createdAt: '2026-12-10T00:00:00Z', mergedAt: '2026-12-10T10:00:00Z' })),
    });
    const out = join(root, 'merged-limit.csv');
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
      env: { ...process.env, GH_HOST: '', GH_REPO: '', OMC_STATE_DIR: '', PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status, result.stderr).toBe(0);
    const series = repositorySeries(join(repo, '.omc'), repo);
    expect(result.stdout.trim()).toBe(series);
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('keys the default output by the working directory outside Git', () => {
    const plain = join(root, 'plain-dir');
    const stateDir = join(root, 'plain-state');
    mkdirSync(plain, { recursive: true });
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: plain,
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: '', OMC_STATE_DIR: stateDir, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status, result.stderr).toBe(0);
    const series = result.stdout.trim();
    expect(series).toContain(stateDir);
    expect(series).toContain(`repo-health/${seriesDirectory(resolve(plain), basename(plain))}/metrics-timeseries.csv`);
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('resolves the host gh uses for an unqualified GH_REPO', () => {
    const stateDir = join(root, 'enterprise-state');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: 'alpha/one', OMC_STATE_DIR: stateDir, PATH: `${enterpriseDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('ghe_corp_alpha_one-');
    expect(readRows(result.stdout.trim())).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('canonicalizes an unqualified GH_REPO to the same host as gh repo view', () => {
    const plain = join(root, 'plain-canonical');
    const stateDir = join(root, 'canonical-state');
    mkdirSync(plain, { recursive: true });
    const run = (ghRepo: string, fake: string) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: plain,
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: ghRepo, OMC_STATE_DIR: stateDir, PATH: `${fake}${delimiter}${process.env.PATH ?? ''}` },
    });
    const inferred = run('', githubDir);
    const explicit = run('alpha/one', okDir);
    expect(inferred.status, inferred.stderr).toBe(0);
    expect(explicit.status, explicit.stderr).toBe(0);
    expect(explicit.stdout.trim()).toBe(inferred.stdout.trim());
    expect(explicit.stdout).toContain('github_com_alpha_one-');
    expect(readRows(explicit.stdout.trim())).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('falls back to the working directory when gh reports no usable repository URL', () => {
    const plain = join(root, 'plain-no-url');
    const stateDir = join(root, 'no-url-state');
    mkdirSync(plain, { recursive: true });
    const cases = [
      { dir: join(root, 'gh-no-url'), payload: {} },
      { dir: join(root, 'gh-bad-url'), payload: { url: 'nonsense' } },
    ];
    for (const { dir, payload } of cases) writeFakeGh(dir, { open: THREE_OPEN_PRS, merged: [] }, ISSUES, true, payload);
    for (const { dir } of cases) {
      const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
        cwd: plain,
        encoding: 'utf8',
        env: { ...process.env, GH_HOST: '', GH_REPO: '', OMC_STATE_DIR: stateDir, PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(`repo-health/${seriesDirectory(resolve(plain), basename(plain))}/metrics-timeseries.csv`);
      expect(readRows(result.stdout.trim())).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    }
  });

  it('falls back to github.com for an unqualified GH_REPO with an unusable URL', () => {
    const badDir = join(root, 'gh-bad-url-repo');
    writeFakeGh(badDir, { open: THREE_OPEN_PRS, merged: [] }, ISSUES, true, { url: 'nonsense' });
    const stateDir = join(root, 'bad-url-repo-state');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: 'alpha/one', OMC_STATE_DIR: stateDir, PATH: `${badDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('github_com_alpha_one-');
    expect(readRows(result.stdout.trim())).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('keys the default output by the repository gh repo view reports', () => {
    const plain = join(root, 'plain-default');
    const stateDir = join(root, 'default-state');
    mkdirSync(plain, { recursive: true });
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: plain,
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: '', OMC_STATE_DIR: stateDir, PATH: `${defaultDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('ghe_one_alpha_one-');
    expect(readRows(result.stdout.trim())).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('keeps one series per repository in a shared workspace state root', () => {
    const workspace = join(root, 'workspace');
    const stateDir = join(root, 'state');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    const repos = [join(workspace, 'alpha'), join(workspace, 'beta')];
    for (const repo of repos) {
      mkdirSync(repo, { recursive: true });
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    }
    const runIn = (repo: string) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: '', OMC_STATE_DIR: stateDir, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    const runs = repos.map(runIn);
    for (const run of runs) expect(run.status, run.stderr).toBe(0);
    const stateRoot = workspaceStateRoot(stateDir, workspace);
    const series = repos.map((repo) => repositorySeries(stateRoot, repo));
    expect(series[0]).not.toBe(series[1]);
    expect(runs[0].stdout.trim()).toBe(series[0]);
    expect(runs[1].stdout.trim()).toBe(series[1]);
    for (const path of series) expect(readRows(path)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('keys the default series by GH_REPO', () => {
    const stateDir = join(root, 'gh-repo-state');
    const run = (repo: string) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: repo, OMC_STATE_DIR: stateDir, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    const one = run('alpha/one');
    const two = run('beta/two');
    expect(one.status, one.stderr).toBe(0);
    expect(two.status, two.stderr).toBe(0);
    expect(one.stdout.trim()).not.toBe(two.stdout.trim());
    expect(one.stdout).toContain('github_com_alpha_one-');
    expect(two.stdout).toContain('github_com_beta_two-');
    for (const runResult of [one, two]) {
      expect(readRows(runResult.stdout.trim())).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    }
  });

  it('keys the default series by GH_HOST for an unqualified GH_REPO', () => {
    const stateDir = join(root, 'gh-host-state');
    const run = (host: string) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      encoding: 'utf8',
      env: { ...process.env, GH_REPO: 'alpha/one', GH_HOST: host, OMC_STATE_DIR: stateDir, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    const one = run('ghe.one');
    const two = run('ghe.two');
    expect(one.status, one.stderr).toBe(0);
    expect(two.status, two.stderr).toBe(0);
    expect(one.stdout.trim()).not.toBe(two.stdout.trim());
    expect(one.stdout).toContain('ghe_one_alpha_one-');
    expect(two.stdout).toContain('ghe_two_alpha_one-');
    for (const runResult of [one, two]) {
      expect(readRows(runResult.stdout.trim())).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    }
  });

  it('ignores GH_HOST for a host-qualified GH_REPO', () => {
    const stateDir = join(root, 'gh-host-qualified-state');
    const run = (host: string) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      encoding: 'utf8',
      env: { ...process.env, GH_REPO: 'ghe.example/owner/repo', GH_HOST: host, OMC_STATE_DIR: stateDir, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    const one = run('one');
    const two = run('two');
    expect(one.status, one.stderr).toBe(0);
    expect(two.status, two.stderr).toBe(0);
    expect(one.stdout.trim()).toBe(two.stdout.trim());
    expect(one.stdout).toContain('ghe_example_owner_repo-');
    expect(readRows(one.stdout.trim())).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('keys every GH_REPO form of one repository by the same series as OWNER/REPO', () => {
    const stateDir = join(root, 'gh-url-state');
    const run = (ghRepo: string, dir = okDir) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: ghRepo, OMC_STATE_DIR: stateDir, PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` },
    });
    const plain = run('alpha/one');
    expect(plain.status, plain.stderr).toBe(0);
    const forms = [
      'https://github.com/alpha/one',
      'https://github.com/alpha/one.git/',
      'github.com/alpha/one',
      'git@github.com:alpha/one.git',
    ];
    // Without a gh answer, every form takes the fallback and must reach the same key as OWNER/REPO.
    for (const form of forms) {
      const result = run(form);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout, form).toBe(plain.stdout);
    }
    // githubDir answers https://github.com/alpha/one for any target, so a renamed name that gh resolves to the same
    // repository must join the same series too.
    for (const form of [...forms, 'github.com/Alpha/One', 'alpha/old']) {
      const result = run(form, githubDir);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout, form).toBe(plain.stdout);
    }
    const other = run('git@ghe.one:alpha/one.git');
    expect(other.status, other.stderr).toBe(0);
    expect(other.stdout).not.toBe(plain.stdout);
    expect(other.stdout).toContain('ghe_one_alpha_one-');
    expect(readRows(plain.stdout.trim())).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('keys a gh answer and a typed GH_REPO in any letter case by the same series', () => {
    const stateDir = join(root, 'gh-canonical-state');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: 'alpha/one', OMC_STATE_DIR: stateDir, PATH: `${canonicalDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status, result.stderr).toBe(0);
    const directory = seriesDirectory('gh:github.com/alpha/one', 'github.com_alpha_one');
    expect(result.stdout).toContain(`${directory}/metrics-timeseries.csv`);
    const typed = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: 'Alpha/One', OMC_STATE_DIR: stateDir, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(typed.status, typed.stderr).toBe(0);
    expect(typed.stdout.trim()).toBe(result.stdout.trim());
    expect(readRows(result.stdout.trim())).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('keeps the port of a HOST:PORT/OWNER/REPO GH_REPO once, with or without GH_HOST and a gh answer', () => {
    const stateDir = join(root, 'gh-hostport-state');
    const run = (ghRepo: string, ghHost: string, dir: string) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: ghHost, GH_REPO: ghRepo, OMC_STATE_DIR: stateDir, PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` },
    });
    const plain = run('ghe.corp:8443/o/r', '', okDir);
    const withHost = run('o/r', 'ghe.corp:8443', okDir);
    const qualifiedWithHost = run('ghe.corp:8443/o/r', 'ghe.corp:8443', okDir);
    const answered = run('ghe.corp:8443/o/r', '', portDir);
    for (const result of [plain, withHost, qualifiedWithHost, answered]) expect(result.status, result.stderr).toBe(0);
    expect(plain.stdout).toContain(`${seriesDirectory('gh:ghe.corp:8443/o/r', 'ghe_corp_8443_o_r')}/metrics-timeseries.csv`);
    for (const result of [withHost, qualifiedWithHost, answered]) expect(result.stdout.trim()).toBe(plain.stdout.trim());
  });

  it('keeps the port of a URL GH_REPO in the series key, with or without a gh answer', () => {
    const stateDir = join(root, 'gh-port-state');
    const run = (dir: string) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: 'https://ghe.corp:8443/o/r', OMC_STATE_DIR: stateDir, PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` },
    });
    const fallback = run(okDir);
    const answered = run(portDir);
    expect(fallback.status, fallback.stderr).toBe(0);
    expect(answered.status, answered.stderr).toBe(0);
    const directory = seriesDirectory('gh:ghe.corp:8443/o/r', 'ghe_corp_8443_o_r');
    expect(fallback.stdout).toContain(`${directory}/metrics-timeseries.csv`);
    expect(answered.stdout.trim()).toBe(fallback.stdout.trim());
    expect(readRows(fallback.stdout.trim())).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('resolves shared helpers from hooks/lib in a standalone install', () => {
    const config = join(root, 'standalone');
    const skillRoot = join(config, 'skills', 'repo-health');
    const hooksLib = join(config, 'hooks', 'lib');
    cpSync(join(SKILLS_DIR, 'repo-health'), skillRoot, { recursive: true });
    mkdirSync(hooksLib, { recursive: true });
    for (const file of ['atomic-write.mjs', 'state-lock.mjs', 'regular-file.mjs', 'state-root.mjs', 'windows-search.mjs']) {
      cpSync(join(REPO_ROOT, 'scripts', 'lib', file), join(hooksLib, file));
    }
    const out = join(root, 'standalone.csv');
    const result = spawnSync(process.execPath, [join(skillRoot, 'scripts', 'collect-metrics.mjs'), '--out', out, '--date', '2026-12-16'], {
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: '', PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('invokes the collector from the plugin root in a compacted install', () => {
    const plugin = join(root, 'plugin');
    cpSync(join(SKILLS_DIR, 'repo-health'), join(plugin, 'skills', 'repo-health'), { recursive: true });
    cpSync(join(REPO_ROOT, 'scripts', 'lib'), join(plugin, 'scripts', 'lib'), { recursive: true });
    const out = join(root, 'compacted.csv');
    const block = readSkill('repo-health').match(/```bash\n([\s\S]*?)```/)?.[1];
    expect(block).toBeDefined();
    const command = `${block!.trimEnd()} --out ${JSON.stringify(out)} --date 2026-12-16`;
    const result = spawnSync('bash', ['-c', command], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CLAUDE_SKILL_DIR: '',
        CLAUDE_PLUGIN_ROOT: plugin,
        OMC_PLUGIN_ROOT: '',
        GH_HOST: '',
        GH_REPO: '',
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('reports a missing shared helper when neither layout exists', () => {
    const config = join(root, 'broken-install');
    const skillRoot = join(config, 'skills', 'repo-health');
    cpSync(join(SKILLS_DIR, 'repo-health'), skillRoot, { recursive: true });
    const out = join(root, 'missing-helper.csv');
    const result = spawnSync(process.execPath, [join(skillRoot, 'scripts', 'collect-metrics.mjs'), '--out', out, '--date', '2026-12-16'], {
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: '', PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('shared helper not found: atomic-write.mjs');
    expect(existsSync(out)).toBe(false);
  });

  it('replaces the row of a date that is already recorded', () => {
    const out = join(root, 'rerun.csv');
    const first = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(first.status, first.stderr).toBe(0);
    const second = runCollector(mergedDir, ['--out', out, '--date', '2026-12-16']);
    expect(second.status, second.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,1,3,12,2']);
  });

  it('defaults to the last completed UTC day, not the local date', () => {
    const out = join(root, 'default-date.csv');
    const before = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const result = spawnSync(process.execPath, [COLLECTOR, '--out', out], {
      encoding: 'utf8',
      env: { ...process.env, GH_HOST: '', GH_REPO: '', TZ: 'Pacific/Kiritimati', PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    const after = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    expect(result.status, result.stderr).toBe(0);
    expect([before, after]).toContain(readRows(out)[1].split(',')[0]);
  });

  it('keeps the previous series when a rewrite cannot be written', () => {
    const out = join(root, 'limited.csv');
    const previous = [
      CSV_HEADER,
      ...Array.from({ length: 30 }, (_, index) => `2026-11-${String(index + 1).padStart(2, '0')},0,0,0,,0`),
    ].join('\n') + '\n';
    writeFileSync(out, previous);
    const result = spawnSync('sh', ['-c', 'ulimit -f 1; exec "$@"', 'sh', process.execPath, COLLECTOR, '--out', out, '--date', '2026-12-16'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${noLogDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain('EFBIG: file too large, write');
    expect(readFileSync(out, 'utf8')).toBe(previous);
  });

  it('waits for the series lock before a concurrent rewrite', async () => {
    const out = join(root, 'locked.csv');
    writeFileSync(out, `${CSV_HEADER}\n2026-12-15,1,1,0,,0\n`);
    const { exit, locked } = holdSeriesLock(out, 1200);
    await locked;
    const started = Date.now();
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    const elapsed = Date.now() - started;
    await exit;
    expect(result.status, result.stderr).toBe(0);
    expect(elapsed).toBeGreaterThan(700);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-15,1,1,0,,0', '2026-12-16,4,3,0,,2']);
  });

  it('exits 2 and leaves the series unchanged when the lock stays held', async () => {
    const out = join(root, 'lock-denied.csv');
    const previous = `${CSV_HEADER}\n2026-12-15,1,1,0,,0\n`;
    writeFileSync(out, previous);
    const { exit, locked } = holdSeriesLock(out, 5000);
    await locked;
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain('could not lock');
    expect(readFileSync(out, 'utf8')).toBe(previous);
    await exit;
  });

  it.each([
    ['--date'],
    ['--out'],
    ['--unknown', 'x'],
  ])('exits 2 and writes nothing for malformed arguments %s', (...args: string[]) => {
    const out = join(root, `malformed-${args[0].replace(/\W/g, '')}.csv`);
    const result = runCollector(okDir, ['--out', out, ...args]);
    expect(result.status).toBe(2);
    expect(existsSync(out)).toBe(false);
  });

  it('exits 2 and writes nothing for an impossible date', () => {
    const out = join(root, 'bad-date.csv');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-02-30']);
    expect(result.status).toBe(2);
    expect(existsSync(out)).toBe(false);
  });

  it('exits 2 and writes nothing for a malformed date', () => {
    const out = join(root, 'bad-format.csv');
    const result = runCollector(okDir, ['--out', out, '--date', '2026/12/16']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('invalid --date: 2026/12/16');
    expect(existsSync(out)).toBe(false);
  });
});
