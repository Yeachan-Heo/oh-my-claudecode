import { spawn, spawnSync } from 'child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, delimiter, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compactPluginSkillPayload } from '../installer/index.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');
const COLLECTOR = join(SKILLS_DIR, 'repo-health', 'scripts', 'collect-metrics.mjs');
const CSV_HEADER = 'date,open_issues,open_prs,prs_merged_7d,median_pr_merge_hours_7d,untriaged_issues';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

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

  it('runs the collector through the skill directory or the compacted plugin-root fallback', () => {
    const body = readSkill('repo-health');
    expect(body).toContain('"${CLAUDE_SKILL_DIR}"');
    expect(body).toContain('"${CLAUDE_PLUGIN_ROOT:-}/skill-bodies/repo-health"');
    expect(body).toContain('"${OMC_PLUGIN_ROOT:-}/skill-bodies/repo-health"');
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

function runCollector(fakeDir: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [COLLECTOR, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fakeDir}${delimiter}${process.env.PATH ?? ''}`, ...env },
  });
}

function readRows(path: string): string[] {
  return readFileSync(path, 'utf8').trimEnd().split('\n');
}

function runCollectorAsync(fakeDir: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return new Promise<{ status: number; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [COLLECTOR, ...args], {
      env: { ...process.env, PATH: `${fakeDir}${delimiter}${process.env.PATH ?? ''}`, ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', (error) => resolve({ status: 1, stderr: String(error) }));
    child.once('close', (code) => resolve({ status: code ?? 1, stderr }));
  });
}

function writeBarrierGh(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const script = `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const issues = ${JSON.stringify(ISSUES)};
const open = ${JSON.stringify(THREE_OPEN_PRS)};
if (args[0] === 'issue' && args[1] === 'list') {
  process.stdout.write(JSON.stringify(issues));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'list') {
  const state = args.includes('--state') ? args[args.indexOf('--state') + 1] : '';
  if (state === 'merged') {
    const barrierDir = process.env.BARRIER_DIR;
    const count = Number(process.env.BARRIER_COUNT);
    fs.writeFileSync(path.join(barrierDir, process.pid + '.ready'), '1');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (fs.readdirSync(barrierDir).filter((name) => name.endsWith('.ready')).length >= count) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    process.stdout.write(JSON.stringify([]));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify(open));
  process.exit(0);
}
process.exit(1);
`;
  const path = join(dir, 'gh');
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

function listFilesNamed(root: string, name: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === name) files.push(full);
    }
  };
  walk(root);
  return files.sort();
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

  it('replaces the row for a date on a repeat run instead of duplicating it', () => {
    const out = join(root, 'repeat.csv');
    expect(runCollector(okDir, ['--out', out, '--date', '2026-12-16']).status).toBe(0);
    const updatedDir = join(root, 'gh-updated');
    writeFakeGh(updatedDir, { open: THREE_OPEN_PRS.slice(0, 1), merged: [] });
    const second = runCollector(updatedDir, ['--out', out, '--date', '2026-12-16']);
    expect(second.status, second.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,1,0,,2']);
  });

  it('defaults --date to the UTC date under a non-UTC timezone', () => {
    const now = new Date();
    const utcDate = now.toISOString().slice(0, 10);
    const localDateIn = (timeZone: string) => {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
      const part = (type: string) => parts.find((item) => item.type === type)?.value;
      return `${part('year')}-${part('month')}-${part('day')}`;
    };
    const zone = ['Pacific/Kiritimati', 'Pacific/Niue'].find((candidate) => localDateIn(candidate) !== utcDate);
    if (!zone) throw new Error('expected a timezone whose local date differs from the UTC date');
    const out = join(root, 'utc-default.csv');
    const result = runCollector(okDir, ['--out', out], { TZ: zone });
    expect(result.status, result.stderr).toBe(0);
    expect(localDateIn(zone)).not.toBe(utcDate);
    const afterUtcDate = new Date().toISOString().slice(0, 10);
    expect([utcDate, afterUtcDate]).toContain(readRows(out)[1]?.split(',')[0]);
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

  it('writes the default output under the repo OMC state root, namespaced by repository, when run from a subdirectory', () => {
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
    const seriesDirs = readdirSync(join(repo, '.omc', 'repo-health'));
    expect(seriesDirs).toHaveLength(1);
    expect(seriesDirs[0]).toMatch(/^nested-repo-[0-9a-f]{16}$/);
    expect(readRows(join(repo, '.omc', 'repo-health', seriesDirs[0], 'metrics-timeseries.csv'))).toEqual([
      CSV_HEADER,
      '2026-12-16,4,3,0,,2',
    ]);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('keeps separate series for each repository in a shared multi-repo workspace', () => {
    const workspace = join(root, 'shared-workspace');
    const repoA = join(workspace, 'repo-a');
    const repoB = join(workspace, 'repo-b');
    const sharedState = join(root, 'shared-state');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    expect(spawnSync('git', ['init', '-q', repoA]).status).toBe(0);
    expect(spawnSync('git', ['init', '-q', repoB]).status).toBe(0);
    const ghA = join(root, 'gh-workspace-a');
    const ghB = join(root, 'gh-workspace-b');
    writeFakeGh(ghA, { open: THREE_OPEN_PRS, merged: [] }, ISSUES);
    writeFakeGh(ghB, { open: THREE_OPEN_PRS, merged: [] }, [ISSUES[0]]);
    for (const [repo, ghDir] of [[repoA, ghA], [repoB, ghB]] as const) {
      const result = spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, OMC_STATE_DIR: sharedState, PATH: `${ghDir}${delimiter}${process.env.PATH ?? ''}` },
      });
      expect(result.status, result.stderr).toBe(0);
    }
    const files = listFilesNamed(sharedState, 'metrics-timeseries.csv');
    expect(files).toHaveLength(2);
    const aFile = files.find((file) => basename(dirname(file)).startsWith('repo-a-'));
    const bFile = files.find((file) => basename(dirname(file)).startsWith('repo-b-'));
    expect(basename(dirname(aFile!))).toMatch(/^repo-a-[0-9a-f]{16}$/);
    expect(basename(dirname(bFile!))).toMatch(/^repo-b-[0-9a-f]{16}$/);
    expect(readRows(aFile!)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(readRows(bFile!)).toEqual([CSV_HEADER, '2026-12-16,1,3,0,,1']);
  });

  it('bounds the remote merged search to the requested window', () => {
    const windowDir = join(root, 'gh-window');
    mkdirSync(windowDir, { recursive: true });
    const mergedInside = MERGED_AND_OPEN_PRS.filter((pull) => pull.state === 'MERGED');
    const mergedOutsideLater = rows(1000, (number) => ({
      number: 1000 + number,
      state: 'MERGED',
      createdAt: '2026-12-01T00:00:00Z',
      mergedAt: '2026-12-20T00:00:00Z',
    }));
    const script = `#!/bin/sh
case "$1 $2" in
  "issue list")
    cat <<'EOF'
${JSON.stringify(ISSUES)}
EOF
    ;;
  "pr list")
    case "$*" in
      *"--state merged"*)
        case "$*" in
          *"merged:2026-12-10..2026-12-16"*)
            cat <<'EOF'
${JSON.stringify(mergedInside)}
EOF
            ;;
          *)
            cat <<'EOF'
${JSON.stringify(mergedOutsideLater)}
EOF
            ;;
        esac
        ;;
      *)
        cat <<'EOF'
${JSON.stringify(THREE_OPEN_PRS)}
EOF
        ;;
    esac
    ;;
  *) exit 1 ;;
esac
`;
    const fakeGh = join(windowDir, 'gh');
    writeFileSync(fakeGh, script);
    chmodSync(fakeGh, 0o755);
    const out = join(root, 'window.csv');
    const result = runCollector(windowDir, ['--out', out, '--date', '2026-12-16']);
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,2,17,2']);
  });

  it('recovers a stale series lock concurrently without losing snapshots', async () => {
    const seriesDir = join(root, 'stale-recovery');
    mkdirSync(seriesDir, { recursive: true });
    const out = join(seriesDir, 'metrics-timeseries.csv');
    const lockPath = `${out}.lock`;
    writeFileSync(lockPath, JSON.stringify({ pid: -1, timestamp: 0 }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    const ghDir = join(root, 'gh-stale-recovery');
    writeBarrierGh(ghDir);
    const barrierDir = join(root, 'stale-barrier');
    mkdirSync(barrierDir, { recursive: true });
    const dates = ['2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21'];
    const results = await Promise.all(dates.map((date) => runCollectorAsync(
      ghDir,
      ['--out', out, '--date', date],
      { BARRIER_DIR: barrierDir, BARRIER_COUNT: String(dates.length) },
    )));
    for (const result of results) expect(result.status, result.stderr).toBe(0);
    const rows = readRows(out);
    expect(rows[0]).toBe(CSV_HEADER);
    expect(rows.slice(1).sort()).toEqual(dates.map((date) => `${date},4,3,0,,2`).sort());
    expect(existsSync(lockPath)).toBe(false);
  });

  it('resolves the collector through the compacted plugin body when CLAUDE_SKILL_DIR is unset', () => {
    const pluginRoot = mkdtempSync(join(tmpdir(), 'omc-repo-health-plugin-'));
    try {
      mkdirSync(join(pluginRoot, 'skills'), { recursive: true });
      cpSync(join(SKILLS_DIR, 'repo-health'), join(pluginRoot, 'skills', 'repo-health'), { recursive: true });
      expect(compactPluginSkillPayload(pluginRoot).errors).toEqual([]);
      const skill = readFileSync(join(SKILLS_DIR, 'repo-health', 'SKILL.md'), 'utf8');
      const lookup = skill.match(/for H in .*?; done; \[ -n "\$H" \] \|\| exit 1/)?.[0];
      expect(lookup).toBeDefined();
      const out = join(root, 'plugin-route.csv');
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CLAUDE_PLUGIN_ROOT: pluginRoot,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      };
      delete env.CLAUDE_SKILL_DIR;
      delete env.OMC_PLUGIN_ROOT;
      const result = spawnSync('bash', ['-c', `${lookup}\nnode "$H/scripts/collect-metrics.mjs" --out "${out}" --date 2026-12-16`], {
        encoding: 'utf8',
        env,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    } finally {
      rmSync(pluginRoot, { recursive: true, force: true });
    }
  });

  it('runs from the standalone installed skill layout', () => {
    const installRoot = join(root, 'standalone-install');
    const skillTarget = join(installRoot, 'skills', 'repo-health');
    cpSync(join(SKILLS_DIR, 'repo-health'), skillTarget, { recursive: true });
    const out = join(root, 'standalone.csv');
    const result = spawnSync(
      process.execPath,
      [join(skillTarget, 'scripts', 'collect-metrics.mjs'), '--out', out, '--date', '2026-12-16'],
      { encoding: 'utf8', env: { ...process.env, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` } },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('bundles its helper copies in sync with scripts/lib', () => {
    for (const file of ['state-root.mjs', 'windows-search.mjs']) {
      expect(readFileSync(join(SKILLS_DIR, 'repo-health', 'scripts', 'lib', file), 'utf8')).toBe(
        readFileSync(join(REPO_ROOT, 'scripts', 'lib', file), 'utf8'),
      );
    }
  });

  it('waits for the per-series lock and preserves the CSV when the lock is held', () => {
    const seriesDir = join(root, 'locked-series');
    mkdirSync(seriesDir, { recursive: true });
    const out = join(seriesDir, 'metrics-timeseries.csv');
    writeFileSync(out, `${CSV_HEADER}\n2026-12-15,1,1,0,,0\n`);
    const before = readFileSync(out, 'utf8');
    const lockPath = `${out}.lock`;
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
    try {
      const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
      expect(result.status).toBe(2);
      expect(result.stderr).toMatch(/timed out waiting for series lock/);
      expect(readFileSync(out, 'utf8')).toBe(before);
    } finally {
      rmSync(lockPath, { force: true });
    }
  });

  it('exits 2 and preserves the existing CSV when the replacement cannot be written', () => {
    if (IS_ROOT) return;
    const lockedDir = join(root, 'read-only-series');
    mkdirSync(lockedDir, { recursive: true });
    const out = join(lockedDir, 'metrics-timeseries.csv');
    writeFileSync(out, `${CSV_HEADER}\n2026-12-15,1,1,0,,0\n`);
    const before = readFileSync(out, 'utf8');
    chmodSync(lockedDir, 0o555);
    try {
      const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);
      expect(result.status).toBe(2);
      expect(readFileSync(out, 'utf8')).toBe(before);
      expect(readdirSync(lockedDir)).toEqual(['metrics-timeseries.csv']);
    } finally {
      chmodSync(lockedDir, 0o755);
    }
  });

  it('namespaces snapshots by GH_REPO when it overrides the local repository', () => {
    const repo = join(root, 'gh-repo-override');
    mkdirSync(repo, { recursive: true });
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const sharedState = join(root, 'gh-repo-state');
    const ghLocal = join(root, 'gh-repo-local');
    const ghOther = join(root, 'gh-repo-other');
    writeFakeGh(ghLocal, { open: THREE_OPEN_PRS, merged: [] }, ISSUES);
    writeFakeGh(ghOther, { open: THREE_OPEN_PRS, merged: [] }, [ISSUES[0]]);
    const run = (ghDir: string, ghRepo: string) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, OMC_STATE_DIR: sharedState, GH_REPO: ghRepo, PATH: `${ghDir}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(run(ghLocal, '').status).toBe(0);
    expect(run(ghOther, 'owner/other').status).toBe(0);
    const files = listFilesNamed(sharedState, 'metrics-timeseries.csv');
    expect(files).toHaveLength(2);
    const localFile = files.find((file) => basename(dirname(file)).startsWith('gh-repo-override-'));
    const otherFile = files.find((file) => basename(dirname(file)).startsWith('other-'));
    expect(localFile).toBeDefined();
    expect(otherFile).toBeDefined();
    expect(readRows(localFile!)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(readRows(otherFile!)).toEqual([CSV_HEADER, '2026-12-16,1,3,0,,1']);
  });

  it('exits 2 and writes nothing for an impossible date', () => {
    const out = join(root, 'bad-date.csv');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-02-30']);
    expect(result.status).toBe(2);
    expect(existsSync(out)).toBe(false);
  });
});
