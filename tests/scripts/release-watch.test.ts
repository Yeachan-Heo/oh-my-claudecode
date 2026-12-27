// Tests of skills/release-watch/scripts/release-watch.mjs. The script runs in a child process whose PATH holds only fake
// git, gh and npm scripts, so no network and no account is used. nextDelay is a pure function and is imported directly.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nextDelay, probeNpm } from '../../skills/release-watch/scripts/release-watch.mjs';

const SCRIPT = join(import.meta.dirname, '..', '..', 'skills', 'release-watch', 'scripts', 'release-watch.mjs');
const GATE = join(import.meta.dirname, '..', '..', 'scripts', 'ci', 'check-multirepo-paths.mjs');
const SHA = 'a'.repeat(40);
const TAG = 'v1.2.3';
const HOUR_MS = 3_600_000;
const POSIX = process.platform !== 'win32';
const GREEN_RUNS = JSON.stringify([{ name: 'CI', status: 'completed', conclusion: 'success' }]);

interface Surface {
  name: string;
  status: string;
  evidence: string;
}

interface SweepOutput {
  tag: string;
  repo: string;
  surfaces: Surface[];
  coverage_gaps: string[];
  next_delay_seconds: number;
  next_check_at: string | null;
  window_open_until: string;
  done: boolean;
  missed_checks: number;
}

let work: string;
let bin: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'release-watch-test-'));
  bin = join(work, 'bin');
  mkdirSync(bin);
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * HOUR_MS).toISOString();
}

function quote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function fakeBin(name: string, lines: string[]): void {
  const path = join(bin, name);
  writeFileSync(path, ['#!/bin/sh', ...lines, ''].join('\n'));
  chmodSync(path, 0o755);
}

interface FakeGh {
  runs?: string;
  // Complete `gh api --paginate --slurp` pages for actions/runs, when a test needs more than one page.
  runsPages?: string;
  runsError?: string;
  issues?: string;
  // Complete `gh api --paginate --slurp` pages for issues, when a test needs more than one page.
  issuesPages?: string;
  issuesError?: string;
  // The answer of `gh api repos/<owner>/<repo>/git/ref/tags/<tag>`: a commit reference by default.
  tagRef?: string;
  tagRefError?: string;
  // The answer of `gh api repos/<owner>/<repo>/git/tags/<sha>`, read for an annotated tag.
  tagObject?: string;
  // Per-sha answers for an annotated tag chain; falls back to tagObject.
  tagObjects?: Record<string, string>;
}

function fakeGh(opts: FakeGh): void {
  const runs = opts.runsError
    ? `printf '%s\\n' ${quote(opts.runsError)} >&2\nexit 1`
    : `printf '%s' ${quote(opts.runsPages ?? JSON.stringify([{ total_count: JSON.parse(opts.runs ?? '[]').length, workflow_runs: JSON.parse(opts.runs ?? '[]') }]))}`;
  const issues = opts.issuesError
    ? `printf '%s\\n' ${quote(opts.issuesError)} >&2\nexit 1`
    : `printf '%s' ${quote(opts.issuesPages ?? JSON.stringify([JSON.parse(opts.issues ?? '[]')]))}`;
  const tagRef = opts.tagRefError
    ? `printf '%s\\n' ${quote(opts.tagRefError)} >&2\nexit 1`
    : `printf '%s' ${quote(opts.tagRef ?? JSON.stringify({ object: { type: 'commit', sha: SHA } }))}`;
  const tagObject = opts.tagObjects
    ? `sha="\${2##*/}"; case "$sha" in ${Object.entries(opts.tagObjects)
        .map(([sha, body]) => `${sha}) printf '%s' ${quote(body)} ;;`)
        .join(' ')} *) printf '%s' ${quote(opts.tagObject ?? '{}')} ;; esac`
    : `printf '%s' ${quote(opts.tagObject ?? '{}')}`;
  fakeBin('gh', [
    `printf '%s\\n' "$*" >> ${quote(join(work, 'gh.log'))}`,
    'if [ "$1" = "api" ] && [ "$2" = "--paginate" ]; then',
    '  case "$4" in',
    `    repos/*/actions/runs*) ${runs} ;;`,
    `    repos/*/issues*) ${issues} ;;`,
    '    *) echo "unexpected gh $*" >&2; exit 9 ;;',
    '  esac',
    'elif [ "$1" = "api" ]; then',
    '  case "$2" in',
    `    repos/*/git/ref/tags/*) ${tagRef} ;;`,
    `    repos/*/git/tags/*) ${tagObject} ;;`,
    '    *) echo "unexpected gh $*" >&2; exit 9 ;;',
    '  esac',
    'else',
    '  echo "unexpected gh $*" >&2; exit 9',
    'fi',
  ]);
}

interface FakeNpm {
  version?: string;
  tags?: string;
  error?: string;
}

function fakeNpm(opts: FakeNpm): void {
  const body = opts.error
    ? [`printf '%s\\n' ${quote(opts.error)} >&2`, 'exit 1']
    : [
        'case "$*" in',
        `  *dist-tags*) printf '%s' ${quote(opts.tags ?? '{}')} ;;`,
        `  *) printf '%s' ${quote(opts.version ?? '{}')} ;;`,
        'esac',
      ];
  fakeBin('npm', body);
}

// The state root is OMC_STATE_DIR/non-git: the test directory is not a git repository (see runScript).
function statePathOf(tag: string, repo = 'o/r'): string {
  const [owner, name] = repo.split('/');
  return join(work, 'omc-state', 'non-git', 'release-watch', owner, name, `${tag}.json`);
}

function writeRawState(content: string): void {
  mkdirSync(join(work, 'omc-state', 'non-git', 'release-watch', 'o', 'r'), { recursive: true });
  writeFileSync(statePathOf(TAG), content);
}

function writeState(overrides: Record<string, unknown>): void {
  const state = {
    schema_version: 1,
    repo: 'o/r',
    tag: TAG,
    version: '1.2.3',
    package: null,
    window_hours: 24,
    started_at: hoursAgo(0),
    commit: SHA,
    next_check_at: null,
    last_delay_seconds: 45,
    missed_checks: 0,
    unsettled: false,
    done: false,
    history: [],
    triaged_issues: [],
    ...overrides,
  };
  const repo = state.repo as string;
  const tag = state.tag as string;
  const [owner, name] = repo.split('/');
  mkdirSync(join(work, 'omc-state', 'non-git', 'release-watch', owner, name), { recursive: true });
  writeFileSync(statePathOf(tag, repo), JSON.stringify(state));
}

function runScript(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: work,
    encoding: 'utf8',
    env: { PATH: bin, OMC_STATE_DIR: join(work, 'omc-state'), ...env },
    timeout: 60_000,
  });
}

function writeTimeoutClampPreload(): string {
  const preload = join(work, 'clamp-probe-timeout.cjs');
  writeFileSync(
    preload,
    [
      "const cp = require('node:child_process');",
      "const util = require('node:util');",
      'const original = cp.execFile;',
      'const originalAsync = util.promisify(original);',
      'function clampProbeTimeout(args) {',
      "  const options = args.find((arg) => arg && typeof arg === 'object' && !Array.isArray(arg));",
      "  if (options && typeof options.cwd === 'string' && options.cwd.includes('release-watch-probe-')) {",
      '    args[args.indexOf(options)] = { ...options, timeout: 100 };',
      '  }',
      '}',
      'const wrapped = function (...args) { clampProbeTimeout(args); return original.apply(this, args); };',
      'wrapped[util.promisify.custom] = (...args) => { clampProbeTimeout(args); return originalAsync(...args); };',
      'cp.execFile = wrapped;',
      '',
    ].join('\n'),
  );
  return preload;
}

function writeClockPreload(): string {
  const preload = join(work, 'advance-clock.cjs');
  writeFileSync(
    preload,
    [
      'const realNow = Date.now;',
      'const base = realNow();',
      'let reads = 0;',
      'Date.now = () => { reads += 1; return base + reads * 2 * 60 * 60 * 1000; };',
      '',
    ].join('\n'),
  );
  return preload;
}

function surfaceOf(out: SweepOutput, name: string): Surface {
  const found = out.surfaces.find((item) => item.name === name);
  if (!found) throw new Error(`no surface named ${name}`);
  return found;
}

describe('nextDelay', () => {
  it('checks a steady first hour every 180 s and an unsettled one every 45 s', () => {
    expect(nextDelay(600, { unsettled: false })).toBe(180);
    expect(nextDelay(600, { unsettled: true })).toBe(45);
  });

  it('checks hours 1 to 6 every 1800 s and hours 6 to 24 every 7200 s', () => {
    expect(nextDelay(7200, { unsettled: false })).toBe(1800);
    expect(nextDelay(25_200, { unsettled: false })).toBe(7200);
  });

  it('returns the cadence to 45 s for a finding seven hours after the release', () => {
    expect(nextDelay(7 * 3600, { unsettled: true })).toBe(45);
  });
});

describe('start', () => {
  it('writes the state file once and refuses a second start', () => {
    fakeGh({});
    const first = runScript(['start', '--repo', 'o/r', '--tag', TAG]);
    expect(first.status, first.stderr).toBe(0);
    const state = JSON.parse(readFileSync(statePathOf(TAG), 'utf8')) as Record<string, unknown>;
    expect(state).toMatchObject({
      schema_version: 1,
      repo: 'o/r',
      tag: TAG,
      version: '1.2.3',
      package: null,
      window_hours: 24,
      missed_checks: 0,
      done: false,
      commit: SHA,
      triaged_issues: [],
    });
    expect(state.next_check_at).not.toBeNull();

    const second = runScript(['start', '--repo', 'o/r', '--tag', TAG]);
    expect(second.status).toBe(1);
    expect(second.stderr).toContain('already exists');
  });

  it.each(['owner/..', '../repo', 'owner/.', './repo', 'owner/repo/extra', 'not-a-repo'])('rejects invalid --repo %s before calling gh or writing state', (repo) => {
    fakeGh({});
    const r = runScript(['start', '--repo', repo, '--tag', TAG]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--repo must be OWNER/REPO');
    expect(r.stdout).toBe('');
    expect(existsSync(join(work, 'gh.log'))).toBe(false);
    expect(existsSync(statePathOf(TAG))).toBe(false);
    expect(existsSync(`${statePathOf(TAG)}.lock`)).toBe(false);
  });

  it('accepts a shorter --window-hours and records the completion deadline', () => {
    fakeGh({});
    const r = runScript(['start', '--repo', 'o/r', '--tag', TAG, '--window-hours', '6']);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { started_at: string; window_open_until: string };
    expect(out.window_open_until).toBe(new Date(Date.parse(out.started_at) + 6 * HOUR_MS).toISOString());
    expect(JSON.parse(readFileSync(statePathOf(TAG), 'utf8'))).toMatchObject({ window_hours: 6 });
  });

  it.each(['0', '25', '1.5', 'abc'])('rejects invalid --window-hours %s and writes no state', (value) => {
    fakeGh({});
    const r = runScript(['start', '--repo', 'o/r', '--tag', TAG, '--window-hours', value]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--window-hours');
    expect(existsSync(statePathOf(TAG))).toBe(false);
  });

  it('refuses a package with a tag that is not a semver version, and malformed options', () => {
    expect(runScript(['start', '--repo', 'o/r', '--tag', 'release-1', '--package', 'example-pkg']).status).toBe(2);
    expect(runScript(['start', '--repo', 'o/r', '--tag', TAG, '--probe-json', '"not-an-array"']).status).toBe(2);
    expect(runScript(['start', '--repo', 'o/r', '--tag', TAG, '--bogus']).status).toBe(2);
    expect(existsSync(statePathOf(TAG))).toBe(false);
  });

  it('rejects malformed --probe-json with exit 2, no stdout, no gh calls, and no state or lock', () => {
    fakeGh({});
    const r = runScript(['sweep', '--probe-json', '[not-json', TAG]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--probe-json must be a JSON array of strings');
    expect(r.stdout).toBe('');
    expect(existsSync(join(work, 'gh.log'))).toBe(false);
    expect(existsSync(statePathOf(TAG))).toBe(false);
    expect(existsSync(`${statePathOf(TAG)}.lock`)).toBe(false);
  });

  it('peels an annotated tag chain to its commit', () => {
    const outerTag = 'c'.repeat(40);
    const innerTag = 'd'.repeat(40);
    fakeGh({
      tagRef: JSON.stringify({ object: { type: 'tag', sha: outerTag } }),
      tagObjects: {
        [outerTag]: JSON.stringify({ object: { type: 'tag', sha: innerTag } }),
        [innerTag]: JSON.stringify({ object: { type: 'commit', sha: SHA } }),
      },
    });

    const r = runScript(['start', '--repo', 'o/r', '--tag', TAG]);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(readFileSync(statePathOf(TAG), 'utf8'))).toMatchObject({ commit: SHA });
  });

  it.each([
    {
      name: 'a tree target',
      tagRef: JSON.stringify({ object: { type: 'tree', sha: SHA } }),
      diagnostic: 'it points to a tree, not a commit',
    },
    {
      name: 'a blob target',
      tagRef: JSON.stringify({ object: { type: 'blob', sha: SHA } }),
      diagnostic: 'it points to a blob, not a commit',
    },
    {
      name: 'a commit target with a malformed SHA',
      tagRef: JSON.stringify({ object: { type: 'commit', sha: 'not-a-sha' } }),
      diagnostic: 'it points to a commit, not a commit',
    },
  ])('rejects $name without writing state or leaving a lock', ({ tagRef, diagnostic }) => {
    fakeGh({ tagRef });

    const r = runScript(['start', '--repo', 'o/r', '--tag', TAG]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('does not resolve to a commit');
    expect(r.stderr).toContain(diagnostic);
    expect(existsSync(statePathOf(TAG))).toBe(false);
    expect(existsSync(`${statePathOf(TAG)}.lock`)).toBe(false);
  });

  it('rejects an annotated tag chain past the depth limit without writing state or leaving a lock', () => {
    const chainSha = (index: number) => index.toString(16).padStart(40, '0');
    const tagObjects: Record<string, string> = {};
    for (let index = 0; index <= 10; index += 1) {
      tagObjects[chainSha(index)] = JSON.stringify({
        object: index === 10 ? { type: 'commit', sha: SHA } : { type: 'tag', sha: chainSha(index + 1) },
      });
    }
    fakeGh({
      tagRef: JSON.stringify({ object: { type: 'tag', sha: chainSha(0) } }),
      tagObjects,
    });

    const r = runScript(['start', '--repo', 'o/r', '--tag', TAG]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('exceeds 10 annotated tag layers');
    expect(existsSync(statePathOf(TAG))).toBe(false);
    expect(existsSync(`${statePathOf(TAG)}.lock`)).toBe(false);
    const calls = readFileSync(join(work, 'gh.log'), 'utf8').trim().split('\n');
    expect(calls).toHaveLength(11);
    expect(calls.filter((line) => line.includes('/git/tags/'))).toHaveLength(10);
    expect(calls.some((line) => line.includes(chainSha(10)))).toBe(false);
  });

  it('pins the commit the tag resolves to, and writes under the OMC state root, not the working directory', () => {
    fakeGh({});
    expect(runScript(['start', '--repo', 'o/r', '--tag', TAG]).status).toBe(0);
    expect(JSON.parse(readFileSync(statePathOf(TAG), 'utf8'))).toMatchObject({ commit: SHA });
    expect(existsSync(join(work, '.omc'))).toBe(false);
  });

  it('refuses a tag that does not resolve to a commit and writes no state', () => {
    fakeGh({ tagRefError: 'gh: Not Found (HTTP 404)' });
    const r = runScript(['start', '--repo', 'o/r', '--tag', TAG]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('does not resolve to a commit');
    expect(existsSync(statePathOf(TAG))).toBe(false);
  });
});

describe.skipIf(!POSIX)('sweep', () => {
  it('a clean release past the 24-hour window is done, and CI is queried for the commit of the tag', () => {
    fakeGh({ runs: GREEN_RUNS });
    writeState({ started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(out).toMatchObject({ done: true, next_check_at: null, next_delay_seconds: 0, missed_checks: 0 });
    expect(out.surfaces.map((item) => [item.name, item.status])).toEqual([
      ['source-ci', 'ok'],
      ['new-issues', 'ok'],
    ]);
    const log = readFileSync(join(work, 'gh.log'), 'utf8');
    expect(log).toContain('api --paginate --slurp repos/o/r/actions/runs?head_sha=' + SHA);
    expect(log).toContain('per_page=100');
  });

  it('keeps a six-hour window open before its boundary and finishes it after', () => {
    fakeGh({ runs: GREEN_RUNS });
    writeState({ window_hours: 6, started_at: hoursAgo(5), last_delay_seconds: 1800 });

    const beforeRun = runScript(['sweep', TAG]);
    expect(beforeRun.status, beforeRun.stderr).toBe(0);
    const before = JSON.parse(beforeRun.stdout) as SweepOutput;
    expect(before.done).toBe(false);
    expect(before.next_check_at).not.toBeNull();
    expect(before.next_delay_seconds).toBeGreaterThan(0);

    writeState({ window_hours: 6, started_at: hoursAgo(7), last_delay_seconds: 7200 });
    const afterRun = runScript(['sweep', TAG]);
    expect(afterRun.status, afterRun.stderr).toBe(0);
    const after = JSON.parse(afterRun.stdout) as SweepOutput;
    expect(after).toMatchObject({ done: true, next_check_at: null, next_delay_seconds: 0 });
  });

  it('normalizes repository case so differently cased watches share state and resume', () => {
    fakeGh({ runs: GREEN_RUNS });
    const first = runScript(['start', '--repo', 'Octo/Demo', '--tag', TAG]);
    expect(first.status, first.stderr).toBe(0);
    expect(existsSync(statePathOf(TAG, 'octo/demo'))).toBe(true);
    expect(existsSync(statePathOf(TAG, 'Octo/Demo'))).toBe(false);

    const second = runScript(['start', '--repo', 'octo/demo', '--tag', TAG]);
    expect(second.status).toBe(1);
    expect(second.stderr).toContain('already exists');

    const swept = runScript(['sweep', '--repo', 'OCTO/DEMO', TAG]);
    expect(swept.status, swept.stderr).toBe(0);
    expect(JSON.parse(swept.stdout) as SweepOutput).toMatchObject({ repo: 'octo/demo' });
  });

  it('keeps watches of the same tag in two repositories separate and selects one with --repo', () => {
    fakeGh({ runs: GREEN_RUNS });
    const first = runScript(['start', '--repo', 'o/r', '--tag', TAG]);
    expect(first.status, first.stderr).toBe(0);
    const second = runScript(['start', '--repo', 'o/other', '--tag', TAG]);
    expect(second.status, second.stderr).toBe(0);
    expect(existsSync(statePathOf(TAG, 'o/r'))).toBe(true);
    expect(existsSync(statePathOf(TAG, 'o/other'))).toBe(true);

    const ambiguous = runScript(['sweep', TAG]);
    expect(ambiguous.status).toBe(1);
    expect(ambiguous.stderr).toContain('multiple release watches exist');

    const selected = runScript(['sweep', '--repo', 'o/other', TAG]);
    expect(selected.status, selected.stderr).toBe(0);
    const out = JSON.parse(selected.stdout) as SweepOutput;
    expect(out.repo).toBe('o/other');
  });

  it('--acknowledge-gaps records the missed checks, clears the count, and lets a finished window be done', () => {
    fakeGh({ runs: GREEN_RUNS });
    writeState({ started_at: hoursAgo(25), next_check_at: hoursAgo(3), last_delay_seconds: 1800, missed_checks: 2 });

    const r = runScript(['sweep', TAG, '--acknowledge-gaps']);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(out).toMatchObject({ done: true, missed_checks: 0 });
    const stored = JSON.parse(readFileSync(statePathOf(TAG), 'utf8')) as {
      missed_checks: number;
      history: Array<{ acknowledged_gaps?: number }>;
    };
    expect(stored.missed_checks).toBe(0);
    expect(stored.history.at(-1)?.acknowledged_gaps).toBeGreaterThanOrEqual(2);
  });

  it('a release watched for a few minutes stays open and checks again in 180 s', () => {
    fakeGh({ runs: GREEN_RUNS });
    expect(runScript(['start', '--repo', 'o/r', '--tag', TAG]).status).toBe(0);

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(out.done).toBe(false);
    expect(out.next_delay_seconds).toBe(180);
    expect(out.next_check_at).not.toBeNull();
    const state = JSON.parse(readFileSync(statePathOf(TAG), 'utf8')) as { started_at: string };
    expect(out.window_open_until).toBe(new Date(Date.parse(state.started_at) + 24 * HOUR_MS).toISOString());
  });

  it.each([
    {
      name: 'no CI runs exist yet',
      runs: JSON.stringify([]),
      evidence: 'no CI runs',
    },
    {
      name: 'a workflow is still in progress',
      runs: JSON.stringify([{ name: 'CI', status: 'in_progress', conclusion: null }]),
      evidence: 'still running',
    },
  ])('keeps source-ci pending with a 45 s cadence after the window when $name', ({ runs, evidence }) => {
    fakeGh({ runs });
    writeState({ started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    const ci = surfaceOf(out, 'source-ci');
    expect(ci.status).toBe('pending');
    expect(ci.evidence).toContain(evidence);
    expect(out.done).toBe(false);
    expect(out.next_delay_seconds).toBe(45);
    expect(out.coverage_gaps).toEqual([]);
  });

  it('a failed CI run is a failure: the sweep exits 1 and the cadence returns to 45 s', () => {
    fakeGh({ runs: JSON.stringify([{ name: 'CI', status: 'completed', conclusion: 'failure' }]) });
    writeState({ started_at: hoursAgo(1) });

    const r = runScript(['sweep', TAG]);
    expect(r.status).toBe(1);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'source-ci').status).toBe('fail');
    expect(out.next_delay_seconds).toBe(45);
    expect(out.done).toBe(false);
  });

  it('a failing gh is unavailable, never healthy: the window stays open and the gap is named', () => {
    writeState({ started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'source-ci').status).toBe('unavailable');
    expect(out.coverage_gaps).toEqual(['source-ci', 'new-issues']);
    expect(out.done).toBe(false);
  });

  it('an npm E404 is pending, not a failure', () => {
    fakeGh({ runs: GREEN_RUNS });
    fakeNpm({ error: 'npm ERR! code E404' });
    writeState({ package: 'example-pkg' });

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'npm').status).toBe('pending');
    expect(out.done).toBe(false);
  });

  it.each([
    {
      lookup: 'version',
      payload: 'null',
      version: 'null',
      tags: JSON.stringify({ latest: '1.2.3' }),
      evidence: 'npm view example-pkg@1.2.3 returned no version object',
    },
    {
      lookup: 'version',
      payload: '42',
      version: '42',
      tags: JSON.stringify({ latest: '1.2.3' }),
      evidence: 'npm view example-pkg@1.2.3 returned no version object',
    },
    {
      lookup: 'dist-tags',
      payload: 'null',
      version: JSON.stringify({ version: '1.2.3', 'dist.integrity': 'sha512-example' }),
      tags: 'null',
      evidence: 'npm view dist-tags returned no object',
    },
    {
      lookup: 'dist-tags',
      payload: '42',
      version: JSON.stringify({ version: '1.2.3', 'dist.integrity': 'sha512-example' }),
      tags: '42',
      evidence: 'npm view dist-tags returned no object',
    },
  ])('reports npm unavailable for a non-object $lookup payload ($payload) and still runs custom probes', ({
    version,
    tags,
    evidence,
  }) => {
    fakeGh({ runs: GREEN_RUNS });
    fakeNpm({ version, tags });
    const marker = join(work, 'npm-payload-probe.txt');
    const probe = [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')`];
    writeState({ package: 'example-pkg', started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const r = runScript(['sweep', '--probe-json', JSON.stringify(probe), TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'npm')).toMatchObject({ status: 'unavailable' });
    expect(surfaceOf(out, 'npm').evidence).toContain(evidence);
    expect(surfaceOf(out, 'probe-1')).toMatchObject({ status: 'ok', evidence: 'exit:0' });
    expect(existsSync(marker)).toBe(true);
    expect(out.coverage_gaps).toEqual(['npm']);
    expect(out.done).toBe(false);
  });

  it.each([
    { version: '{}', evidence: 'npm reports no version for example-pkg@1.2.3' },
    { version: JSON.stringify({ version: '1.2.2' }), evidence: 'npm reports 1.2.2 for example-pkg@1.2.3' },
  ])('reports npm pending for an object without the pinned version ($version) and still runs custom probes', ({
    version,
    evidence,
  }) => {
    fakeGh({ runs: GREEN_RUNS });
    fakeNpm({ version, tags: JSON.stringify({ latest: '1.2.3' }) });
    const marker = join(work, 'npm-version-probe.txt');
    const probe = [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')`];
    writeState({ package: 'example-pkg', started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const r = runScript(['sweep', '--probe-json', JSON.stringify(probe), TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'npm')).toMatchObject({ status: 'pending' });
    expect(surfaceOf(out, 'npm').evidence).toContain(evidence);
    expect(surfaceOf(out, 'probe-1')).toMatchObject({ status: 'ok', evidence: 'exit:0' });
    expect(existsSync(marker)).toBe(true);
    expect(out.next_delay_seconds).toBe(45);
    expect(out.done).toBe(false);
  });

  it('an npm network error is unavailable and keeps the window open even past 24 hours', () => {
    fakeGh({ runs: GREEN_RUNS });
    fakeNpm({ error: 'npm ERR! code ENOTFOUND' });
    writeState({ package: 'example-pkg', started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'npm').status).toBe('unavailable');
    expect(out.coverage_gaps).toEqual(['npm']);
    expect(out.done).toBe(false);
  });

  it('a custom probe that exits with code 3 is a failure with its exit code as evidence', () => {
    fakeGh({ runs: GREEN_RUNS });
    writeState({});

    const r = runScript(['sweep', '--probe-json', JSON.stringify([process.execPath, '-e', 'process.exit(3)']), TAG]);
    expect(r.status).toBe(1);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'probe-1')).toMatchObject({ status: 'fail', evidence: 'exit:3' });
  });

  it('a successful custom probe settles and lets a finished window be done', () => {
    fakeGh({ runs: GREEN_RUNS });
    writeState({ started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const r = runScript(['sweep', '--probe-json', JSON.stringify([process.execPath, '-e', 'process.exit(0)']), TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'probe-1')).toMatchObject({ status: 'ok', evidence: 'exit:0' });
    expect(out.coverage_gaps).toEqual([]);
    expect(out.done).toBe(true);
  });

  it('sweeps a watch whose tag is not a semver version when no package is given', () => {
    fakeGh({ runs: GREEN_RUNS });
    writeState({ tag: 'release-1', version: null });

    const r = runScript(['sweep', 'release-1']);
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toMatchObject({ tag: 'release-1' });
  });

  it('a missing custom probe executable is unavailable and reports a coverage gap', () => {
    fakeGh({ runs: GREEN_RUNS });
    writeState({ started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const r = runScript(['sweep', '--probe-json', JSON.stringify([join(work, 'missing-probe')]), TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'probe-1').status).toBe('unavailable');
    expect(surfaceOf(out, 'probe-1').evidence).toContain('cannot start');
    expect(out.coverage_gaps).toEqual(['probe-1']);
    expect(out.done).toBe(false);
  });

  it('a timed-out custom probe is unavailable and reports a coverage gap', () => {
    fakeGh({ runs: GREEN_RUNS });
    const preload = writeTimeoutClampPreload();
    writeState({ started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const r = runScript(['sweep', '--probe-json', JSON.stringify([process.execPath, '-e', 'setTimeout(() => {}, 5000)']), TAG], { NODE_OPTIONS: `--require=${preload}` });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'probe-1')).toMatchObject({ status: 'unavailable', evidence: 'timed out or output limit reached' });
    expect(out.coverage_gaps).toEqual(['probe-1']);
    expect(out.done).toBe(false);
  });

  it('a timed-out custom probe that ignores SIGTERM is still killed at the deadline', () => {
    fakeGh({ runs: GREEN_RUNS });
    const preload = writeTimeoutClampPreload();
    writeState({
      started_at: hoursAgo(25),
      last_delay_seconds: 7200,
    });

    const startedAt = Date.now();
    const r = runScript(['sweep', '--probe-json', JSON.stringify([process.execPath, '-e', "process.on('SIGTERM', () => {}); setTimeout(() => {}, 5000)"]), TAG], { NODE_OPTIONS: `--require=${preload}` });
    expect(r.status, r.stderr).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(3000);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'probe-1')).toMatchObject({ status: 'unavailable', evidence: 'timed out or output limit reached' });
    expect(out.coverage_gaps).toEqual(['probe-1']);
    expect(out.done).toBe(false);
  });

  it.skipIf(!POSIX)('a custom probe terminated by a signal is a failure and continues with later probes', () => {
    fakeGh({ runs: GREEN_RUNS });
    const marker = join(work, 'after-signal-probe.txt');
    writeState({
      started_at: hoursAgo(25),
      last_delay_seconds: 7200,
    });

    const r = runScript(['sweep', '--probe-json', JSON.stringify([process.execPath, '-e', "process.kill(process.pid, 'SIGTERM')"]), '--probe-json', JSON.stringify([process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')`]), TAG]);
    expect(r.status).toBe(1);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'probe-1')).toMatchObject({ status: 'fail', evidence: 'signal:SIGTERM' });
    expect(surfaceOf(out, 'probe-2')).toMatchObject({ status: 'ok', evidence: 'exit:0' });
    expect(existsSync(marker)).toBe(true);
    expect(out.next_delay_seconds).toBe(45);
    expect(out.done).toBe(false);
    expect(existsSync(`${statePathOf(TAG)}.lock`)).toBe(false);
  });

  it('fails closed when a live process holds the stale-lock reclamation guard', () => {
    fakeGh({ runs: GREEN_RUNS });
    const marker = join(work, 'probe-ran.txt');
    writeState({
      started_at: hoursAgo(25),
      last_delay_seconds: 7200,
    });
    const stateBefore = readFileSync(statePathOf(TAG), 'utf8');
    const lockDir = `${statePathOf(TAG)}.lock`;
    mkdirSync(lockDir);
    const ownerPath = join(lockDir, 'owner.json');
    writeFileSync(
      ownerPath,
      JSON.stringify({ token: 'dead-owner', pid: 2_147_483_647, createdAt: new Date(0).toISOString() }),
    );
    const lockBefore = readFileSync(ownerPath, 'utf8');
    const guardPath = `${lockDir}.reclaim.mutation.lock`;
    const guardBody = JSON.stringify({ pid: process.pid, timestamp: Date.now() });
    writeFileSync(guardPath, guardBody);

    const r = runScript(['sweep', '--probe-json', JSON.stringify([process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')`]), TAG]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('timed out waiting for release-watch reclaim lock');
    expect(r.stdout).toBe('');
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(statePathOf(TAG), 'utf8')).toBe(stateBefore);
    expect(existsSync(lockDir)).toBe(true);
    expect(readFileSync(ownerPath, 'utf8')).toBe(lockBefore);
    expect(readFileSync(guardPath, 'utf8')).toBe(guardBody);
  });

  it.skipIf(!POSIX)('recovers an aged ownerless watch lock, persists triage, and cleans up', () => {
    writeState({});
    const lockDir = `${statePathOf(TAG)}.lock`;
    mkdirSync(lockDir);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockDir, old, old);

    const r = runScript(['triage', TAG, '7']);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(lockDir)).toBe(false);
    expect(JSON.parse(readFileSync(statePathOf(TAG), 'utf8')).triaged_issues).toEqual([7]);
  });

  it('times out while waiting for a live watch lock without running probes or changing state', () => {
    fakeGh({ runs: GREEN_RUNS });
    const marker = join(work, 'probe-ran.txt');
    writeState({
      started_at: hoursAgo(25),
      last_delay_seconds: 7200,
    });
    const stateBefore = readFileSync(statePathOf(TAG), 'utf8');
    const lockDir = `${statePathOf(TAG)}.lock`;
    mkdirSync(lockDir);
    const ownerPath = join(lockDir, 'owner.json');
    writeFileSync(
      ownerPath,
      JSON.stringify({ token: 'live-owner', pid: process.pid, createdAt: new Date().toISOString() }),
    );
    const lockBefore = readFileSync(ownerPath, 'utf8');
    const preload = writeClockPreload();

    const r = runScript(['sweep', '--probe-json', JSON.stringify([process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')`]), TAG], { NODE_OPTIONS: `--require=${preload}` });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('timed out waiting for release-watch lock');
    expect(r.stdout).toBe('');
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(statePathOf(TAG), 'utf8')).toBe(stateBefore);
    expect(existsSync(lockDir)).toBe(true);
    expect(readFileSync(ownerPath, 'utf8')).toBe(lockBefore);
  });

  it.skipIf(!POSIX)('waits for a fresh ownerless watch lock and recovers it once aged', async () => {
    writeState({});
    const lockDir = `${statePathOf(TAG)}.lock`;
    mkdirSync(lockDir);
    const child = spawn(process.execPath, [SCRIPT, 'triage', TAG, '7'], {
      cwd: work,
      env: { PATH: bin, OMC_STATE_DIR: join(work, 'omc-state') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exitPromise = new Promise<number | null>((resolveExit) => child.once('close', resolveExit));
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    expect(child.exitCode, stderr).toBeNull();
    expect(existsSync(lockDir)).toBe(true);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockDir, old, old);

    const code = await exitPromise;
    expect(code, stderr).toBe(0);
    expect(existsSync(lockDir)).toBe(false);
    expect(JSON.parse(readFileSync(statePathOf(TAG), 'utf8')).triaged_issues).toEqual([7]);
  });

  it('recovers stale watch and reclaim locks left by a dead process and removes them', () => {
    writeState({});
    const lockDir = `${statePathOf(TAG)}.lock`;
    const reclaimDir = `${lockDir}.reclaim`;
    for (const dir of [lockDir, reclaimDir]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'owner.json'),
        JSON.stringify({ token: `dead-${dir}`, pid: 2_147_483_647, createdAt: new Date(0).toISOString() }),
      );
    }

    const r = runScript(['triage', TAG, '7']);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(lockDir)).toBe(false);
    expect(existsSync(reclaimDir)).toBe(false);
    expect(JSON.parse(readFileSync(statePathOf(TAG), 'utf8')).triaged_issues).toEqual([7]);
  });

  it('serializes competing stale-lock reclaimers without losing triage updates', async () => {
    writeState({});
    const lockDir = `${statePathOf(TAG)}.lock`;
    const reclaimDir = `${lockDir}.reclaim`;
    for (const dir of [lockDir, reclaimDir]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'owner.json'),
        JSON.stringify({ token: `dead-${dir}`, pid: 2_147_483_647, createdAt: new Date(0).toISOString() }),
      );
    }
    const runAsync = (args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun) => {
      const child = spawn(process.execPath, [SCRIPT, ...args], {
        cwd: work,
        env: { PATH: bin, OMC_STATE_DIR: join(work, 'omc-state') },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.once('close', (code) => resolveRun({ code, stdout, stderr }));
    });

    const results = await Promise.all([runAsync(['triage', TAG, '7']), runAsync(['triage', TAG, '8'])]);
    for (const result of results) expect(result.code, result.stderr).toBe(0);
    expect(existsSync(lockDir)).toBe(false);
    expect(existsSync(reclaimDir)).toBe(false);
    expect(JSON.parse(readFileSync(statePathOf(TAG), 'utf8')).triaged_issues).toEqual([7, 8]);
  });

  it('serializes triage with an in-flight sweep so triage updates are not overwritten', async () => {
    fakeGh({ runs: GREEN_RUNS });
    const probeStarted = join(work, 'probe-started.txt');
    const probeScript = `require('node:fs').writeFileSync(${JSON.stringify(probeStarted)}, '1'); setTimeout(() => {}, 1000)`;
    writeState({ started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const sweepProcess = spawn(process.execPath, [SCRIPT, 'sweep', '--probe-json', JSON.stringify([process.execPath, '-e', probeScript]), TAG], {
      cwd: work,
      env: { PATH: bin, OMC_STATE_DIR: join(work, 'omc-state') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let sweepStdout = '';
    let sweepStderr = '';
    sweepProcess.stdout.on('data', (chunk) => { sweepStdout += chunk; });
    sweepProcess.stderr.on('data', (chunk) => { sweepStderr += chunk; });
    const sweepExitPromise = new Promise<number | null>((resolveExit) => sweepProcess.once('close', resolveExit));
    for (let attempt = 0; attempt < 100 && !existsSync(probeStarted); attempt += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    expect(existsSync(probeStarted)).toBe(true);

    const triage = runScript(['triage', TAG, '7']);
    expect(triage.status, triage.stderr).toBe(0);
    const sweepExit = await sweepExitPromise;
    expect(sweepExit, sweepStderr).toBe(0);
    expect(JSON.parse(sweepStdout) as SweepOutput).toMatchObject({ done: true });
    const stored = JSON.parse(readFileSync(statePathOf(TAG), 'utf8')) as { triaged_issues: number[]; history: unknown[] };
    expect(stored.triaged_issues).toEqual([7]);
    expect(stored.history).toHaveLength(1);
  });

  it('bases swept_at and the next deadline on probe completion', () => {
    fakeGh({ runs: GREEN_RUNS });
    const probeDone = join(work, 'probe-done.txt');
    const probeScript = `setTimeout(() => { require('node:fs').writeFileSync(${JSON.stringify(probeDone)}, String(Date.now())); }, 1000)`;
    writeState({ started_at: hoursAgo(1) });

    const r = runScript(['sweep', '--probe-json', JSON.stringify([process.execPath, '-e', probeScript]), TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    const probeDoneMs = Number(readFileSync(probeDone, 'utf8'));
    expect(Date.parse(out.swept_at)).toBeGreaterThanOrEqual(probeDoneMs);
    expect(Date.parse(out.next_check_at!)).toBeGreaterThanOrEqual(probeDoneMs + out.next_delay_seconds * 1000);
    expect(out.missed_checks).toBe(0);
  });

  it('a latest dist-tag that points elsewhere is pending', () => {
    fakeGh({ runs: GREEN_RUNS });
    fakeNpm({
      version: JSON.stringify({ version: '1.2.3', 'dist.integrity': 'sha512-example' }),
      tags: JSON.stringify({ latest: '1.2.2' }),
    });
    writeState({ package: 'example-pkg' });

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'npm')).toMatchObject({ status: 'pending' });
    expect(surfaceOf(out, 'npm').evidence).toContain('1.2.2');
  });

  it('a check due three hours ago at a 1800 s interval is counted as missed and the window is not clean', () => {
    fakeGh({ runs: GREEN_RUNS });
    writeState({ started_at: hoursAgo(25), next_check_at: hoursAgo(3), last_delay_seconds: 1800 });

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(out.missed_checks).toBeGreaterThanOrEqual(1);
    expect(out.done).toBe(false);
    const stored = JSON.parse(readFileSync(statePathOf(TAG), 'utf8')) as { missed_checks: number };
    expect(stored.missed_checks).toBe(out.missed_checks);
  });

  it('a window that missed checks stays open after the next on-time sweep, and the gap count is kept', () => {
    fakeGh({ runs: GREEN_RUNS });
    writeState({ started_at: hoursAgo(30), next_check_at: hoursAgo(28), last_delay_seconds: 7200 });

    const first = runScript(['sweep', TAG]);
    expect(first.status, first.stderr).toBe(0);
    const late = JSON.parse(first.stdout) as SweepOutput;
    expect(late.missed_checks).toBeGreaterThanOrEqual(1);
    expect(late.done).toBe(false);

    // The next check is not due yet, so this sweep finds no missed check of its own.
    const second = runScript(['sweep', TAG]);
    expect(second.status, second.stderr).toBe(0);
    const onTime = JSON.parse(second.stdout) as SweepOutput;
    expect(onTime.missed_checks).toBe(late.missed_checks);
    expect(onTime.done).toBe(false);
    expect(onTime.next_check_at).not.toBeNull();
  });

  it('an issue opened after the start is a pending finding that returns the cadence to 45 s', () => {
    fakeGh({
      runs: GREEN_RUNS,
      issues: JSON.stringify([
        { number: 7, url: 'https://example.invalid/o/r/issues/7', created_at: new Date().toISOString() },
      ]),
    });
    writeState({ started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'new-issues')).toMatchObject({ status: 'pending' });
    expect(surfaceOf(out, 'new-issues').evidence).toContain('#7');
    expect(out.next_delay_seconds).toBe(45);
    expect(out.done).toBe(false);
    const log = readFileSync(join(work, 'gh.log'), 'utf8');
    expect(log).toContain('api --paginate --slurp repos/o/r/issues?');
    expect(log).toContain('state=all');
    expect(log).toContain('since=');
  });

  it('pages through every issue opened since the start, so an issue past the first 100 stays pending', () => {
    const created = new Date().toISOString();
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      url: `https://example.invalid/o/r/issues/${i + 1}`,
      created_at: created,
    }));
    const page2 = [{ number: 101, url: 'https://example.invalid/o/r/issues/101', created_at: created }];
    fakeGh({ runs: GREEN_RUNS, issuesPages: JSON.stringify([page1, page2]) });
    writeState({ started_at: hoursAgo(1) });

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    const issues = surfaceOf(out, 'new-issues');
    expect(issues.status).toBe('pending');
    expect(issues.evidence).toContain('#101');
  });

  it('pages through every CI run, so a failure after the first 100 runs fails source-ci', () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ name: `CI ${i}`, status: 'completed', conclusion: 'success' }));
    const page2 = [{ name: 'late failure', status: 'completed', conclusion: 'failure' }];
    fakeGh({
      runsPages: JSON.stringify([
        { total_count: 101, workflow_runs: page1 },
        { total_count: 101, workflow_runs: page2 },
      ]),
    });
    writeState({ started_at: hoursAgo(1) });

    const r = runScript(['sweep', TAG]);
    expect(r.status).toBe(1);
    const out = JSON.parse(r.stdout) as SweepOutput;
    const ci = surfaceOf(out, 'source-ci');
    expect(ci.status).toBe('fail');
    expect(ci.evidence).toContain('late failure');
  });

  it('a tag moved on the remote fails source-ci even when the local tag still points to the pinned commit', () => {
    // The local clone still resolves the tag to the pinned commit; the remote has moved it. Only the remote is read.
    fakeBin('git', [`printf '%s\\n' ${quote(SHA)}`]);
    fakeGh({ runs: GREEN_RUNS, tagRef: JSON.stringify({ object: { type: 'commit', sha: 'b'.repeat(40) } }) });
    writeState({ started_at: hoursAgo(1) });

    const r = runScript(['sweep', TAG]);
    expect(r.status).toBe(1);
    const out = JSON.parse(r.stdout) as SweepOutput;
    const ci = surfaceOf(out, 'source-ci');
    expect(ci.status).toBe('fail');
    expect(ci.evidence).toContain('b'.repeat(40));
    expect(ci.evidence).toContain(SHA);
    expect(out.done).toBe(false);
  });

  it('an annotated tag is peeled to the commit it points to, so a clean release stays clean', () => {
    fakeGh({
      runs: GREEN_RUNS,
      tagRef: JSON.stringify({ object: { type: 'tag', sha: 'c'.repeat(40) } }),
      tagObject: JSON.stringify({ object: { type: 'commit', sha: SHA } }),
    });
    writeState({ started_at: hoursAgo(1) });

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    expect(surfaceOf(JSON.parse(r.stdout) as SweepOutput, 'source-ci').status).toBe('ok');
  });

  it('fails closed without probes or a leftover lock when state JSON is truncated', () => {
    fakeGh({ runs: GREEN_RUNS });
    writeRawState('{"schema_version":1,');
    const before = readFileSync(statePathOf(TAG), 'utf8');

    const r = runScript(['sweep', TAG]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is not valid JSON');
    expect(readFileSync(statePathOf(TAG), 'utf8')).toBe(before);
    expect(existsSync(`${statePathOf(TAG)}.lock`)).toBe(false);
    expect(existsSync(join(work, 'gh.log'))).toBe(false);
  });

  it('fails closed without probes or a leftover lock for an unsupported schema version', () => {
    fakeGh({ runs: GREEN_RUNS });
    const marker = join(work, 'probe-ran.txt');
    const probe = [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')`];
    writeState({ schema_version: 999, started_at: hoursAgo(25) });
    const before = readFileSync(statePathOf(TAG), 'utf8');

    const r = runScript(['sweep', '--probe-json', JSON.stringify(probe), TAG]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unknown schema version');
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(statePathOf(TAG), 'utf8')).toBe(before);
    expect(existsSync(`${statePathOf(TAG)}.lock`)).toBe(false);
    expect(existsSync(join(work, 'gh.log'))).toBe(false);
  });

  it.each([
    { name: 'a non-array payload', runsPages: '{}' },
    { name: 'a page without workflow_runs', runsPages: '[{}]' },
  ])('reports source-ci unavailable for CI responses with $name', ({ runsPages }) => {
    fakeGh({ runsPages, issues: '[]' });
    writeState({ started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'source-ci')).toMatchObject({ status: 'unavailable' });
    expect(surfaceOf(out, 'source-ci').evidence).toContain('gh api actions/runs returned no run pages');
    expect(surfaceOf(out, 'new-issues')).toMatchObject({ status: 'ok' });
    expect(out.coverage_gaps).toEqual(['source-ci']);
    expect(out.done).toBe(false);
  });

  it.each([
    { name: 'a non-array payload', issuesPages: '{}' },
    { name: 'a non-array page', issuesPages: '[{}]' },
  ])('reports new-issues unavailable for issue responses with $name and still runs custom probes', ({ issuesPages }) => {
    fakeGh({ runs: GREEN_RUNS, issuesPages });
    const marker = join(work, 'issue-page-probe.txt');
    const probe = [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')`];
    writeState({ started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const r = runScript(['sweep', '--probe-json', JSON.stringify(probe), TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'new-issues')).toMatchObject({ status: 'unavailable' });
    expect(surfaceOf(out, 'new-issues').evidence).toContain('gh api issues returned no issue pages');
    expect(surfaceOf(out, 'probe-1')).toMatchObject({ status: 'ok', evidence: 'exit:0' });
    expect(existsSync(marker)).toBe(true);
    expect(out.coverage_gaps).toEqual(['new-issues']);
    expect(out.done).toBe(false);
  });

  it('keeps the watch open and checks other surfaces when fetching CI runs fails after tag resolution', () => {
    fakeGh({ runsError: 'gh: HTTP 500', issues: JSON.stringify([]) });
    writeState({ started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(out, 'source-ci')).toMatchObject({ status: 'unavailable' });
    expect(surfaceOf(out, 'source-ci').evidence).toContain('gh api actions/runs failed');
    expect(surfaceOf(out, 'new-issues')).toMatchObject({ status: 'ok' });
    expect(out.done).toBe(false);
    expect(out.coverage_gaps).toEqual(['source-ci']);
  });

  it('a tag moved after start is a failed source-ci that names both commits', () => {
    fakeGh({ runs: GREEN_RUNS });
    writeState({ commit: 'b'.repeat(40), started_at: hoursAgo(1) });

    const r = runScript(['sweep', TAG]);
    expect(r.status).toBe(1);
    const out = JSON.parse(r.stdout) as SweepOutput;
    const ci = surfaceOf(out, 'source-ci');
    expect(ci.status).toBe('fail');
    expect(ci.evidence).toContain('b'.repeat(40));
    expect(ci.evidence).toContain(SHA);
    expect(out.done).toBe(false);
  });

  it('an untriaged issue stays pending; triage settles the surface and the window can close', () => {
    fakeGh({
      runs: GREEN_RUNS,
      issues: JSON.stringify([
        { number: 7, url: 'https://example.invalid/o/r/issues/7', created_at: new Date().toISOString() },
      ]),
    });
    writeState({ started_at: hoursAgo(25), last_delay_seconds: 7200 });

    const first = JSON.parse(runScript(['sweep', TAG]).stdout) as SweepOutput;
    expect(surfaceOf(first, 'new-issues').status).toBe('pending');
    expect(first.done).toBe(false);

    const triaged = runScript(['triage', TAG, '7']);
    expect(triaged.status, triaged.stderr).toBe(0);

    const r = runScript(['sweep', TAG]);
    expect(r.status, r.stderr).toBe(0);
    const second = JSON.parse(r.stdout) as SweepOutput;
    expect(surfaceOf(second, 'new-issues').status).toBe('ok');
    expect(second.done).toBe(true);
  });

  it('triage takes a tag and positive issue numbers, and writes nothing when one is malformed', () => {
    writeState({});
    const r = runScript(['triage', TAG, 'seven']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('ISSUE must be a positive issue number');
    expect(JSON.parse(readFileSync(statePathOf(TAG), 'utf8')).triaged_issues).toEqual([]);
  });
});

describe('release-watch SKILL.md', () => {
  const skill = readFileSync(join(import.meta.dirname, '..', '..', 'skills', 'release-watch', 'SKILL.md'), 'utf8');
  const bashBlocks = [...skill.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);

  // Each bash call runs in a fresh shell, so a block that runs the script must set $H itself.
  it('starts every bash block that runs the script with the locator line', () => {
    const calls = bashBlocks.filter((block) => block.includes('node "$H/scripts/release-watch.mjs"'));
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const block of calls) expect(block).toContain('for H in');
  });

  // Probes are optional: the sweep block runs without them, and --probe-json is added only when the user gave one. Probes are never stored in the state.
  it('documents the bare sweep block, --probe-json as an optional sweep argument, and no probe on start', () => {
    expect(skill).toContain('node "$H/scripts/release-watch.mjs" sweep v1.2.3');
    expect(skill).toContain('sweep [--probe-json ARGV]... TAG');
    expect(skill).not.toMatch(/start --repo[^|\n]*--probe-json/);
  });

  // A probe runs in a fresh temporary directory, so a relative script path never resolves there.
  it('documents a probe example whose script path is absolute', () => {
    const example = /for example `(\[[^`]*\])`/.exec(skill)?.[1];
    expect(example).toBeDefined();
    const argv = JSON.parse(example!) as string[];
    expect(argv[1].startsWith('/')).toBe(true);
  });
});

describe('probeNpm Windows shell mode', () => {
  it('runs both registry lookups through a shell and accepts the published latest version', async () => {
    const calls: Array<{ file: string; args: string[]; options: { shell?: boolean } }> = [];
    const execute = async (file: string, args: string[], options: { shell?: boolean }) => {
      calls.push({ file, args, options });
      if (args.includes('dist-tags')) return JSON.stringify({ latest: '1.2.3' });
      return JSON.stringify({ version: '1.2.3', 'dist.integrity': 'sha512-example' });
    };

    const result = await probeNpm({ package: 'example-pkg', version: '1.2.3' }, { platform: 'win32', execute });

    expect(result).toMatchObject({ name: 'npm', status: 'ok' });
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.file === 'npm' && call.options.shell === true)).toBe(true);
  });

  it.each([
    {
      lookup: 'version',
      failOn: (args: string[]) => !args.includes('dist-tags'),
      error: Object.assign(new Error('npm ERR! code E404'), { stderr: 'npm ERR! code E404' }),
      status: 'pending',
      evidence: 'is not visible (E404: not in the registry yet)',
    },
    {
      lookup: 'dist-tags',
      failOn: (args: string[]) => args.includes('dist-tags'),
      error: Object.assign(new Error('getaddrinfo ENOTFOUND registry.npmjs.org'), { stderr: 'npm ERR! code ENOTFOUND' }),
      status: 'unavailable',
      evidence: 'dist-tags of example-pkg are not visible',
    },
  ])('classifies a failed Windows $lookup registry lookup with shell enabled', async ({ failOn, error, status, evidence }) => {
    const calls: Array<{ file: string; args: string[]; options: { shell?: boolean } }> = [];
    const execute = async (file: string, args: string[], options: { shell?: boolean }) => {
      calls.push({ file, args, options });
      if (failOn(args)) throw error;
      return JSON.stringify({ version: '1.2.3', 'dist.integrity': 'sha512-example' });
    };

    const result = await probeNpm({ package: 'example-pkg', version: '1.2.3' }, { platform: 'win32', execute });

    expect(result).toMatchObject({ name: 'npm', status });
    expect(result.evidence).toContain(evidence);
    expect(calls.every((call) => call.file === 'npm' && call.options.shell === true)).toBe(true);
  });
});

describe('multirepo-paths gate', () => {
  it('finds no raw .omc construction in release-watch.mjs', () => {
    const dir = join(import.meta.dirname, '..', '..', 'skills', 'release-watch', 'scripts');
    const r = spawnSync(process.execPath, [GATE, '--root', dir], { encoding: 'utf8', timeout: 120_000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });
});
