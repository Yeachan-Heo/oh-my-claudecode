import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_DIR = join(REPO_ROOT, 'skills', 'pr-program');
const GH_FIELDS = 'number,title,state,isDraft,baseRefName,headRefOid,reviewDecision,statusCheckRollup,updatedAt,url';
const REPO = 'octo/app';
const NOW = new Date('2026-12-18T10:00:00Z');

async function load(file: string): Promise<any> {
  return import(pathToFileURL(join(SKILL_DIR, 'scripts', file)).href);
}

function ghRow(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number,
    title: `change ${number}`,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    headRefOid: 'a'.repeat(40),
    reviewDecision: 'APPROVED',
    statusCheckRollup: [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    updatedAt: '2026-12-17T10:00:00Z',
    url: `https://github.com/${REPO}/pull/${number}`,
    ...overrides,
  };
}

function fakeGh(rowsByRepo: Record<string, unknown[]>) {
  const calls: string[][] = [];
  const run = async (argv: string[]): Promise<string> => {
    calls.push(argv);
    // Like gh: --state filters on the server side and --limit caps the rows returned.
    const state = argv[argv.indexOf('--state') + 1];
    const limit = Number(argv[argv.indexOf('--limit') + 1]);
    const rows = (rowsByRepo[argv[argv.indexOf('--repo') + 1]] ?? []) as Array<{ state: string }>;
    return JSON.stringify(rows.filter((row) => state === 'all' || row.state.toLowerCase() === state).slice(0, limit));
  };
  return { run, calls };
}

describe('pr-program collect-snapshot', () => {
  it('runs gh pr list per repo with the documented fields and normalizes each row', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const gh = fakeGh({ [REPO]: [ghRow(7)] });

    const snapshot = await collect({ run: gh.run, repos: [REPO], now: NOW });

    expect(gh.calls).toEqual([['pr', 'list', '--repo', REPO, '--state', 'open', '--limit', '200', '--json', GH_FIELDS]]);
    expect(snapshot.rows).toEqual([
      {
        ref: `${REPO}#7`,
        repo: REPO,
        number: 7,
        url: `https://github.com/${REPO}/pull/7`,
        title: 'change 7',
        state: 'open',
        draft: false,
        target_branch: 'main',
        head_sha: 'a'.repeat(40),
        updated_at: '2026-12-17T10:00:00Z',
        checks: 'passed',
        review: 'approved',
        priority: 'unclassified',
      },
    ]);
    expect(snapshot.generated_at).toBe(NOW.toISOString());
  });

  it('maps merged state, failing checks, pending checks, and review decisions', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const gh = fakeGh({
      [REPO]: [
        ghRow(8, { state: 'MERGED', reviewDecision: '' }),
        ghRow(9, {
          statusCheckRollup: [
            { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' },
            { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
          ],
        }),
        ghRow(10, {
          reviewDecision: 'REVIEW_REQUIRED',
          statusCheckRollup: [{ __typename: 'StatusContext', state: 'PENDING' }],
        }),
      ],
    });

    const snapshot = await collect({ run: gh.run, repos: [REPO], states: ['open', 'merged'], now: NOW });
    const byNumber = Object.fromEntries(snapshot.rows.map((row: any) => [row.number, row]));

    expect(byNumber[8]).toMatchObject({ state: 'merged', review: 'unknown' });
    expect(byNumber[9]).toMatchObject({ checks: 'failed' });
    expect(byNumber[10]).toMatchObject({ checks: 'pending', review: 'pending' });
  });

  it('marks a repo incomplete only when gh returns as many rows as the limit', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const full = Array.from({ length: 200 }, (_, index) => ghRow(index + 1));
    const short = full.slice(0, 199);

    const atLimit = await collect({ run: fakeGh({ [REPO]: full }).run, repos: [REPO], limit: 200, now: NOW });
    const belowLimit = await collect({ run: fakeGh({ [REPO]: short }).run, repos: [REPO], limit: 200, now: NOW });

    expect(atLimit.result_completeness.complete).toBe(false);
    expect(belowLimit.result_completeness.complete).toBe(true);
  });

  it('takes priority from the caller map and leaves other changes unclassified', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const gh = fakeGh({ [REPO]: [ghRow(7), ghRow(8)] });

    const snapshot = await collect({
      run: gh.run,
      repos: [REPO],
      priorities: { [`${REPO}#7`]: 'P0', [`${REPO}#8`]: 'P9' },
      now: NOW,
    });

    expect(snapshot.rows.map((row: any) => [row.number, row.priority])).toEqual([
      [7, 'P0'],
      [8, 'unclassified'],
    ]);
  });

  it('filters rows by updated time after the completeness count', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const gh = fakeGh({
      [REPO]: [
        ghRow(7),
        ghRow(8, { state: 'MERGED' }),
        ghRow(9, { updatedAt: '2026-11-01T00:00:00Z' }),
      ],
    });

    const snapshot = await collect({
      run: gh.run,
      repos: [REPO],
      states: ['open'],
      since: '2026-12-01T00:00:00Z',
      limit: 200,
      now: NOW,
    });

    expect(snapshot.rows.map((row: any) => row.number)).toEqual([7]);
    expect(snapshot.result_completeness.complete).toBe(true);
    expect(snapshot.result_completeness.per_repo).toEqual([{ repo: REPO, state: 'open', fetched: 2, complete: true }]);
  });

  it('lists only the requested state, so a repository with many closed pull requests stays complete', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const closed = Array.from({ length: 250 }, (_, index) => ghRow(100 + index, { state: 'CLOSED' }));
    const gh = fakeGh({ [REPO]: [ghRow(7), ...closed] });

    const snapshot = await collect({ run: gh.run, repos: [REPO], states: ['open'], limit: 200, now: NOW });

    expect(gh.calls).toEqual([['pr', 'list', '--repo', REPO, '--state', 'open', '--limit', '200', '--json', GH_FIELDS]]);
    expect(snapshot.result_completeness).toEqual({
      complete: true,
      per_repo: [{ repo: REPO, state: 'open', fetched: 1, complete: true }],
    });
    expect(snapshot.rows.map((row: any) => row.number)).toEqual([7]);
  });

  it('makes one listing per requested state and reports completeness for each', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const gh = fakeGh({ [REPO]: [ghRow(7), ghRow(8, { state: 'MERGED' })] });

    const snapshot = await collect({ run: gh.run, repos: [REPO], states: ['open', 'merged'], now: NOW });

    expect(gh.calls.map((argv) => argv[argv.indexOf('--state') + 1])).toEqual(['merged', 'open']);
    expect(snapshot.result_completeness.per_repo).toEqual([
      { repo: REPO, state: 'merged', fetched: 1, complete: true },
      { repo: REPO, state: 'open', fetched: 1, complete: true },
    ]);
    expect(snapshot.rows.map((row: any) => row.number)).toEqual([7, 8]);
  });

  it('rejects an invalid repository name before calling gh', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const gh = fakeGh({});

    await expect(collect({ run: gh.run, repos: ['not a repo'], now: NOW })).rejects.toThrow('invalid repository');
    expect(gh.calls).toEqual([]);
  });
});

interface SnapshotFixture {
  schema_version: string;
  generated_at: string;
  fingerprint: string;
  result_completeness: { complete: boolean; per_repo: unknown[] };
  rows: Record<string, unknown>[];
}

function snapshotRow(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ref: `${REPO}#${number}`,
    repo: REPO,
    number,
    title: `change ${number}`,
    state: 'open',
    draft: false,
    target_branch: 'main',
    head_sha: 'b'.repeat(40),
    updated_at: '2026-12-17T10:00:00Z',
    checks: 'passed',
    review: 'approved',
    priority: 'P1',
    ...overrides,
  };
}

function snapshot(rows: Record<string, unknown>[], { complete = true, fingerprint = 'fp-1' } = {}): SnapshotFixture {
  return {
    schema_version: 'omc_pr_program_snapshot_v1',
    generated_at: '2026-12-18T10:00:00Z',
    fingerprint,
    result_completeness: { complete, per_repo: [] },
    rows,
  };
}

describe('pr-program diff-snapshot', () => {
  it('treats a change of updated_at alone as no material change', async () => {
    const { collect } = await load('collect-snapshot.mjs');
    const { diff } = await load('diff-snapshot.mjs');
    const before = await collect({ run: fakeGh({ [REPO]: [ghRow(7)] }).run, repos: [REPO], now: NOW });
    const after = await collect({
      run: fakeGh({ [REPO]: [ghRow(7, { updatedAt: '2026-12-18T09:00:00Z' })] }).run,
      repos: [REPO],
      now: new Date('2026-12-18T11:00:00Z'),
    });

    expect(diff(before, after).material).toEqual([]);
  });

  it('reports a changed head_sha as a changed row with that field', async () => {
    const { diff } = await load('diff-snapshot.mjs');
    const previous = snapshot([snapshotRow(7)]);
    const current = snapshot([snapshotRow(7, { head_sha: 'c'.repeat(40) })]);

    const delta = diff(previous, current);

    expect(delta.changed.map((item: any) => item.ref)).toEqual([`${REPO}#7`]);
    expect(delta.changed[0].fields).toEqual(['head_sha']);
    expect(delta.material).toEqual([`${REPO}#7`]);
    expect(delta.baselineAdvance).toBe(true);
  });

  it('keeps a row missing from an incomplete snapshot out of removed and blocks the baseline', async () => {
    const { diff } = await load('diff-snapshot.mjs');
    const previous = snapshot([snapshotRow(7), snapshotRow(9)]);
    const current = snapshot([snapshotRow(7)], { complete: false });

    const delta = diff(previous, current);

    expect(delta.removed).not.toContain(`${REPO}#9`);
    expect(delta.baselineAdvance).toBe(false);
  });

  it('counts a row missing from a complete snapshot as removed', async () => {
    const { diff } = await load('diff-snapshot.mjs');
    const previous = snapshot([snapshotRow(7), snapshotRow(9)]);
    const current = snapshot([snapshotRow(7)]);

    const delta = diff(previous, current);

    expect(delta.removed).toEqual([`${REPO}#9`]);
    expect(delta.material).toEqual([`${REPO}#9`]);
    expect(delta.baselineAdvance).toBe(true);
  });

  it('blocks the baseline and flags scopeChanged when the fingerprint differs', async () => {
    const { diff } = await load('diff-snapshot.mjs');
    const previous = snapshot([snapshotRow(7)], { fingerprint: 'fp-1' });
    const current = snapshot([snapshotRow(7)], { fingerprint: 'fp-2' });

    const delta = diff(previous, current);

    expect(delta.baselineAdvance).toBe(false);
    expect(delta.scopeChanged).toBe(true);
  });

  it('adds every row against an empty baseline and advances it when complete', async () => {
    const { diff } = await load('diff-snapshot.mjs');

    const delta = diff(null, snapshot([snapshotRow(7)]));

    expect(delta.added).toEqual([`${REPO}#7`]);
    expect(delta.baselineAdvance).toBe(true);
  });

  it('rejects a payload that is not a PR-program snapshot', async () => {
    const { diff } = await load('diff-snapshot.mjs');

    expect(() => diff(null, { result_completeness: { complete: true } })).toThrow('not a PR-program snapshot');
  });
});

describe('pr-program monitor-state', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function gitRoot(gitignore: string | null): string {
    const root = mkdtempSync(join(tmpdir(), 'omc-pr-program-'));
    roots.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    if (gitignore !== null) writeFileSync(join(root, '.gitignore'), gitignore);
    return root;
  }

  // OMC_STATE_DIR and CLAUDE_PLUGIN_ROOT are cleared so the host environment cannot change where state goes.
  function runMonitor(root: string, current: string, extra: string[] = [], env: Record<string, string> = {}) {
    return spawnSync(
      process.execPath,
      [join(SKILL_DIR, 'scripts', 'monitor-state.mjs'), '--root', root, '--id', 'demo', '--current', current, ...extra],
      { encoding: 'utf8', env: { ...process.env, OMC_STATE_DIR: '', CLAUDE_PLUGIN_ROOT: '', ...env } },
    );
  }

  it('refuses to write program state when git does not ignore it', async () => {
    const { recordRun } = await load('monitor-state.mjs');
    const root = gitRoot(null);

    await expect(recordRun({ root, id: 'demo', current: snapshot([snapshotRow(7)]), now: NOW })).rejects.toThrow('not_ignored');
    expect(existsSync(join(root, '.omc'))).toBe(false);
  });

  it('writes program state under OMC_STATE_DIR when that directory is outside every git repository', () => {
    const root = gitRoot(null);
    const stateHome = mkdtempSync(join(tmpdir(), 'omc-pr-program-state-'));
    roots.push(stateHome);
    const current = join(root, 'current.json');
    writeFileSync(current, JSON.stringify(snapshot([snapshotRow(7)])));

    const result = runMonitor(root, current, [], { OMC_STATE_DIR: stateHome });

    expect(result.status).toBe(0);
    const [omcRoot] = readdirSync(stateHome);
    expect(existsSync(join(stateHome, omcRoot, 'state', 'pr-program', 'demo', 'monitor.json'))).toBe(true);
  });

  it('writes program state under ~/.omc when the --root directory is not in a git repository', () => {
    const home = mkdtempSync(join(tmpdir(), 'omc-pr-program-home-'));
    roots.push(home);
    const plain = mkdtempSync(join(tmpdir(), 'omc-pr-program-plain-'));
    roots.push(plain);
    const current = join(plain, 'current.json');
    writeFileSync(current, JSON.stringify(snapshot([snapshotRow(7)])));

    const result = runMonitor(plain, current, [], { HOME: home, USERPROFILE: home });

    expect(result.status).toBe(0);
    expect(existsSync(join(home, '.omc', 'state', 'pr-program', 'demo', 'monitor.json'))).toBe(true);
  });

  it('writes under OMC_STATE_DIR inside a repository that ignores the state directory', () => {
    const root = gitRoot('omc-state/\n');
    const current = join(root, 'current.json');
    writeFileSync(current, JSON.stringify(snapshot([snapshotRow(7)])));

    const result = runMonitor(root, current, [], { OMC_STATE_DIR: join(root, 'omc-state') });

    expect(result.status).toBe(0);
    const [omcRoot] = readdirSync(join(root, 'omc-state'));
    expect(existsSync(join(root, 'omc-state', omcRoot, 'state', 'pr-program', 'demo', 'monitor.json'))).toBe(true);
  });

  it('still refuses program state under OMC_STATE_DIR inside a repository that does not ignore it', () => {
    const root = gitRoot(null);
    const current = join(root, 'current.json');
    writeFileSync(current, JSON.stringify(snapshot([snapshotRow(7)])));

    const result = runMonitor(root, current, [], { OMC_STATE_DIR: join(root, 'omc-state') });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('not_ignored');
    expect(result.stderr).toContain(join(root, 'omc-state'));
    expect(existsSync(join(root, 'omc-state'))).toBe(false);
  });

  it('prints the state directory that the run writes to', () => {
    const root = gitRoot('.omc/\n');
    const sub = join(root, 'packages', 'app');
    mkdirSync(sub, { recursive: true });

    const result = spawnSync(
      process.execPath,
      [join(SKILL_DIR, 'scripts', 'monitor-state.mjs'), '--root', sub, '--id', 'demo', '--print-state-dir'],
      { encoding: 'utf8' },
    );

    expect(result.status).toBe(0);
    // git reports the realpath of the top level, which differs from tmpdir() on macOS.
    expect(result.stdout).toBe(`${join(realpathSync(root), '.omc', 'state', 'pr-program', 'demo')}\n`);
    expect(existsSync(join(root, '.omc'))).toBe(false);
  });

  it('keeps program state under the .omc root of the git repository, not under the --root directory', () => {
    const root = gitRoot('.omc/\n');
    const sub = join(root, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    const current = join(root, 'current.json');
    writeFileSync(current, JSON.stringify(snapshot([snapshotRow(7)])));

    const result = runMonitor(sub, current);

    expect(result.status).toBe(0);
    expect(existsSync(join(root, '.omc', 'state', 'pr-program', 'demo', 'monitor.json'))).toBe(true);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('counts quiet runs in monitor.json and prints nothing for them', () => {
    const root = gitRoot('.omc/\n');
    const current = join(root, 'current.json');
    writeFileSync(current, JSON.stringify(snapshot([snapshotRow(7)])));

    const first = runMonitor(root, current);
    const second = runMonitor(root, current);
    const third = runMonitor(root, current);

    expect(first.status).toBe(0);
    expect(first.stdout).toContain('"added"');
    expect(second.stdout).toBe('');
    expect(third.stdout).toBe('');
    const monitor = JSON.parse(readFileSync(join(root, '.omc', 'state', 'pr-program', 'demo', 'monitor.json'), 'utf8'));
    expect(monitor).toMatchObject({ consecutive_no_change: 2, material_change: false });
  });

  it('reports a scope change without advancing the baseline until it is reset', () => {
    const root = gitRoot('.omc/\n');
    const current = join(root, 'current.json');
    const baseline = join(root, '.omc', 'state', 'pr-program', 'demo', 'baseline.json');
    writeFileSync(current, JSON.stringify(snapshot([snapshotRow(7)], { fingerprint: 'fp-1' })));
    runMonitor(root, current);
    writeFileSync(current, JSON.stringify(snapshot([snapshotRow(7)], { fingerprint: 'fp-2' })));

    const changed = runMonitor(root, current);

    expect(changed.stdout).toContain('"scopeChanged": true');
    expect(JSON.parse(readFileSync(baseline, 'utf8')).fingerprint).toBe('fp-1');

    const reset = runMonitor(root, current, ['--reset-baseline']);
    expect(reset.stdout).toContain('"added"');
    expect(JSON.parse(readFileSync(baseline, 'utf8')).fingerprint).toBe('fp-2');
  });

  it('parses loop intervals and rejects unknown units', async () => {
    const { parseInterval } = await load('monitor-state.mjs');

    expect(parseInterval('30m')).toBe(30 * 60_000);
    expect(() => parseInterval('30w')).toThrow('invalid interval');
  });
});

describe('pr-program skill text', () => {
  const skillText = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');

  it('prints a /loop prompt that re-reads the installed SKILL.md', () => {
    expect(skillText).toContain('<skill>/SKILL.md');
    expect(skillText).toContain('/loop');
  });

  it('uses ${CLAUDE_SKILL_DIR} only in the locate line', () => {
    const hits = skillText.split('\n').filter((line) => line.includes('${CLAUDE_SKILL_DIR}'));
    expect(hits).toHaveLength(1);
    expect(hits[0]).toContain('for H in "${CLAUDE_SKILL_DIR}"');
  });

  it('runs its documented commands when the host leaves ${CLAUDE_SKILL_DIR} unsubstituted', () => {
    const locate = skillText.match(/```bash\n\s*(for H in [^\n]*)\n\s*```/)?.[1];
    expect(locate).toBeDefined();
    const root = mkdtempSync(join(tmpdir(), 'omc-pr-program-skill-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: root });
      writeFileSync(join(root, '.gitignore'), '.omc/\n');
      const env: NodeJS.ProcessEnv = { ...process.env, OMC_PLUGIN_ROOT: REPO_ROOT, OMC_STATE_DIR: '' };
      delete env.CLAUDE_SKILL_DIR;
      delete env.CLAUDE_PLUGIN_ROOT;
      const script = `${locate}\n${JSON.stringify(process.execPath)} "$H/scripts/monitor-state.mjs" --root ${JSON.stringify(root)} --id demo --print-state-dir\n`;

      const result = spawnSync('bash', ['-c', script], { encoding: 'utf8', env });

      expect(result.status).toBe(0);
      expect(result.stdout).toBe(`${SKILL_DIR}\n${join(realpathSync(root), '.omc', 'state', 'pr-program', 'demo')}\n`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('is manual-only', () => {
    expect(skillText).toMatch(/^disable-model-invocation: true$/m);
  });
});
