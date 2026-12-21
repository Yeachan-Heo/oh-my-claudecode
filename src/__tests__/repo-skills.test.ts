import { spawn, spawnSync } from 'child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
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

  it('runs the collector through the host-substituted, quoted skill directory', () => {
    const body = readSkill('repo-health');
    expect(body).toContain('node "${CLAUDE_SKILL_DIR}/scripts/collect-metrics.mjs"');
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
  argsLog?: string,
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
${argsLog ? `echo "$@" >> ${JSON.stringify(argsLog)}\n` : ''}case "$1 $2" in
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

function runCollector(fakeDir: string, args: string[]) {
  return spawnSync(process.execPath, [COLLECTOR, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fakeDir}${delimiter}${process.env.PATH ?? ''}` },
  });
}

function readRows(path: string): string[] {
  return readFileSync(path, 'utf8').trimEnd().split('\n');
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

  it('writes the header and one row on the first run', () => {
    const out = join(root, 'first.csv');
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

  it('replaces the row when the same date is collected again, so one date stays one sample', () => {
    const out = join(root, 'same-day.csv');
    expect(runCollector(okDir, ['--out', out, '--date', '2026-12-16']).status).toBe(0);
    expect(runCollector(okDir, ['--out', out, '--date', '2026-12-17']).status).toBe(0);

    const result = runCollector(mergedDir, ['--out', out, '--date', '2026-12-16']);

    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([
      CSV_HEADER,
      '2026-12-16,4,1,2,17,2',
      '2026-12-17,4,3,0,,2',
    ]);
  });

  it('bounds the merged pull request search by the requested date', () => {
    const argsLog = join(root, 'gh-args.log');
    const argsDir = join(root, 'gh-args');
    writeFakeGh(argsDir, { open: THREE_OPEN_PRS, merged: [] }, ISSUES, argsLog);
    const out = join(root, 'bounded.csv');

    const result = runCollector(argsDir, ['--out', out, '--date', '2026-12-16']);

    expect(result.status, result.stderr).toBe(0);
    const mergedLine = readFileSync(argsLog, 'utf8').split('\n').find((line) => line.includes('--state merged'));
    expect(mergedLine).toContain('--search merged:2026-12-10..2026-12-16');
  });

  it('counts merged pull requests and the median merge time inside the 7-day window', () => {
    const out = join(root, 'merged.csv');
    const result = runCollector(mergedDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,1,2,17,2']);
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
    const seriesRoot = join(repo, '.omc', 'repo-health');
    const [series] = readdirSync(seriesRoot);
    expect(series).toMatch(/^nested-repo-[0-9a-f]{16}$/);
    expect(readRows(join(seriesRoot, series, 'metrics-timeseries.csv'))).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('keeps a separate default series for each repository in a shared workspace', () => {
    const workspace = join(root, 'workspace');
    const stateDir = join(root, 'shared-state');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    for (const name of ['alpha', 'beta']) {
      const repo = join(workspace, name);
      mkdirSync(repo, { recursive: true });
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
      const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, OMC_STATE_DIR: stateDir, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
      });
      expect(result.status, result.stderr).toBe(0);
    }

    const seriesRoot = readdirSync(stateDir)
      .map((name) => join(stateDir, name, 'repo-health'))
      .find((path) => existsSync(path));
    expect(seriesRoot).toBeDefined();
    const series = readdirSync(seriesRoot as string).sort();

    expect(series).toHaveLength(2);
    expect(series.map((dir) => readRows(join(seriesRoot as string, dir, 'metrics-timeseries.csv')))).toEqual([
      [CSV_HEADER, '2026-12-16,4,3,0,,2'],
      [CSV_HEADER, '2026-12-16,4,3,0,,2'],
    ]);
  });

  it('keys the default series by the GH_REPO target', () => {
    const repo = join(root, 'gh-repo-target');
    mkdirSync(repo, { recursive: true });
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);

    for (const target of ['alpha/one', 'beta/two']) {
      const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, OMC_STATE_DIR: '', GH_REPO: target, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
      });
      expect(result.status, result.stderr).toBe(0);
    }

    const series = readdirSync(join(repo, '.omc', 'repo-health')).sort();

    expect(series).toHaveLength(2);
    expect(series.map((name) => name.replace(/-[0-9a-f]{16}$/, ''))).toEqual(['one', 'two']);
  });

  it('collects from a standalone skill layout with helpers under hooks/lib', () => {
    const config = join(root, 'standalone-config');
    const scripts = join(config, 'skills', 'repo-health', 'scripts');
    mkdirSync(scripts, { recursive: true });
    copyFileSync(COLLECTOR, join(scripts, 'collect-metrics.mjs'));
    mkdirSync(join(config, 'hooks', 'lib'), { recursive: true });
    for (const name of ['state-root.mjs', 'windows-search.mjs']) {
      copyFileSync(join(REPO_ROOT, 'scripts', 'lib', name), join(config, 'hooks', 'lib', name));
    }
    const out = join(root, 'standalone.csv');

    const result = spawnSync(process.execPath, [join(scripts, 'collect-metrics.mjs'), '--out', out, '--date', '2026-12-16'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });

    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('exits 2 without writing while another collector holds the series lock', () => {
    const out = join(root, 'locked.csv');
    writeFileSync(`${out}.lock`, String(process.pid));

    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/metrics series is locked/);
    expect(existsSync(out)).toBe(false);
    rmSync(`${out}.lock`);
  });

  it('keeps both rows when two collectors write the same series at once', async () => {
    const repo = join(root, 'concurrent-series');
    mkdirSync(repo, { recursive: true });
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const runOne = (date: string) => new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [COLLECTOR, '--date', date], {
        cwd: repo,
        env: { ...process.env, OMC_STATE_DIR: '', PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
      });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.once('exit', (code) => resolve({ code, stderr }));
    });

    const results = await Promise.all([runOne('2026-12-16'), runOne('2026-12-17')]);

    for (const result of results) expect(result.code, result.stderr).toBe(0);
    const seriesRoot = join(repo, '.omc', 'repo-health');
    const [series] = readdirSync(seriesRoot);
    const rows = readRows(join(seriesRoot, series, 'metrics-timeseries.csv'));
    expect(rows[0]).toBe(CSV_HEADER);
    expect(rows.slice(1).sort()).toEqual(['2026-12-16,4,3,0,,2', '2026-12-17,4,3,0,,2']);
  });

  it.skipIf(process.platform === 'win32')('leaves the existing series intact when the write fails', () => {
    const out = join(root, 'atomic.csv');
    const original = `${CSV_HEADER}\n${'2026-12-15,4,3,0,,2\n'.repeat(200)}`;
    writeFileSync(out, original);

    const result = spawnSync('sh', ['-c', `ulimit -f 1; exec "${process.execPath}" "${COLLECTOR}" --out "${out}" --date 2026-12-16`], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });

    expect(result.status).not.toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(original);
  });

  it('exits 2 and writes nothing for an impossible date', () => {
    const out = join(root, 'bad-date.csv');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-02-30']);
    expect(result.status).toBe(2);
    expect(existsSync(out)).toBe(false);
  });
});
