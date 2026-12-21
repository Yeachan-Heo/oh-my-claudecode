import { spawn, spawnSync } from 'child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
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

  it('runs the collector through the config-aware skill directory lookup', () => {
    const body = readSkill('repo-health');
    expect(body).toContain('for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT:-}/skills/repo-health" "${OMC_PLUGIN_ROOT:-}/skills/repo-health"');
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
  "repo view")
    printf 'https://%s/%s\\n' "\${FAKE_GH_HOST:-github.com}" "\${FAKE_GH_REPO:-acme/demo}"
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

function runCollector(fakeDir: string, args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, [COLLECTOR, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv, PATH: `${fakeDir}${delimiter}${process.env.PATH ?? ''}` },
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

  it('runs from a standalone-copied skill directory without the repo scripts tree', () => {
    const copiedSkill = join(root, 'standalone', 'skills', 'repo-health');
    cpSync(join(SKILLS_DIR, 'repo-health'), copiedSkill, { recursive: true });
    const out = join(root, 'standalone.csv');

    const result = spawnSync(process.execPath, [join(copiedSkill, 'scripts', 'collect-metrics.mjs'), '--out', out, '--date', '2026-12-16'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}` },
    });

    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('keeps sibling repositories in a shared OMC_STATE_DIR workspace in separate series files', () => {
    const workspace = join(root, 'shared-workspace');
    const sharedState = join(root, 'shared-state');
    const repoA = join(workspace, 'repo-a');
    const repoB = join(workspace, 'repo-b');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    const runIn = (cwd: string, repo: string) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: sharedState,
        OMC_DISABLE_MULTIREPO: '',
        FAKE_GH_REPO: repo,
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });

    expect(runIn(repoA, 'acme/repo-a').status).toBe(0);
    expect(runIn(repoB, 'acme/repo-b').status).toBe(0);

    const series: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name === 'metrics-timeseries.csv') series.push(full);
      }
    };
    walk(sharedState);
    expect(series).toHaveLength(2);
    for (const file of series) expect(readRows(file)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
  });

  it('keeps identical owner/repo paths on different GitHub hosts in separate series files', () => {
    const workspace = join(root, 'host-workspace');
    const sharedState = join(root, 'host-state');
    const repoA = join(workspace, 'github-repo');
    const repoB = join(workspace, 'ghe-repo');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    const runIn = (cwd: string, host: string) => spawnSync(process.execPath, [COLLECTOR, '--date', '2026-12-16'], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        OMC_STATE_DIR: sharedState,
        OMC_DISABLE_MULTIREPO: '',
        FAKE_GH_HOST: host,
        FAKE_GH_REPO: 'acme/service',
        PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      },
    });

    expect(runIn(repoA, 'github.com').status).toBe(0);
    expect(runIn(repoB, 'ghe.example').status).toBe(0);

    const series: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name === 'metrics-timeseries.csv') series.push(full);
      }
    };
    walk(sharedState);
    const byKey = (key: string) => series.find((file) => file.endsWith(join(key, 'metrics-timeseries.csv')));
    const githubFile = byKey('github.com__acme__service');
    const gheFile = byKey('ghe.example__acme__service');
    expect(githubFile).toBeDefined();
    expect(gheFile).toBeDefined();
    expect(series).toHaveLength(2);
    expect(readRows(githubFile!)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(readRows(gheFile!)).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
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

  it('bounds historical merge queries so later merges cannot trigger truncation', () => {
    const boundedDir = join(root, 'gh-bounded');
    mkdirSync(boundedDir, { recursive: true });
    const futureMerges = JSON.stringify(rows(1000, (number) => ({
      number,
      createdAt: '2026-12-20T00:00:00Z',
      mergedAt: '2026-12-20T00:00:00Z',
    })));
    writeFileSync(join(boundedDir, 'gh'), `#!/bin/sh
case "$1 $2" in
  "repo view")
    printf 'https://github.com/acme/demo\\n'
    ;;
  "issue list")
    printf '[{"number":1,"labels":[]}]\\n'
    ;;
  "pr list")
    case "$*" in
      *"--state open"*)
        printf '[]\\n'
        ;;
      *"merged:2026-12-10..2026-12-16"*)
        printf '[{"number":1,"createdAt":"2026-12-10T00:00:00Z","mergedAt":"2026-12-10T10:00:00Z"}]\\n'
        ;;
      *)
        cat <<'EOF'
${futureMerges}
EOF
        ;;
    esac
    ;;
  *) exit 1 ;;
esac
`);
    chmodSync(join(boundedDir, 'gh'), 0o755);
    const out = join(root, 'bounded.csv');

    const result = runCollector(boundedDir, ['--out', out, '--date', '2026-12-16']);

    expect(result.status, result.stderr).toBe(0);
    expect(readRows(out)).toEqual([CSV_HEADER, '2026-12-16,1,0,1,10,1']);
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
    expect(readRows(join(repo, '.omc', 'repo-health', 'github.com__acme__demo', 'metrics-timeseries.csv'))).toEqual([CSV_HEADER, '2026-12-16,4,3,0,,2']);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('exits 2 and writes nothing for an impossible date', () => {
    const out = join(root, 'bad-date.csv');
    const result = runCollector(okDir, ['--out', out, '--date', '2026-02-30']);
    expect(result.status).toBe(2);
    expect(existsSync(out)).toBe(false);
  });

  it('times out instead of spinning when lock metadata cannot be read', () => {
    const out = join(root, 'dangling-lock.csv');
    symlinkSync(join(root, 'missing-lock-target'), `${out}.lock`);

    const result = runCollector(okDir, ['--out', out, '--date', '2026-12-16']);

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/timed out waiting for .*dangling-lock\.csv\.lock/);
    expect(existsSync(out)).toBe(false);
  }, 12_000);

  it('serializes CSV initialization so concurrent collectors write one header and both rows', async () => {
    const out = join(root, 'concurrent.csv');
    const readyDir = join(root, 'ready');
    mkdirSync(readyDir, { recursive: true });
    const preload = join(root, 'sync-append.cjs');
    writeFileSync(preload, `
      const fs = require('fs');
      const path = require('path');
      const realAppend = fs.appendFileSync;
      fs.appendFileSync = function(file, data, ...rest) {
        const readyDir = process.env.SYNC_APPEND_READY_DIR;
        const out = process.env.SYNC_APPEND_OUT;
        if (readyDir && out && path.resolve(String(file)) === path.resolve(out)) {
          fs.writeFileSync(path.join(readyDir, 'ready-' + process.pid), '');
          const deadline = Date.now() + 200;
          while (Date.now() < deadline) {
            if (fs.readdirSync(readyDir).filter((name) => name.startsWith('ready-')).length >= 2) break;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
          }
        }
        return realAppend.call(this, file, data, ...rest);
      };
      require('module').syncBuiltinESMExports();
    `);
    const env = {
      ...process.env,
      PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      NODE_OPTIONS: `--require=${preload}`,
      SYNC_APPEND_READY_DIR: readyDir,
      SYNC_APPEND_OUT: out,
    };
    const runOne = (date: string) => new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [COLLECTOR, '--out', out, '--date', date], { env });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stderr }));
    });

    const [first, second] = await Promise.all([runOne('2026-12-16'), runOne('2026-12-17')]);

    expect(first.code, first.stderr).toBe(0);
    expect(second.code, second.stderr).toBe(0);
    const rows = readRows(out);
    expect(rows[0]).toBe(CSV_HEADER);
    expect(rows.filter((row) => row === CSV_HEADER)).toHaveLength(1);
    expect(rows.slice(1).sort()).toEqual(['2026-12-16,4,3,0,,2', '2026-12-17,4,3,0,,2']);
  });

  it('serializes stale-lock reclamation so a contender cannot delete a successor lock', async () => {
    const out = join(root, 'stale-reclaim.csv');
    const lockPath = `${out}.lock`;
    writeFileSync(lockPath, '');
    const aged = new Date(Date.now() - 60_000);
    utimesSync(lockPath, aged, aged);
    const readyDir = join(root, 'stale-ready');
    mkdirSync(readyDir, { recursive: true });
    const preload = join(root, 'sync-stale.cjs');
    writeFileSync(preload, `
      const fs = require('fs');
      const path = require('path');
      const realStat = fs.statSync;
      const realUnlink = fs.unlinkSync;
      const realAppend = fs.appendFileSync;
      let statSynced = false;
      fs.statSync = function(target, ...rest) {
        if (!statSynced && process.env.SYNC_STALE_LOCK && path.resolve(String(target)) === path.resolve(process.env.SYNC_STALE_LOCK)) {
          statSynced = true;
          const readyDir = process.env.SYNC_STALE_READY_DIR;
          fs.writeFileSync(path.join(readyDir, 'ready-' + process.pid), '');
          const deadline = Date.now() + 500;
          while (Date.now() < deadline) {
            if (fs.readdirSync(readyDir).filter((name) => name.startsWith('ready-')).length >= 2) break;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
          }
        }
        return realStat.call(this, target, ...rest);
      };
      fs.unlinkSync = function(target, ...rest) {
        if (process.env.SYNC_STALE_LOCK && path.resolve(String(target)) === path.resolve(process.env.SYNC_STALE_LOCK)) {
          const delay = Number(process.env.SYNC_UNLINK_DELAY_MS || '0');
          if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
        }
        return realUnlink.call(this, target, ...rest);
      };
      fs.appendFileSync = function(target, data, ...rest) {
        if (process.env.SYNC_APPEND_OUT && path.resolve(String(target)) === path.resolve(process.env.SYNC_APPEND_OUT)) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
        }
        return realAppend.call(this, target, data, ...rest);
      };
      require('module').syncBuiltinESMExports();
    `);
    const baseEnv = {
      ...process.env,
      PATH: `${okDir}${delimiter}${process.env.PATH ?? ''}`,
      NODE_OPTIONS: `--require=${preload}`,
      SYNC_STALE_LOCK: lockPath,
      SYNC_STALE_READY_DIR: readyDir,
      SYNC_APPEND_OUT: out,
    };
    const runOne = (date: string, unlinkDelayMs: number) => new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [COLLECTOR, '--out', out, '--date', date], {
        env: { ...baseEnv, SYNC_UNLINK_DELAY_MS: String(unlinkDelayMs) },
      });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stderr }));
    });

    const [first, second] = await Promise.all([runOne('2026-12-16', 0), runOne('2026-12-17', 80)]);

    expect(first.code, first.stderr).toBe(0);
    expect(second.code, second.stderr).toBe(0);
    const rows = readRows(out);
    expect(rows.filter((row) => row === CSV_HEADER)).toHaveLength(1);
    expect(rows.slice(1).sort()).toEqual(['2026-12-16,4,3,0,,2', '2026-12-17,4,3,0,,2']);
  });
});
