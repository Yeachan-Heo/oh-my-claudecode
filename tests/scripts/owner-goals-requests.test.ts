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
    expect(shown.commits).toEqual([]);
    expect(shown.evidence).toEqual({ verificationLedger: null, decisionTrails: [] });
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

describe('owner-goals request ledger: decisions across windows, roots and records', () => {
  const git = (cwd: string, args: string[]): string =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf-8' });

  // One Claude transcript of one session; each text is a user prompt, a minute apart, starting `daysAgo` days back.
  function transcriptOf(id: string, cwd: string, daysAgo: number, texts: string[]): void {
    mkdirSync(join(claudeDir, 'projects', id), { recursive: true });
    const lines = texts.map((text, index) =>
      JSON.stringify({
        type: 'user',
        timestamp: new Date(Date.now() - daysAgo * DAY + index * 60_000).toISOString(),
        sessionId: id,
        cwd,
        entrypoint: 'cli',
        origin: { kind: 'human' },
        isSidechain: false,
        message: { role: 'user', content: text },
      }),
    );
    writeFileSync(join(claudeDir, 'projects', id, `${id}.jsonl`), `${lines.join('\n')}\n`);
  }

  it('groups the root with the most undecided sessions, even when a session of another root is older', () => {
    const repos = setup();
    transcriptOf('b0', repos.B, 9, ['Oldest prompt in repo B about the pricing page']);
    transcriptOf('a0', repos.A, 7, ['Another prompt for the request cards in repo A']);

    const batch = JSON.parse(run(['grouping-input', '--days', '14']).stdout) as {
      root: string;
      sessions: Array<{ session: string }>;
      remaining: number;
    };

    expect(batch.root).toBe(repos.A);
    expect(batch.sessions.map((item) => item.session)).toEqual(['a0', 's1', 's2']);
    expect(batch.remaining).toBe(2);
  });

  it('keeps the window of the last grouping-input as a fixed bound, so apply decides only the sessions that batch listed', () => {
    setup();
    run(['grouping-input', '--days', '14']);
    const file = ledgerPath();
    const ledger = JSON.parse(readFileSync(file, 'utf-8')) as { grouping: { lower: number } };
    expect(Math.abs(ledger.grouping.lower - (Date.now() - 14 * DAY))).toBeLessThan(60_000);
    // The window has moved past s1, which is three days old, since the batch: the stored bound no longer holds it.
    ledger.grouping.lower = Date.now() - 2 * DAY;
    writeFileSync(file, JSON.stringify(ledger));

    const refused = run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['s1'], title: 'Build the request cards' }] }, true);

    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('is not an undecided session of the window');
  });

  it('leaves the decided sessions out of the next batch', () => {
    setup();
    run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['s1', 's2'], title: 'Live request cards for My Work' }] });

    const next = JSON.parse(run(['grouping-input', '--days', '14']).stdout) as {
      sessions: Array<{ session: string }>;
      remaining: number;
    };

    expect(next.sessions.map((item) => item.session)).toEqual(['s3']);
    expect(next.remaining).toBe(0);
  });

  it('continues a request of the same root and records the decision on the request', () => {
    setup();
    run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['s1'], title: 'Build the request cards' }] });
    const requestId = firstRequestId();

    run(['apply', '-'], { decisions: [{ decision: 'continue', sessions: ['s2'], requestId }] });

    const ledger = JSON.parse(readFileSync(ledgerPath(), 'utf-8')) as {
      requests: Array<{ id: string; sessions: Array<{ session: string }> }>;
      decisions: Record<string, { decision: string; requestId: string | null }>;
    };
    expect(ledger.requests.find((item) => item.id === requestId)?.sessions.map((item) => item.session)).toEqual(['s1', 's2']);
    expect(ledger.decisions.s2).toMatchObject({ decision: 'continue', requestId });
  });

  it('refuses continue between sessions that have no project root and records nothing', () => {
    const looseA = join(root, 'loose-a');
    const looseB = join(root, 'loose-b');
    mkdirSync(looseA);
    mkdirSync(looseB);
    transcriptOf('l1', looseA, 2, ['Loose session one about the request cards']);
    transcriptOf('l2', looseB, 1, ['Loose session two about the request cards']);
    run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['l1'], title: 'Loose request cards one' }] });
    const requestId = firstRequestId();
    const before = readFileSync(ledgerPath(), 'utf-8');

    const joined = run(['apply', '-'], { decisions: [{ decision: 'continue', sessions: ['l2'], requestId }] }, true);

    expect(joined.status).toBe(1);
    expect(joined.stderr).toContain('continue needs sessions inside a project root');
    expect(readFileSync(ledgerPath(), 'utf-8')).toBe(before);
  });

  it('applies a decision on a session older than the default window that a longer grouping listed', () => {
    const repos = setup();
    transcriptOf('old1', repos.A, 40, ['Old request about the export of prompts']);

    const batch = JSON.parse(run(['grouping-input', '--days', '60']).stdout) as { sessions: Array<{ session: string }> };
    expect(batch.sessions.map((item) => item.session)).toContain('old1');

    expect(run(['apply', '-'], { decisions: [{ decision: 'ignore', sessions: ['old1'], reason: 'Older than the goals' }] }).status).toBe(0);
  });

  it('lists the existing requests of the chosen root in grouping-input', () => {
    const repos = setup();
    run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['s1'], title: 'Build the request cards' }] });
    const id = firstRequestId();

    const batch = JSON.parse(run(['grouping-input', '--days', '14']).stdout) as {
      root: string;
      requests: Array<{ id: string; title: string; titled: boolean; state: string | null }>;
    };

    expect(batch.root).toBe(repos.A);
    expect(batch.requests).toEqual([{ id, title: 'Build the request cards', titled: false, state: null }]);
  });

  it('keeps the root of a session whose worktree was removed', () => {
    const repos = setup();
    transcriptOf('gone', join(repos.A, '.worktrees', 'removed'), 1, ['Prompt from a worktree that was removed later']);

    const batch = JSON.parse(run(['grouping-input', '--days', '14']).stdout) as {
      sessions: Array<{ session: string; projectRoot: string | null }>;
    };

    expect(batch.sessions.find((item) => item.session === 'gone')?.projectRoot).toBe(repos.A);
  });

  it('opens the session with the owner prompt after a /clear command record', () => {
    const repos = setup();
    transcriptOf('clr', repos.A, 1, [
      '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>',
      'Build the request cards for My Work',
    ]);

    const batch = JSON.parse(run(['grouping-input', '--days', '14']).stdout) as { sessions: Array<{ session: string; opening: string }> };

    expect(batch.sessions.find((item) => item.session === 'clr')?.opening).toBe('Build the request cards for My Work');
  });

  it('leaves out a long prompt an agent wrote that opens as a role assignment, as the export does', () => {
    const repos = setup();
    transcriptOf('w1', repos.A, 1, [
      `You are the reviewer for the request cards. Read the diff of the branch, check each acceptance point against the code, and report the verdict with file and line for every finding. ${'Keep the report short. '.repeat(12)}`,
    ]);

    const batch = JSON.parse(run(['grouping-input', '--days', '14']).stdout) as { sessions: Array<{ session: string }> };

    expect(batch.sessions.map((item) => item.session)).toEqual(['s1', 's2']);
  });

  it('refuses --days on apply, which takes the decisions of any grouping window', () => {
    setup();

    const refused = run(['apply', '-', '--days', '30'], { decisions: [] }, true);

    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('--days goes with grouping-input only');
  });

  it('drops a request from title-input once it has a title', () => {
    setup();
    run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['s1', 's2'], title: 'Live request cards for My Work' }] });
    const id = firstRequestId();
    expect(JSON.parse(run(['title-input']).stdout)).toMatchObject({ requests: [{ id }] });

    run(['record-titles', '-'], { titles: [{ request: id, title: 'Live request cards for My Work' }] });

    expect(JSON.parse(run(['title-input']).stdout)).toEqual({ requests: [] });
  });

  it('keeps the store out of git status after a decision in a fresh repository', () => {
    const repos = setup();

    run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['s1'], title: 'Build the request cards' }] }, false, repos.A);

    expect(existsSync(join(repos.A, '.omc', 'owner-goals', 'requests.json'))).toBe(true);
    expect(git(repos.A, ['status', '--porcelain'])).toBe('');
  });

  it('reads the commits of every worktree branch and the evidence files written by the producers', async () => {
    const repos = setup();
    git(repos.A, ['commit', '-q', '--allow-empty', '-m', 'Start the request cards']);
    const tree = join(root, 'repo-a-cards');
    git(repos.A, ['worktree', 'add', '-q', '-b', 'feature/cards', tree]);
    git(tree, ['commit', '-q', '--allow-empty', '-m', 'Ship the request cards on the branch']);
    const paths = (await import(pathToFileURL(join(REPO, 'dist', 'lib', 'worktree-paths.js')).href)) as {
      getOmcRoot: (worktreeRoot?: string) => string;
      getProjectIdentifier: (worktreeRoot?: string, env?: NodeJS.ProcessEnv) => string;
    };
    const ledgerDir = join(paths.getOmcRoot(repos.A), paths.getProjectIdentifier(repos.A), 'state');
    const trailDir = join(paths.getOmcRoot(repos.A), paths.getProjectIdentifier(repos.A, { ...process.env, OMC_DISABLE_MULTIREPO: '1' }), 'state');
    mkdirSync(ledgerDir, { recursive: true });
    mkdirSync(trailDir, { recursive: true });
    writeFileSync(join(ledgerDir, 'verification-ledger.tsv'), 'ts\tkind\tref\tsha\tverdict\tevidence\tverifier\n2026-12-21T10:00:00Z\ttest\t\t\tpassed\tvitest green on the cards\t\n');
    writeFileSync(join(trailDir, 'decision-trail-cards.tsv'), 'ts\ttask\tdecision\trejected\tevidence\n2026-12-21T10:01:00Z\tcards\tkeep the cards\tnone\towner asked\n');
    const treeLedgerDir = join(paths.getOmcRoot(tree), paths.getProjectIdentifier(tree), 'state');
    mkdirSync(treeLedgerDir, { recursive: true });
    writeFileSync(join(treeLedgerDir, 'verification-ledger.tsv'), 'ts\tkind\tref\tsha\tverdict\tevidence\tverifier\n2026-12-21T11:00:00Z\ttest\t\t\tpassed\tvitest green in the worktree\t\n');
    run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['s1'], title: 'Build the request cards' }] });
    const id = firstRequestId();

    const shown = JSON.parse(run(['show', id]).stdout) as {
      commits: string[];
      evidence: { verificationLedger: Array<{ file: string; lines: string[] | null }> | null; decisionTrails: Array<{ file: string; lines: string[] | null }> };
    };

    expect(shown.commits.join('\n')).toContain('Ship the request cards on the branch');
    expect(shown.commits.join('\n')).toContain('Start the request cards');
    expect(shown.evidence.verificationLedger).toHaveLength(2);
    expect(JSON.stringify(shown.evidence.verificationLedger)).toContain('vitest green on the cards');
    expect(JSON.stringify(shown.evidence.verificationLedger)).toContain('vitest green in the worktree');
    expect(shown.evidence.decisionTrails).toEqual([expect.objectContaining({ file: 'decision-trail-cards.tsv' })]);
  });

  it('counts only the commits of HEAD and the local branches, not remote-tracking refs', () => {
    const repos = setup();
    git(repos.A, ['commit', '-q', '--allow-empty', '-m', 'Start the request cards']);
    const remote = git(repos.A, ['commit-tree', 'HEAD^{tree}', '-m', 'Remote only work on the cards']).trim();
    git(repos.A, ['update-ref', 'refs/remotes/origin/cards', remote]);
    run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['s1'], title: 'Build the request cards' }] });

    const shown = JSON.parse(run(['show', firstRequestId()]).stdout) as { commits: string[] };

    expect(JSON.stringify(shown.commits)).toContain('Start the request cards');
    expect(JSON.stringify(shown.commits)).not.toContain('Remote only work on the cards');
  });

  it('leaves out a long prompt that an agent wrote in a subagent transcript', () => {
    const repos = setup();
    const prompt = `Please compare the store with the cached copies and name every file that only one side holds. ${'Keep both copies. '.repeat(8)}`;
    writeSessions([{ id: 'sub-owner', cwd: repos.A, daysAgo: 3, text: prompt }]);
    const subagents = join(claudeDir, 'projects', 'sub-owner', 'sub-owner', 'subagents');
    mkdirSync(subagents, { recursive: true });
    writeFileSync(
      join(subagents, 'agent-1.jsonl'),
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(Date.now() - 4 * DAY).toISOString(),
        sessionId: 'sub-owner',
        cwd: repos.A,
        isSidechain: true,
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 't-1', name: 'Bash', input: { command: `echo ${prompt}` } }] },
      }) + '\n',
    );

    const batch = JSON.parse(run(['grouping-input', '--days', '14']).stdout) as { sessions: Array<{ session: string }> };

    expect(batch.sessions.map((item) => item.session)).not.toContain('sub-owner');
  });

  it('accepts a decision on a session that grouping-input showed, though an agent wrote its prompt long before', () => {
    const repos = setup();
    const prompt = `Please list the cached copies that have no matching file in the store and ask before any deletion. ${'Keep the log. '.repeat(8)}`;
    mkdirSync(join(claudeDir, 'projects', 'late'), { recursive: true });
    writeFileSync(
      join(claudeDir, 'projects', 'late', 'late.jsonl'),
      [
        { type: 'user', timestamp: new Date(Date.now() - 5 * DAY).toISOString(), sessionId: 'late', cwd: repos.A, entrypoint: 'cli', origin: { kind: 'human' }, isSidechain: false, message: { role: 'user', content: prompt } },
        { type: 'assistant', timestamp: new Date(Date.now() - 30 * DAY).toISOString(), sessionId: 'late', cwd: repos.A, isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: `Earlier I wrote: ${prompt}` }] } },
      ].map((record) => JSON.stringify(record)).join('\n') + '\n',
    );

    const batch = JSON.parse(run(['grouping-input', '--days', '14']).stdout) as { sessions: Array<{ session: string }> };
    expect(batch.sessions.map((item) => item.session)).toContain('late');

    run(['apply', '-'], { decisions: [{ decision: 'new', sessions: ['late'], title: 'Check the cached copies' }] });

    expect(JSON.parse(run(['title-input']).stdout)).toMatchObject({ requests: [expect.objectContaining({ title: 'Check the cached copies' })] });
  });
});
