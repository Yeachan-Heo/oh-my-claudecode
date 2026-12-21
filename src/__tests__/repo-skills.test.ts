import { spawn, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, delimiter, dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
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
  delaySeconds = 0,
): void {
  mkdirSync(dir, { recursive: true });
  const pause = delaySeconds > 0 ? `sleep ${delaySeconds}\n    ` : '';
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
    ${pause}cat <<'EOF'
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

function canonicalRepository(value: string, host = 'github.com'): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  let repoHost = '';
  let repoPath = '';
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(trimmed);
  if (scp) {
    repoHost = scp[1];
    repoPath = scp[2];
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    const url = new URL(trimmed);
    repoHost = url.hostname;
    repoPath = url.pathname;
  } else {
    const parts = trimmed.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length === 2) {
      repoHost = host;
      repoPath = parts.join('/');
    } else if (parts.length === 3) {
      repoHost = parts[0];
      repoPath = parts.slice(1).join('/');
    } else {
      return '';
    }
  }
  const segments = repoPath.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/').filter(Boolean);
  return repoHost && segments.length >= 2 ? `${repoHost.toLowerCase()}/${segments.slice(-2).join('/').toLowerCase()}` : '';
}

function idFromCanonical(canonical: string): string {
  const name = canonical.split('/').pop()!.replace(/[^a-zA-Z0-9_-]/g, '_') || 'repo';
  return `${name}-${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`;
}

function repositoryId(repo: string, ghRepo = '', ghHost = 'github.com'): string {
  const canonicalGh = canonicalRepository(ghRepo, ghHost);
  if (canonicalGh) return idFromCanonical(canonicalGh);
  const git = (args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  const top = git(['rev-parse', '--show-toplevel']).stdout.trim();
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim();
  const primary = basename(common) === '.git' && !common.includes('/.git/modules/') && dirname(common) !== top
    ? dirname(common)
    : top;
  const remote = git(['remote', 'get-url', 'origin']);
  const origin = remote.status === 0 ? remote.stdout.trim() : '';
  const canonicalOrigin = canonicalRepository(origin);
  if (canonicalOrigin) return idFromCanonical(canonicalOrigin);
  const source = origin || primary;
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

  it('exits 2 and leaves the CSV unchanged when the series lock cannot be acquired', async () => {
    const out = join(root, 'locked.csv');
    writeFileSync(out, `${CSV_HEADER}\n2026-12-15,4,3,0,,1\n`);
    const before = readFileSync(out, 'utf8');
    const ready = join(root, 'lock-ready');
    const release = join(root, 'lock-release');
    const helper = pathToFileURL(join(REPO_ROOT, 'scripts', 'lib', 'state-lock.mjs')).href;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
      import { withStateFileLockSync } from ${JSON.stringify(helper)};
      import { existsSync, writeFileSync } from 'node:fs';
      const out = process.env.HOLD_OUT;
      const ready = process.env.HOLD_READY;
      const release = process.env.HOLD_RELEASE;
      withStateFileLockSync(out, () => {
        writeFileSync(ready, 'ready');
        while (!existsSync(release)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      });
    `], {
      env: { ...process.env, HOLD_OUT: out, HOLD_READY: ready, HOLD_RELEASE: release },
      stdio: 'ignore',
    });
    const holderExit = new Promise<void>((resolve) => holder.once('exit', () => resolve()));
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(ready) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(existsSync(ready)).toBe(true);
      const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/could not lock/);
      expect(readFileSync(out, 'utf8')).toBe(before);
    } finally {
      writeFileSync(release, 'release');
      await holderExit;
    }
  });

  it('serializes concurrent runs for the same date and writes one row', async () => {
    const slowDir = join(root, 'gh-slow');
    writeFakeGh(slowDir, { open: THREE_OPEN_PRS, merged: [] }, ISSUES, 1);
    const out = join(root, 'concurrent.csv');
    const run = () => new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [COLLECTOR, '--out', out, '--date', '2026-12-16'], {
        env: { ...process.env, PATH: `${slowDir}${delimiter}${process.env.PATH ?? ''}` },
      });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.once('exit', (status) => resolve({ status, stderr }));
    });
    const results = await Promise.all([run(), run()]);
    expect(results.map((result) => result.status).sort()).toEqual([0, 2]);
    expect(results.find((result) => result.status === 2)?.stderr).toMatch(/date already present/);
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
    const mergedLine = lines.find((line) => line.startsWith('pr list ') && line.includes('--state merged'));
    expect(mergedLine).toContain('--search merged:2026-12-10..2026-12-16');
    expect(mergedLine).toContain('--limit 1000');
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
    for (const helper of ['state-root.mjs', 'state-lock.mjs', 'regular-file.mjs', 'windows-search.mjs']) {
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

  it('treats an append with a lock-release failure as success', () => {
    const standalone = join(root, 'standalone-release-failure');
    cpSync(join(SKILLS_DIR, 'repo-health'), join(standalone, 'skills', 'repo-health'), { recursive: true });
    mkdirSync(join(standalone, 'hooks', 'lib'), { recursive: true });
    for (const helper of ['state-root.mjs', 'windows-search.mjs']) {
      cpSync(join(REPO_ROOT, 'scripts', 'lib', helper), join(standalone, 'hooks', 'lib', helper));
    }
    writeFileSync(
      join(standalone, 'hooks', 'lib', 'state-lock.mjs'),
      `export function withStateFileLockSync(_filePath, callback) {\n  callback();\n  return { acquired: false, value: undefined, callbackRan: true };\n}\n`,
    );
    const out = join(root, 'release-failure.csv');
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

  it('namespaces the default series by the effective GH_REPO repository', () => {
    const workspace = join(root, 'gh-repo-workspace');
    const central = join(root, 'gh-repo-state');
    const repo = join(workspace, 'local-alpha');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-gh' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/alpha.git']).status).toBe(0);
    const run = (ghRepo: string, date: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_REPO: ghRepo,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const alpha = run('example/alpha', '2026-12-16');
    const beta = run('example/beta', '2026-12-17');
    expect(alpha.status, alpha.stderr).toBe(0);
    expect(beta.status, beta.stderr).toBe(0);
    const workspaceId = `ws-gh-${createHash('sha256').update('ws-gh').digest('hex').slice(0, 16)}`;
    const alphaId = repositoryId(repo, 'example/alpha');
    const betaId = repositoryId(repo, 'example/beta');
    expect(betaId).not.toBe(alphaId);
    const alphaSeries = join(central, workspaceId, 'repo-health', alphaId, 'metrics-timeseries.csv');
    const betaSeries = join(central, workspaceId, 'repo-health', betaId, 'metrics-timeseries.csv');
    expect(readRows(alphaSeries)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(readRows(betaSeries)).toEqual([CSV_HEADER, '2026-12-17,4,3,0,,2']);
  });

  it('shares a series across HTTPS, SSH, and host-alias remotes and separates different hosts', () => {
    const workspace = join(root, 'identity-workspace');
    const central = join(root, 'identity-state');
    const configDir = join(root, 'identity-config');
    const httpsRepo = join(workspace, 'https-repo');
    const sshRepo = join(workspace, 'ssh-repo');
    const aliasRepo = join(workspace, 'alias-repo');
    const gheRepo = join(workspace, 'ghe-repo');
    for (const repo of [httpsRepo, sshRepo, aliasRepo, gheRepo]) mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'github.com:\n    user: tester\nghe.example.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-ident' }));
    for (const repo of [httpsRepo, sshRepo, aliasRepo, gheRepo]) {
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    }
    expect(spawnSync('git', ['-C', httpsRepo, 'remote', 'add', 'origin', 'https://github.com/example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', sshRepo, 'remote', 'add', 'origin', 'git@github.com:example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', aliasRepo, 'remote', 'add', 'origin', 'ssh://git@ssh.github.com:443/example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', gheRepo, 'remote', 'add', 'origin', 'git@ghe.example.com:example/alpha.git']).status).toBe(0);
    const run = (repo: string, date: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: '',
        GH_HOST: '',
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const https = run(httpsRepo, '2026-12-16');
    const ssh = run(sshRepo, '2026-12-17');
    const alias = run(aliasRepo, '2026-12-19');
    const ghe = run(gheRepo, '2026-12-18');
    expect(https.status, https.stderr).toBe(0);
    expect(ssh.status, ssh.stderr).toBe(0);
    expect(alias.status, alias.stderr).toBe(0);
    expect(ghe.status, ghe.stderr).toBe(0);
    const workspaceId = `ws-ident-${createHash('sha256').update('ws-ident').digest('hex').slice(0, 16)}`;
    const githubId = idFromCanonical('github.com/example/alpha');
    const gheId = idFromCanonical('ghe.example.com/example/alpha');
    expect(githubId).not.toBe(gheId);
    const githubSeries = join(central, workspaceId, 'repo-health', githubId, 'metrics-timeseries.csv');
    const gheSeries = join(central, workspaceId, 'repo-health', gheId, 'metrics-timeseries.csv');
    expect(readRows(githubSeries)).toEqual([
      CSV_HEADER,
      '2026-12-16,4,3,0,,2',
      '2026-12-17,4,3,0,,2',
      '2026-12-19,4,3,0,,2',
    ]);
    expect(readRows(gheSeries)).toEqual([CSV_HEADER, '2026-12-18,4,3,0,,2']);
  });

  it('separates host-qualified GH_REPO and non-default GH_HOST identities', () => {
    const workspace = join(root, 'gh-host-workspace');
    const central = join(root, 'gh-host-state');
    const repo = join(workspace, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-hosts' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const run = (ghRepo: string, ghHost: string, date: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_REPO: ghRepo,
        GH_HOST: ghHost,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const hostRepo = run('ghe.example.com/example/gamma', '', '2026-12-16');
    const customHost = run('example/delta', 'ghe.example.com', '2026-12-17');
    const githubHost = run('example/delta', 'github.com', '2026-12-18');
    expect(hostRepo.status, hostRepo.stderr).toBe(0);
    expect(customHost.status, customHost.stderr).toBe(0);
    expect(githubHost.status, githubHost.stderr).toBe(0);
    const workspaceId = `ws-hosts-${createHash('sha256').update('ws-hosts').digest('hex').slice(0, 16)}`;
    const ids = [
      repositoryId(repo, 'ghe.example.com/example/gamma'),
      repositoryId(repo, 'example/delta', 'ghe.example.com'),
      repositoryId(repo, 'example/delta', 'github.com'),
    ];
    expect(new Set(ids).size).toBe(3);
    const expectedRows = [
      '2026-12-16,4,3,0,,2',
      '2026-12-17,4,3,0,,2',
      '2026-12-18,4,3,0,,2',
    ];
    ids.forEach((id, index) => {
      const series = join(central, workspaceId, 'repo-health', id, 'metrics-timeseries.csv');
      expect(readRows(series)).toEqual([CSV_HEADER, expectedRows[index]]);
    });
  });

  it('honors gh repo set-default for both the series and all three queries', () => {
    const workspace = join(root, 'gh-selected-workspace');
    const central = join(root, 'gh-selected-state');
    const repo = join(workspace, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-selected' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/origin.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'upstream', 'https://github.com/example/upstream.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'config', 'remote.upstream.gh-resolved', 'base']).status).toBe(0);
    const run = (date: string, argsLog: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_REPO: '',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const upstreamLog = join(root, 'gh-selected-upstream.log');
    const first = run('2026-12-16', upstreamLog);
    expect(first.status, first.stderr).toBe(0);
    const upstreamLines = readFileSync(upstreamLog, 'utf8').trimEnd().split('\n');
    expect(upstreamLines).toHaveLength(3);
    expect(upstreamLines.every((line) => line.includes('--repo github.com/example/upstream'))).toBe(true);
    const workspaceId = `ws-selected-${createHash('sha256').update('ws-selected').digest('hex').slice(0, 16)}`;
    const upstreamSeries = join(
      central, workspaceId, 'repo-health', idFromCanonical('github.com/example/upstream'), 'metrics-timeseries.csv',
    );
    expect(readRows(upstreamSeries)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(spawnSync('git', ['-C', repo, 'config', '--unset', 'remote.upstream.gh-resolved']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'config', 'remote.origin.gh-resolved', 'base']).status).toBe(0);
    const originLog = join(root, 'gh-selected-origin.log');
    const second = run('2026-12-17', originLog);
    expect(second.status, second.stderr).toBe(0);
    const originLines = readFileSync(originLog, 'utf8').trimEnd().split('\n');
    expect(originLines).toHaveLength(3);
    expect(originLines.every((line) => line.includes('--repo github.com/example/origin'))).toBe(true);
    const originSeries = join(
      central, workspaceId, 'repo-health', idFromCanonical('github.com/example/origin'), 'metrics-timeseries.csv',
    );
    expect(readRows(originSeries)).toEqual([CSV_HEADER, '2026-12-17,4,3,0,,2']);
    expect(originSeries).not.toBe(upstreamSeries);
  });

  it('honors non-base gh-resolved selections and falls back for invalid values', () => {
    const workspace = join(root, 'gh-resolved-owner-workspace');
    const central = join(root, 'gh-resolved-owner-state');
    const repo = join(workspace, 'repo');
    const configDir = join(root, 'gh-resolved-owner-config');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'github.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-resolved-owner' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/origin.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'upstream', 'https://github.com/example/upstream.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'config', 'remote.upstream.gh-resolved', 'example/other']).status).toBe(0);
    const run = (date: string, argsLog: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: '',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const otherLog = join(root, 'gh-resolved-other.log');
    const first = run('2026-12-16', otherLog);
    expect(first.status, first.stderr).toBe(0);
    const otherLines = readFileSync(otherLog, 'utf8').trimEnd().split('\n');
    expect(otherLines).toHaveLength(3);
    expect(otherLines.every((line) => line.includes('--repo github.com/example/other'))).toBe(true);
    const workspaceId = `ws-resolved-owner-${createHash('sha256').update('ws-resolved-owner').digest('hex').slice(0, 16)}`;
    const otherSeries = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/other'), 'metrics-timeseries.csv');
    expect(readRows(otherSeries)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(spawnSync('git', ['-C', repo, 'config', 'remote.upstream.gh-resolved', 'invalid']).status).toBe(0);
    const upstreamLog = join(root, 'gh-resolved-invalid.log');
    const second = run('2026-12-17', upstreamLog);
    expect(second.status, second.stderr).toBe(0);
    const upstreamLines = readFileSync(upstreamLog, 'utf8').trimEnd().split('\n');
    expect(upstreamLines).toHaveLength(3);
    expect(upstreamLines.every((line) => line.includes('--repo github.com/example/upstream'))).toBe(true);
    const upstreamSeries = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/upstream'), 'metrics-timeseries.csv');
    expect(readRows(upstreamSeries)).toEqual([CSV_HEADER, '2026-12-17,4,3,0,,2']);
    expect(upstreamSeries).not.toBe(otherSeries);
  });

  it('uses the sole configured gh host for hostless GH_REPO values', () => {
    const workspace = join(root, 'gh-enterprise-host-workspace');
    const central = join(root, 'gh-enterprise-host-state');
    const repo = join(workspace, 'repo');
    const xdgConfig = join(root, 'gh-enterprise-host-xdg');
    const configDir = join(xdgConfig, 'gh');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'ghe.example.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-enterprise-host' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const argsLog = join(root, 'gh-enterprise-host.log');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: '',
        XDG_CONFIG_HOME: xdgConfig,
        GH_REPO: 'example/alpha',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes('--repo ghe.example.com/example/alpha'))).toBe(true);
    const workspaceId = `ws-enterprise-host-${createHash('sha256').update('ws-enterprise-host').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('ghe.example.com/example/alpha'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('filters remotes on unrecognized hosts before ranking', () => {
    const workspace = join(root, 'gh-known-host-workspace');
    const central = join(root, 'gh-known-host-state');
    const repo = join(workspace, 'repo');
    const configDir = join(root, 'gh-known-host-config');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'github.com:\n    user: tester\nghe.example.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-known-host' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/example/origin.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'upstream', 'https://gitlab.com/example/upstream.git']).status).toBe(0);
    const argsLog = join(root, 'gh-known-host.log');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: '',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes('--repo github.com/example/origin'))).toBe(true);
    const workspaceId = `ws-known-host-${createHash('sha256').update('ws-known-host').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/origin'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('filters remotes by explicit GH_HOST when GH_REPO is unset', () => {
    const workspace = join(root, 'gh-explicit-host-workspace');
    const central = join(root, 'gh-explicit-host-state');
    const repo = join(workspace, 'repo');
    const configDir = join(root, 'gh-explicit-host-config');
    mkdirSync(repo, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'github.com:\n    user: tester\nghe.example.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-explicit-host' }));
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://ghe.example.com/example/private.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repo, 'remote', 'add', 'upstream', 'https://github.com/example/public.git']).status).toBe(0);
    const argsLog = join(root, 'gh-explicit-host.log');
    const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: '',
        GH_HOST: 'ghe.example.com',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const lines = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes('--repo ghe.example.com/example/private'))).toBe(true);
    const workspaceId = `ws-explicit-host-${createHash('sha256').update('ws-explicit-host').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('ghe.example.com/example/private'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('prefers a sole configured gh host and falls back when it has no matching remote', () => {
    const workspace = join(root, 'gh-preferred-host-workspace');
    const central = join(root, 'gh-preferred-host-state');
    const preferred = join(workspace, 'preferred');
    const fallback = join(workspace, 'fallback');
    const configDir = join(root, 'gh-preferred-host-config');
    mkdirSync(preferred, { recursive: true });
    mkdirSync(fallback, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'ghe.example.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-preferred-host' }));
    expect(spawnSync('git', ['init', '-q', preferred]).status).toBe(0);
    expect(spawnSync('git', ['init', '-q', fallback]).status).toBe(0);
    expect(spawnSync('git', ['-C', preferred, 'remote', 'add', 'origin', 'https://ghe.example.com/example/private.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', preferred, 'remote', 'add', 'upstream', 'https://github.com/example/public.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', fallback, 'remote', 'add', 'origin', 'https://github.com/example/fallback.git']).status).toBe(0);
    const run = (repo: string, date: string, argsLog: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: '',
        GH_HOST: '',
        GH_ARGS_LOG: argsLog,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const preferredLog = join(root, 'gh-preferred-host.log');
    const first = run(preferred, '2026-12-16', preferredLog);
    expect(first.status, first.stderr).toBe(0);
    const preferredLines = readFileSync(preferredLog, 'utf8').trimEnd().split('\n');
    expect(preferredLines).toHaveLength(3);
    expect(preferredLines.every((line) => line.includes('--repo ghe.example.com/example/private'))).toBe(true);
    const fallbackLog = join(root, 'gh-fallback-host.log');
    const second = run(fallback, '2026-12-17', fallbackLog);
    expect(second.status, second.stderr).toBe(0);
    const fallbackLines = readFileSync(fallbackLog, 'utf8').trimEnd().split('\n');
    expect(fallbackLines).toHaveLength(3);
    expect(fallbackLines.every((line) => line.includes('--repo github.com/example/fallback'))).toBe(true);
    const workspaceId = `ws-preferred-host-${createHash('sha256').update('ws-preferred-host').digest('hex').slice(0, 16)}`;
    const preferredSeries = join(central, workspaceId, 'repo-health', idFromCanonical('ghe.example.com/example/private'), 'metrics-timeseries.csv');
    const fallbackSeries = join(central, workspaceId, 'repo-health', idFromCanonical('github.com/example/fallback'), 'metrics-timeseries.csv');
    expect(readRows(preferredSeries)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(readRows(fallbackSeries)).toEqual([CSV_HEADER, '2026-12-17,4,3,0,,2']);
  });

  it('normalizes GHE tenant hosts and prefixed aliases into one series', () => {
    const workspace = join(root, 'ghe-tenant-workspace');
    const central = join(root, 'ghe-tenant-state');
    const repoBase = join(workspace, 'base');
    const repoAlias = join(workspace, 'alias');
    const repoOther = join(workspace, 'other');
    const configDir = join(root, 'ghe-tenant-config');
    mkdirSync(repoBase, { recursive: true });
    mkdirSync(repoAlias, { recursive: true });
    mkdirSync(repoOther, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'tenant.ghe.com:\n    user: tester\nother.ghe.com:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-ghe-tenant' }));
    for (const repo of [repoBase, repoAlias, repoOther]) {
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    }
    expect(spawnSync('git', ['-C', repoBase, 'remote', 'add', 'origin', 'https://tenant.ghe.com/example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repoAlias, 'remote', 'add', 'origin', 'https://api.tenant.ghe.com/example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repoOther, 'remote', 'add', 'origin', 'https://other.ghe.com/example/alpha.git']).status).toBe(0);
    const run = (repo: string, date: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: '',
        GH_HOST: '',
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const base = run(repoBase, '2026-12-16');
    const alias = run(repoAlias, '2026-12-17');
    const other = run(repoOther, '2026-12-18');
    expect(base.status, base.stderr).toBe(0);
    expect(alias.status, alias.stderr).toBe(0);
    expect(other.status, other.stderr).toBe(0);
    const workspaceId = `ws-ghe-tenant-${createHash('sha256').update('ws-ghe-tenant').digest('hex').slice(0, 16)}`;
    const tenantSeries = join(central, workspaceId, 'repo-health', idFromCanonical('tenant.ghe.com/example/alpha'), 'metrics-timeseries.csv');
    const otherSeries = join(central, workspaceId, 'repo-health', idFromCanonical('other.ghe.com/example/alpha'), 'metrics-timeseries.csv');
    expect(readRows(tenantSeries)).toEqual([
      CSV_HEADER,
      '2026-12-16,4,3,0,,2',
      '2026-12-17,4,3,0,,2',
    ]);
    expect(readRows(otherSeries)).toEqual([CSV_HEADER, '2026-12-18,4,3,0,,2']);
  });

  it('normalizes github.localhost aliases into one series', () => {
    const workspace = join(root, 'gh-localhost-workspace');
    const central = join(root, 'gh-localhost-state');
    const repoBase = join(workspace, 'base');
    const repoAlias = join(workspace, 'alias');
    const configDir = join(root, 'gh-localhost-config');
    mkdirSync(repoBase, { recursive: true });
    mkdirSync(repoAlias, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'hosts.yml'), 'github.localhost:\n    user: tester\n');
    writeFileSync(join(workspace, '.omc-workspace'), JSON.stringify({ id: 'ws-localhost' }));
    expect(spawnSync('git', ['init', '-q', repoBase]).status).toBe(0);
    expect(spawnSync('git', ['init', '-q', repoAlias]).status).toBe(0);
    expect(spawnSync('git', ['-C', repoBase, 'remote', 'add', 'origin', 'https://github.localhost/example/alpha.git']).status).toBe(0);
    expect(spawnSync('git', ['-C', repoAlias, 'remote', 'add', 'origin', 'https://api.github.localhost/example/alpha.git']).status).toBe(0);
    const run = (repo: string, date: string) => spawnSync(process.execPath, [COLLECTOR, '--date', date], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: central,
        OMC_DISABLE_MULTIREPO: '',
        GH_CONFIG_DIR: configDir,
        GH_REPO: '',
        GH_HOST: '',
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });
    const base = run(repoBase, '2026-12-16');
    const alias = run(repoAlias, '2026-12-17');
    expect(base.status, base.stderr).toBe(0);
    expect(alias.status, alias.stderr).toBe(0);
    const workspaceId = `ws-localhost-${createHash('sha256').update('ws-localhost').digest('hex').slice(0, 16)}`;
    const series = join(central, workspaceId, 'repo-health', idFromCanonical('github.localhost/example/alpha'), 'metrics-timeseries.csv');
    expect(readRows(series)).toEqual([
      CSV_HEADER,
      '2026-12-16,4,3,0,,2',
      '2026-12-17,4,3,0,,2',
    ]);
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
