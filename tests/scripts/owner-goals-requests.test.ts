import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const LEDGER = join(REPO, 'skills', 'owner-goals', 'scripts', 'request-ledger.mjs');
const DAY = 86_400_000;

let root: string;
let claudeDir: string;
let project: string;
let repoA: string;
let repoB: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'owner-requests-'));
  claudeDir = join(root, 'claude');
  project = join(root, 'project');
  repoA = join(root, 'repo-a');
  repoB = join(root, 'repo-b');
  mkdirSync(project, { recursive: true });
  for (const repo of [repoA, repoB]) {
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface SessionSpec {
  id: string;
  cwd: string;
  daysAgo: number;
  text: string;
}

// Writes one Claude transcript per session, each with one owner prompt from the CLI.
function writeSessions(specs: SessionSpec[]): void {
  for (const spec of specs) {
    const file = join(claudeDir, 'projects', spec.id, `${spec.id}.jsonl`);
    mkdirSync(join(claudeDir, 'projects', spec.id), { recursive: true });
    const stamp = new Date(Date.now() - spec.daysAgo * DAY).toISOString();
    writeFileSync(
      file,
      JSON.stringify({
        type: 'user',
        timestamp: stamp,
        sessionId: spec.id,
        cwd: spec.cwd,
        entrypoint: 'cli',
        origin: { kind: 'human' },
        isSidechain: false,
        message: { role: 'user', content: spec.text },
      }) + '\n',
    );
  }
}

const SESSIONS: SessionSpec[] = [
  { id: 's1', cwd: 'A', daysAgo: 3, text: 'Build the request cards for My Work' },
  { id: 's2', cwd: 'A', daysAgo: 2, text: 'Continue the request cards and add the title input' },
  { id: 's3', cwd: 'B', daysAgo: 1, text: 'Rewrite the pricing page copy for the launch' },
];

function sessionsIn(repoKey: { A: string; B: string }): SessionSpec[] {
  return SESSIONS.map((spec) => ({ ...spec, cwd: spec.cwd === 'A' ? repoKey.A : repoKey.B }));
}

function setup(): { A: string; B: string } {
  const repos = { A: realpathSync(repoA), B: realpathSync(repoB) };
  writeSessions(sessionsIn(repos));
  return repos;
}

const TOKEN = `ghp_${'a'.repeat(36)}`;

function run(args: string[], input?: unknown, allowFailure = false, cwd = project): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [LEDGER, ...args], {
      cwd,
      encoding: 'utf-8',
      input: input === undefined ? undefined : typeof input === 'string' ? input : JSON.stringify(input),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CLAUDE_CONFIG_DIR: claudeDir },
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    if (!allowFailure) throw err;
    return { status: e.status ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const ledgerPath = (): string => join(project, '.omc', 'owner-goals', 'requests.json');

function firstRequestId(): string {
  const ledger = JSON.parse(readFileSync(ledgerPath(), 'utf-8')) as { requests: Array<{ id: string }> };
  return ledger.requests[0]?.id ?? '';
}

describe('owner-goals request ledger: Windows hardening', () => {
  it('hardens the executable search on Windows when the script loads, before it spawns git or gh', () => {
    const probe = `Object.defineProperty(process, 'platform', { value: 'win32' }); import(${JSON.stringify(pathToFileURL(LEDGER).href)}).then(() => process.stdout.write(String(process.env.NoDefaultCurrentDirectoryInExePath)));`;

    expect(execFileSync(process.execPath, ['-e', probe], { encoding: 'utf-8' })).toBe('1');
  });
});

describe('owner-goals request ledger: grouping', () => {
  it('returns the undecided sessions of one root, earliest first, and counts the others as remaining', () => {
    const repos = setup();

    const batch = JSON.parse(run(['grouping-input', '--days', '14']).stdout) as {
      root: string;
      sessions: Array<{ session: string }>;
      remaining: number;
    };

    expect(batch.root).toBe(repos.A);
    expect(batch.sessions.map((item) => item.session)).toEqual(['s1', 's2']);
    expect(batch.remaining).toBe(1);
  });

  it('refuses a decision that joins sessions from different roots and records nothing', () => {
    setup();

    const mixed = run(
      ['apply', '-'],
      { decisions: [{ decision: 'new', sessions: ['s1', 's3'], title: 'Mixed roots' }] },
      true,
    );

    expect(mixed.status).toBe(1);
    expect(mixed.stderr).toContain('a decision cannot join sessions of different roots');
    expect(existsSync(ledgerPath())).toBe(false);
  });

  it('records each session decision once and refuses a second decision for it', () => {
    setup();
    const decision = {
      decisions: [
        { decision: 'new', sessions: ['s1', 's2'], title: 'Live request cards for My Work' },
        { decision: 'ignore', sessions: ['s3'], reason: 'Not a goal' },
      ],
    };
    expect(run(['apply', '-'], decision).status).toBe(0);
    const before = readFileSync(ledgerPath(), 'utf-8');

    const again = run(['apply', '-'], { decisions: [{ decision: 'ignore', sessions: ['s1'], reason: 'again' }] }, true);

    expect(again.status).toBe(1);
    expect(again.stderr).toContain('session s1 already has a decision');
    expect(readFileSync(ledgerPath(), 'utf-8')).toBe(before);
  });

  it('refuses continue into a request of another root and leaves the ledger unchanged', () => {
    setup();
    run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['s1'], title: 'Build the request cards' }] });
    const requestId = firstRequestId();
    const before = readFileSync(ledgerPath(), 'utf-8');

    const other = run(['apply', '-'], { decisions: [{ decision: 'continue', sessions: ['s3'], requestId }] }, true);

    expect(other.status).toBe(1);
    expect(other.stderr).toContain('continue cannot join a request of another root');
    expect(readFileSync(ledgerPath(), 'utf-8')).toBe(before);
  });

  it('keeps the store in the repository root when the script runs from a subdirectory', () => {
    const repos = setup();
    const subdir = join(repos.A, 'packages', 'app');
    mkdirSync(subdir, { recursive: true });

    run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['s1'], title: 'Build the request cards' }] }, false, subdir);

    expect(existsSync(join(repos.A, '.omc', 'owner-goals', 'requests.json'))).toBe(true);
    expect(existsSync(join(subdir, '.omc'))).toBe(false);
  });

  it('masks a secret in a session opening before it reaches the grouping output or the ledger', () => {
    const repos = setup();
    writeSessions([...sessionsIn(repos), { id: 's4', cwd: repos.A, daysAgo: 4, text: `Deploy with ${TOKEN} then run the release script.` }]);

    const grouping = run(['grouping-input', '--days', '14']).stdout;
    expect(grouping).toContain('s4');
    expect(grouping).not.toContain(TOKEN);

    run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['s4'] }] });
    expect(readFileSync(ledgerPath(), 'utf-8')).not.toContain(TOKEN);
  });
});

describe('owner-goals request ledger: progress and titles', () => {
  function openRequest(): string {
    setup();
    run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['s1', 's2'], title: 'Live request cards for My Work' }] });
    return firstRequestId();
  }

  it('refuses shipped at 90 percent, a summary over 280 characters and more than 12 milestones, each with its reason', () => {
    const id = openRequest();

    const shipped = run(['record-progress', '-'], { request: id, state: 'shipped', percent: 90, summary: 'Done' }, true);
    expect(shipped.status).toBe(1);
    expect(shipped.stderr).toContain('shipped is 100 percent, and 100 percent is shipped');
    const long = run(['record-progress', '-'], { request: id, state: 'in-progress', percent: 50, summary: 'x'.repeat(281) }, true);
    expect(long.status).toBe(1);
    expect(long.stderr).toContain('text is a string of at most 280 characters');
    const milestones = Array.from({ length: 13 }, (_, index) => `Milestone ${index}`);
    const many = run(['record-progress', '-'], { request: id, state: 'in-progress', percent: 50, summary: 'Thirteen milestones', milestones }, true);
    expect(many.status).toBe(1);
    expect(many.stderr).toContain('a list holds at most 12 items');
    const shown = JSON.parse(run(['show', id]).stdout) as { request: { progress?: unknown } };
    expect(shown.request.progress).toBeUndefined();
  });

  it('saves a valid progress record and shows it', () => {
    const id = openRequest();

    run(['record-progress', '-'], {
      request: id,
      state: 'shipped',
      percent: 100,
      summary: 'Request cards shipped to My Work.',
      narrative: 'Built in two sessions.',
      milestones: ['Cards rendered'],
      preferences: ['Keep the card layout'],
    });
    const shown = JSON.parse(run(['show', id]).stdout) as { request: { progress: { state: string; percent: number } } };

    expect(shown.request.progress).toMatchObject({ state: 'shipped', percent: 100 });
  });

  it('accepts a title of 5 to 7 words and refuses 4', () => {
    const id = openRequest();

    const short = run(['record-titles', '-'], { titles: [{ request: id, title: 'Four words only here' }] }, true);
    expect(short.status).toBe(1);
    expect(short.stderr).toContain('a title is 5 to 7 words');
    expect(run(['record-titles', '-'], { titles: [{ request: id, title: 'Live request cards for My Work' }] }).status).toBe(0);
  });

  it('shows the request with its sessions, the git log of its root and the evidence files', () => {
    const id = openRequest();

    const shown = JSON.parse(run(['show', id]).stdout) as {
      request: { id: string; sessions: unknown[] };
      commits: unknown;
      evidence: { verificationLedger: unknown; decisionTrails: unknown };
    };

    expect(shown.request.id).toBe(id);
    expect(shown.request.sessions).toHaveLength(2);
    expect(Array.isArray(shown.commits)).toBe(true);
    expect(shown.evidence).toHaveProperty('verificationLedger');
    expect(shown.evidence).toHaveProperty('decisionTrails');
  });

  it('refuses a focus id that owner-goals.json does not hold and records a known one', () => {
    const id = openRequest();
    mkdirSync(join(project, '.omc', 'owner-goals'), { recursive: true });
    writeFileSync(
      join(project, '.omc', 'owner-goals', 'owner-goals.json'),
      JSON.stringify({ focus_areas: [{ id: 'f-1', text: 'Work viewer' }], asks: [], rules: [] }),
    );

    const unknown = run(['record-focus', '-'], { focus: [{ request: id, focusId: 'f-9' }] }, true);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain('record-focus names a focus area that owner-goals.json does not hold');
    expect(run(['record-focus', '-'], { focus: [{ request: id, focusId: 'f-1' }] }).status).toBe(0);
  });

  it('writes the story as markdown and refuses one over 12000 characters', () => {
    openRequest();

    const long = run(['record-story', '-'], 'x'.repeat(12_001), true);
    expect(long.status).toBe(1);
    expect(long.stderr).toContain('the story is at most 12000 characters');
    run(['record-story', '-'], '## Chapter\n\nThe cards shipped.\n');

    expect(readFileSync(join(project, '.omc', 'owner-goals', 'story.md'), 'utf-8')).toContain('The cards shipped.');
  });
});
