import { spawn, spawnSync } from 'child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');
const COLLECTOR = join(SKILLS_DIR, 'repo-health', 'scripts', 'collect-metrics.mjs');
const SHARED_STATE_ROOT = join(REPO_ROOT, 'scripts', 'lib', 'state-root.mjs');
const BUNDLED_STATE_ROOT = join(SKILLS_DIR, 'repo-health', 'scripts', 'lib', 'state-root.mjs');
const CSV_HEADER = 'date,open_issues,open_prs,prs_merged_7d,median_pr_merge_hours_7d,untriaged_issues';

function readSkill(name: string): string {
  return readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8');
}

function resolveStandaloneStateRoot(modulePath: string, cwd: string): string {
  const code = `import { resolveOmcStateRoot } from ${JSON.stringify(pathToFileURL(modulePath).href)}; process.stdout.write(await resolveOmcStateRoot(process.cwd()));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: '', OMC_STATE_DIR: '' },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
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

  it('runs the collector through the skill-directory lookup with plugin-root fallbacks', () => {
    const body = readSkill('repo-health');
    expect(body).toContain('"${CLAUDE_PLUGIN_ROOT:-}/skills/repo-health"');
    expect(body).toContain('"${OMC_PLUGIN_ROOT:-}/skills/repo-health"');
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
  const argsLog = join(dir, 'args.log');
  const repoViewFile = join(dir, 'repo-view.json');
  const repoViewFailFile = join(dir, 'repo-view-fail');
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
printf '%s\\n' "$*" >> '${argsLog}'
case "$1 $2" in
  "repo view")
    if [ -f '${repoViewFailFile}' ]; then
      echo 'repo view failed' >&2
      exit 1
    elif [ -n "$GH_REPO" ]; then
      printf '{"nameWithOwner":"%s","url":"https://github.com/%s"}\\n' "$GH_REPO" "$GH_REPO"
    elif [ -f '${repoViewFile}' ]; then
      cat '${repoViewFile}'
    else
      printf '{"nameWithOwner":"acme/default","url":"https://github.com/acme/default"}\\n'
    fi
    ;;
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

function setFakeGhRepo(dir: string, host: string, nameWithOwner: string): void {
  writeFileSync(join(dir, 'repo-view.json'), JSON.stringify({ nameWithOwner, url: `https://${host}/${nameWithOwner}` }));
}

function setFakeGhIncompleteRepo(dir: string): void {
  writeFileSync(join(dir, 'repo-view.json'), JSON.stringify({ nameWithOwner: 'acme/incomplete' }));
}

function runCollector(fakeDir: string, args: string[], cwd?: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [COLLECTOR, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, OMC_STATE_DIR: '', GH_REPO: '', PATH: `${fakeDir}${delimiter}${process.env.PATH ?? ''}`, ...env },
  });
}

function runCollectorAsync(fakeDir: string, args: string[]) {
  return new Promise<{ status: number | null; stderr: string }>((resolvePromise, reject) => {
    const child = spawn(process.execPath, [COLLECTOR, ...args], {
      env: { ...process.env, OMC_STATE_DIR: '', GH_REPO: '', PATH: `${fakeDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.stdout.resume();
    child.once('error', reject);
    child.once('close', (status) => resolvePromise({ status, stderr }));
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

  it('counts merged pull requests and the median merge time inside the 7-day window', () => {
    const out = join(root, 'merged.csv');
    const result = runCollector(mergedDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,1,2,17,2']);
  });

  it('takes the middle element and rounds an odd-count unsorted median', () => {
    const oddDir = join(root, 'gh-odd-median');
    writeFakeGh(oddDir, {
      open: MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'OPEN'),
      merged: [
        { number: 30, state: 'MERGED', createdAt: '2026-12-11T00:00:00Z', mergedAt: '2026-12-11T20:00:00Z' },
        { number: 31, state: 'MERGED', createdAt: '2026-12-12T00:00:00Z', mergedAt: '2026-12-12T00:55:00Z' },
        { number: 32, state: 'MERGED', createdAt: '2026-12-13T00:00:00Z', mergedAt: '2026-12-13T00:24:00Z' },
      ],
    });
    const out = join(root, 'odd-median.csv');
    const result = runCollector(oddDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,1,3,0.9,2']);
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
      env: { ...process.env, OMC_STATE_DIR: '', GH_REPO: '', PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status, result.stderr).toBe(0);
    const seriesRoot = join(repo, '.omc', 'repo-health');
    const repoDirs = readdirSync(seriesRoot);
    expect(repoDirs).toHaveLength(1);
    expect(readRows(join(seriesRoot, repoDirs[0], 'metrics-timeseries.csv'))).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('rejects sensitive workspace markers and symlinks to them in both state-root copies', () => {
    const base = mkdtempSync(join(homedir(), 'omc-repo-health-reject-'));
    try {
      const sensitiveWorkspace = join(base, '.ssh', 'workspace');
      const repo = join(sensitiveWorkspace, 'repo');
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(sensitiveWorkspace, '.omc-workspace'), '{}');
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
      const link = join(base, 'linked-workspace');
      symlinkSync(sensitiveWorkspace, link, 'dir');
      for (const modulePath of [SHARED_STATE_ROOT, BUNDLED_STATE_ROOT]) {
        for (const cwd of [repo, join(link, 'repo')]) {
          const resolved = resolveStandaloneStateRoot(modulePath, cwd);
          expect(resolved).not.toBe(join(sensitiveWorkspace, '.omc'));
          expect(resolved).not.toBe(join(link, '.omc'));
          expect(resolved.endsWith(join('repo', '.omc'))).toBe(true);
        }
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('honors a .omc-workspace marker in standalone resolution', () => {
    const workspace = mkdtempSync(join(homedir(), 'omc-repo-health-ws-'));
    try {
      const repo = join(workspace, 'repo');
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(workspace, '.omc-workspace'), '{}');
      expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
      const result = runCollector(okDir, ['--date', '2026-12-16'], repo);
      expect(result.status, result.stderr).toBe(0);
      const seriesRoot = join(workspace, '.omc', 'repo-health');
      const repoDirs = readdirSync(seriesRoot);
      expect(repoDirs).toHaveLength(1);
      expect(readRows(join(seriesRoot, repoDirs[0], 'metrics-timeseries.csv'))).toEqual([
        CSV_HEADER,
        '2026-12-16,4,3,0,,2',
      ]);
      expect(existsSync(join(repo, '.omc'))).toBe(false);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('keeps separate default series for sibling repositories sharing a workspace state root', () => {
    const workspace = join(root, 'shared-workspace');
    const repoA = join(workspace, 'repo-a');
    const repoB = join(workspace, 'repo-b');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    expect(spawnSync('git', ['init', '-q', repoA]).status).toBe(0);
    expect(spawnSync('git', ['init', '-q', repoB]).status).toBe(0);
    const ghA = join(root, 'gh-ws-a');
    const ghB = join(root, 'gh-ws-b');
    writeFakeGh(ghA, { open: THREE_OPEN_PRS, merged: [] });
    setFakeGhRepo(ghA, 'github.com', 'acme/repo-a');
    writeFakeGh(
      ghB,
      { open: [{ number: 99, state: 'OPEN', createdAt: '2026-12-15T00:00:00Z', mergedAt: null }], merged: [] },
      [{ number: 1, labels: [] }],
    );
    setFakeGhRepo(ghB, 'github.com', 'acme/repo-b');

    const sharedState = join(root, 'shared-state');
    const env = { OMC_STATE_DIR: sharedState };
    const resultA = runCollector(ghA, ['--date', '2026-12-16'], repoA, env);
    const resultB = runCollector(ghB, ['--date', '2026-12-16'], repoB, env);
    expect(resultA.status, resultA.stderr).toBe(0);
    expect(resultB.status, resultB.stderr).toBe(0);

    const stateDirs = readdirSync(sharedState);
    expect(stateDirs).toHaveLength(1);
    const seriesRoot = join(sharedState, stateDirs[0], 'repo-health');
    const repoDirs = readdirSync(seriesRoot);
    expect(repoDirs).toHaveLength(2);
    const files = repoDirs.map((dir) => readRows(join(seriesRoot, dir, 'metrics-timeseries.csv')));
    expect(files).toContainEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(files).toContainEqual([CSV_HEADER, '2026-12-16,1,1,0,,1']);
  });

  it('initializes the header when --out exists as an empty file', () => {
    const out = join(root, 'empty-existing.csv');
    writeFileSync(out, '');
    const first = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(first.status, first.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(existsSync(`${out}.lock`)).toBe(false);
    const second = runCollector(okDir, ['--out', out, '--date', '2026-12-17']);
    expect(second.status, second.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2', '2026-12-17,4,3,0,,2']);
  });

  it('inserts a record separator when an existing CSV lacks a trailing newline', () => {
    const out = join(root, 'no-newline.csv');
    const initial = `${CSV_HEADER}\n2026-12-15,4,3,0,,2`;
    writeFileSync(out, initial);
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(`${initial}\n2026-12-16,4,3,0,,2\n`);
  });

  it('rejects missing option values and unknown arguments without running gh or touching output', () => {
    const argDir = join(root, 'gh-args');
    writeFakeGh(argDir, { open: THREE_OPEN_PRS, merged: [] });
    const out = join(root, 'args.csv');
    writeFileSync(out, 'OLD\n');
    const missing = runCollector(argDir, ['--out', out, '--date']);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('missing value for --date');
    const unknown = runCollector(argDir, ['--out', out, '--unknown', 'value']);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('unknown argument: --unknown');
    expect(readFileSync(out, 'utf8')).toBe('OLD\n');
    expect(existsSync(join(argDir, 'args.log'))).toBe(false);
  });

  it('serializes concurrent first runs so the CSV gets one header', async () => {
    const out = join(root, 'concurrent.csv');
    const results = await Promise.all(
      Array.from({ length: 8 }, () => runCollectorAsync(okDir, ['--out', out, '--date', '2026-12-16'])),
    );
    for (const result of results) expect(result.status, result.stderr).toBe(0);
    const rows = readRows(out);
    expect(rows.filter((row) => row === CSV_HEADER)).toHaveLength(1);
    expect(rows).toHaveLength(9);
  });

  it('times out on a fresh lock without changing output and preserves the foreign lock', () => {
    const out = join(root, 'locked.csv');
    writeFileSync(out, 'OLD\n');
    const lock = `${out}.lock`;
    writeFileSync(lock, '');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('timed out waiting for lock');
    expect(readFileSync(out, 'utf8')).toBe('OLD\n');
    expect(existsSync(lock)).toBe(true);
    rmSync(lock, { force: true });
  });

  it('reclaims an abandoned reaper lock with a stale main lock', () => {
    const out = join(root, 'stale-reaper.csv');
    const lock = `${out}.lock`;
    const reap = `${lock}.reap`;
    writeFileSync(lock, '');
    writeFileSync(reap, '');
    const past = new Date(Date.now() - 31000);
    utimesSync(lock, past, past);
    utimesSync(reap, past, past);
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(reap)).toBe(false);
  });

  it('reclaims a stale lock and cleans up both lock files', () => {
    const out = join(root, 'stale.csv');
    const lock = `${out}.lock`;
    writeFileSync(lock, '');
    const past = new Date(Date.now() - 31000);
    utimesSync(lock, past, past);
    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(`${lock}.reap`)).toBe(false);
  });

  it('recovers stale main and reaper locks across concurrent runs without losing rows', async () => {
    const out = join(root, 'stale-concurrent.csv');
    const lock = `${out}.lock`;
    const reap = `${lock}.reap`;
    writeFileSync(lock, '');
    writeFileSync(reap, '');
    const past = new Date(Date.now() - 31000);
    utimesSync(lock, past, past);
    utimesSync(reap, past, past);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => runCollectorAsync(okDir, ['--out', out, '--date', '2026-12-16'])),
    );
    for (const result of results) expect(result.status, result.stderr).toBe(0);
    const rows = readRows(out);
    expect(rows.filter((row) => row === CSV_HEADER)).toHaveLength(1);
    expect(rows).toHaveLength(5);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(reap)).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || spawnSync('python3', ['--version']).status !== 0)(
    'rolls back a partial append before releasing the lock',
    () => {
      const out = join(root, 'partial.csv');
      const initial = `${CSV_HEADER}\n${'2026-12-15,4,3,0,,2\n'.repeat(30)}`;
      writeFileSync(out, initial);
      const partialGh = join(root, 'gh-partial');
      writeFakeGh(partialGh, { open: THREE_OPEN_PRS, merged: [] });
      const limit = statSync(out).size + 5;
      const code = [
        'import os, resource',
        `resource.setrlimit(resource.RLIMIT_FSIZE, (${limit}, ${limit}))`,
        `os.execvp('node', ['node', ${JSON.stringify(COLLECTOR)}, '--out', ${JSON.stringify(out)}, '--date', '2026-12-16'])`,
      ].join('\n');
      const result = spawnSync('python3', ['-c', code], {
        encoding: 'utf8',
        env: { ...process.env, OMC_STATE_DIR: '', GH_REPO: '', PATH: `${partialGh}${delimiter}${process.env.PATH ?? ''}` },
      });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain('EFBIG');
      expect(readFileSync(out, 'utf8')).toBe(initial);
      expect(existsSync(`${out}.lock`)).toBe(false);
      expect(existsSync(`${out}.lock.reap`)).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32' || spawnSync('python3', ['--version']).status !== 0)(
    'removes a newly created CSV after a partial first append and allows retry',
    () => {
      const ghDir = join(root, 'gh-no-log');
      mkdirSync(ghDir, { recursive: true });
      const ghScript = `#!/bin/sh
case "$1 $2" in
  "repo view") printf '{"nameWithOwner":"acme/default","url":"https://github.com/acme/default"}\n';;
  "issue list") printf '${JSON.stringify(ISSUES)}\\n';;
  "pr list") case "$*" in *"--state merged"*) printf '[]\\n';; *) printf '${JSON.stringify(THREE_OPEN_PRS)}\\n';; esac;;
  *) exit 1;;
esac
`;
      writeFileSync(join(ghDir, 'gh'), ghScript);
      chmodSync(join(ghDir, 'gh'), 0o755);
      const out = join(root, 'absent-partial.csv');
      const limit = 70;
      const code = [
        'import os, resource',
        `resource.setrlimit(resource.RLIMIT_FSIZE, (${limit}, ${limit}))`,
        `os.execvp('node', ['node', ${JSON.stringify(COLLECTOR)}, '--out', ${JSON.stringify(out)}, '--date', '2026-12-16'])`,
      ].join('\n');
      const failed = spawnSync('python3', ['-c', code], {
        encoding: 'utf8',
        env: { ...process.env, OMC_STATE_DIR: '', GH_REPO: '', PATH: `${ghDir}${delimiter}${process.env.PATH ?? ''}` },
      });
      expect(failed.status).toBe(2);
      expect(failed.stderr).toContain('EFBIG');
      expect(existsSync(out)).toBe(false);
      expect(existsSync(`${out}.lock`)).toBe(false);
      expect(existsSync(`${out}.lock.reap`)).toBe(false);
      const retry = runCollector(ghDir, ['--out', out, '--date', '2026-12-16']);
      expect(retry.status, retry.stderr).toBe(0);
      expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    },
  );

  it('exits 2 without querying lists or touching output when repo resolution fails or is incomplete', () => {
    const out = join(root, 'repo-view-failure.csv');
    writeFileSync(out, 'OLD\n');
    const failDir = join(root, 'gh-repo-view-fail');
    writeFakeGh(failDir, { open: THREE_OPEN_PRS, merged: [] });
    writeFileSync(join(failDir, 'repo-view-fail'), '1');
    const failed = runCollector(failDir, ['--out', out, '--date', '2026-12-16']);
    expect(failed.status).toBe(2);
    expect(failed.stderr).toContain('repo view failed');
    const failArgs = readFileSync(join(failDir, 'args.log'), 'utf8').trim().split('\n');
    expect(failArgs).toHaveLength(1);
    expect(failArgs[0]).toMatch(/^repo view /);

    const incompleteDir = join(root, 'gh-repo-view-incomplete');
    writeFakeGh(incompleteDir, { open: THREE_OPEN_PRS, merged: [] });
    setFakeGhIncompleteRepo(incompleteDir);
    const incomplete = runCollector(incompleteDir, ['--out', out, '--date', '2026-12-16']);
    expect(incomplete.status).toBe(2);
    expect(incomplete.stderr).toContain('gh repo view returned an incomplete repository');
    const incompleteArgs = readFileSync(join(incompleteDir, 'args.log'), 'utf8').trim().split('\n');
    expect(incompleteArgs).toHaveLength(1);
    expect(incompleteArgs[0]).toMatch(/^repo view /);
    expect(readFileSync(out, 'utf8')).toBe('OLD\n');
  });

  it('namespaces the default series by GH_REPO and passes it to every query', () => {
    const repo = join(root, 'gh-repo-override');
    mkdirSync(repo, { recursive: true });
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const ghDir = join(root, 'gh-repo-override-gh');
    writeFakeGh(ghDir, { open: THREE_OPEN_PRS, merged: [] });
    const resultA = runCollector(ghDir, ['--date', '2026-12-16'], repo, { GH_REPO: 'acme/alpha' });
    const resultB = runCollector(ghDir, ['--date', '2026-12-16'], repo, { GH_REPO: 'acme/beta' });
    expect(resultA.status, resultA.stderr).toBe(0);
    expect(resultB.status, resultB.stderr).toBe(0);
    const seriesRoot = join(repo, '.omc', 'repo-health');
    const repoDirs = readdirSync(seriesRoot).sort();
    expect(repoDirs).toHaveLength(2);
    expect(repoDirs.some((dir) => dir.startsWith('github_com_acme_alpha-'))).toBe(true);
    expect(repoDirs.some((dir) => dir.startsWith('github_com_acme_beta-'))).toBe(true);
    for (const dir of repoDirs) {
      expect(readRows(join(seriesRoot, dir, 'metrics-timeseries.csv'))).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    }
    const args = readFileSync(join(ghDir, 'args.log'), 'utf8').trim().split('\n');
    for (const line of args.filter((entry) => !entry.startsWith('repo view'))) {
      expect(line).toContain('--repo github.com/acme/');
    }
  });

  it('namespaces by the gh-selected repository including host when GH_REPO is unset', () => {
    const repo = join(root, 'gh-selected-repo');
    mkdirSync(repo, { recursive: true });
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const ghDir = join(root, 'gh-selected');
    writeFakeGh(ghDir, { open: THREE_OPEN_PRS, merged: [] });
    setFakeGhRepo(ghDir, 'github.com', 'acme/alpha');
    expect(runCollector(ghDir, ['--date', '2026-12-16'], repo).status).toBe(0);
    setFakeGhRepo(ghDir, 'ghe.example.com', 'acme/alpha');
    expect(runCollector(ghDir, ['--date', '2026-12-16'], repo).status).toBe(0);
    const seriesRoot = join(repo, '.omc', 'repo-health');
    const repoDirs = readdirSync(seriesRoot).sort();
    expect(repoDirs).toHaveLength(2);
    expect(repoDirs.some((dir) => dir.startsWith('github_com_acme_alpha-'))).toBe(true);
    expect(repoDirs.some((dir) => dir.startsWith('ghe_example_com_acme_alpha-'))).toBe(true);
    const args = readFileSync(join(ghDir, 'args.log'), 'utf8').trim().split('\n');
    expect(args.filter((line) => line.includes('--repo github.com/acme/alpha'))).toHaveLength(3);
    expect(args.filter((line) => line.includes('--repo ghe.example.com/acme/alpha'))).toHaveLength(3);
  });

  it('exits 2 and writes nothing for an impossible date', () => {
    const out = join(root, 'bad-date.csv');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-02-30']);
    expect(result.status).toBe(2);
    expect(existsSync(out)).toBe(false);
  });

  it('defaults --date to the UTC day when the host timezone has rolled over', () => {
    const now = new Date();
    const timeZone = now.getUTCHours() < 10 ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati';
    const localDate = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(now);
    const local = ['year', 'month', 'day'].map((type) => localDate.find((part) => part.type === type)?.value).join('-');
    const utcDate = now.toISOString().slice(0, 10);
    expect(local).not.toBe(utcDate);

    const out = join(root, 'utc-default.csv');
    const result = spawnSync(process.execPath, [COLLECTOR, '--out', out], {
      encoding: 'utf8',
      env: { ...process.env, TZ: timeZone, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, `${utcDate},4,3,0,,2`]);
  });

  it('bounds the merged pull request search to the requested UTC window', () => {
    const boundsDir = join(root, 'gh-bounds');
    writeFakeGh(boundsDir, {
      open: MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'OPEN'),
      merged: MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'MERGED'),
    });
    const out = join(root, 'bounds.csv');
    const result = runCollector(boundsDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    const args = readFileSync(join(boundsDir, 'args.log'), 'utf8').trim().split('\n');
    const mergedArgs = args.find((line) => line.includes('--state merged'));
    expect(mergedArgs).toContain('--search merged:2026-12-10..2026-12-16');
  });

  it('resolves and runs the collector from the plugin root when CLAUDE_SKILL_DIR is absent', () => {
    const lookup = readSkill('repo-health').match(/^\s*for H in .*repo-health.*$/m)?.[0]?.trim();
    expect(lookup).toBeDefined();
    const out = join(root, 'compacted.csv');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      CLAUDE_PLUGIN_ROOT: REPO_ROOT,
      OUT: out,
    };
    delete env.CLAUDE_SKILL_DIR;
    delete env.OMC_PLUGIN_ROOT;
    const result = spawnSync('bash', ['-e', '-c', `${lookup}\nnode "$H/scripts/collect-metrics.mjs" --out "$OUT" --date 2026-12-16`], {
      encoding: 'utf8',
      env,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('runs from the standalone installer layout with its bundled helpers', () => {
    const standalone = join(root, 'standalone');
    const skillDir = join(standalone, 'skills', 'repo-health');
    cpSync(join(SKILLS_DIR, 'repo-health'), skillDir, { recursive: true });
    const out = join(root, 'standalone.csv');
    const result = spawnSync(process.execPath, [join(skillDir, 'scripts', 'collect-metrics.mjs'), '--out', out, '--date', '2026-12-16'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });
});
