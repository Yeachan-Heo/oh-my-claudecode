import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { userInfo, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REVISIONS = fileURLToPath(new URL('../../skills/design-lineage/revisions.mjs', import.meta.url));
const ISSUES = fileURLToPath(new URL('../../skills/issues/issues.mjs', import.meta.url));
const SESSION_START = fileURLToPath(new URL('../../scripts/session-start.mjs', import.meta.url));

let dir: string;
let home: string;
let repo: string;

function git(cwd: string, args: string[]): void {
  const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
}

function runScript(script: string, args: string[], cwd = repo) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd,
    encoding: 'utf-8',
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, NODE_NO_WARNINGS: '1' },
    timeout: 20000,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

// A repository on branch feature/auth with one commit, so `git rev-parse --abbrev-ref HEAD` names the branch.
function initBranchRepo(): void {
  git(repo, ['init', '-q']);
  git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init']);
  git(repo, ['checkout', '-q', '-b', 'feature/auth']);
}

function designsDir(): string {
  return join(repo, '.omc', 'designs');
}

function userSlug(): string {
  try {
    return userInfo().username.replace(/[^A-Za-z0-9_-]/g, '-') || 'user';
  } catch {
    return 'user';
  }
}

// Writes a revision by hand, for the corruption and limit cases; the frontmatter follows the format `new` writes.
function writeDesign(name: string, fields: { branch: string; created: string; supersedes?: string }): void {
  mkdirSync(designsDir(), { recursive: true });
  const lines = [
    '---',
    `branch: ${JSON.stringify(fields.branch)}`,
    `user: ${JSON.stringify(userSlug())}`,
    `created: ${JSON.stringify(fields.created)}`,
  ];
  if (fields.supersedes !== undefined) lines.push(`supersedes: ${JSON.stringify(fields.supersedes)}`);
  lines.push('---', '', '# Design', '');
  writeFileSync(join(designsDir(), name), lines.join('\n'));
}

function today(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
}

function issuesFile(): string {
  return join(repo, '.omc', 'ISSUES.md');
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-project-registers-'));
  home = join(dir, 'home');
  repo = join(dir, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

describe('design revisions (design-lineage)', () => {
  it('writes dated revisions on the branch and links each one to the previous revision', () => {
    initBranchRepo();
    const first = runScript(REVISIONS, ['new', '--title', 'Auth design']);
    const second = runScript(REVISIONS, ['new', '--title', 'Auth design v2']);
    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);

    const firstName = basename(first.stdout.trim());
    const secondName = basename(second.stdout.trim());
    expect(firstName).toMatch(/^.+-feature-auth-design-\d{8}-\d{6}(-\d+)?\.md$/);
    expect(secondName).toMatch(/^.+-feature-auth-design-\d{8}-\d{6}(-\d+)?\.md$/);
    expect(secondName).not.toBe(firstName);
    expect(readFileSync(join(designsDir(), secondName), 'utf-8')).toContain(`supersedes: ${JSON.stringify(firstName)}`);

    const chain = runScript(REVISIONS, ['chain', secondName]);
    expect(chain.status, chain.stderr).toBe(0);
    const lines = chain.stdout.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(firstName);
    expect(lines[1]).toBe(secondName);
  });

  it('names the branch no-branch when the repository has no commit', () => {
    git(repo, ['init', '-q']);
    const created = runScript(REVISIONS, ['new', '--title', 'Unborn']);
    expect(created.status, created.stderr).toBe(0);
    expect(basename(created.stdout.trim())).toMatch(/-no-branch-design-\d{8}-\d{6}(-\d+)?\.md$/);
  });

  it('reports a revision that supersedes itself as a cycle', () => {
    initBranchRepo();
    writeDesign('user-feature-auth-design-20260101-000001.md', {
      branch: 'feature/auth',
      created: '2026-01-01T00:00:01',
      supersedes: 'user-feature-auth-design-20260101-000001.md',
    });
    const result = runScript(REVISIONS, ['check']);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('cycle');
  });

  it('reports a supersedes target on another branch', () => {
    initBranchRepo();
    writeDesign('user-other-design-20260101-000001.md', { branch: 'other', created: '2026-01-01T00:00:01' });
    writeDesign('user-feature-auth-design-20260101-000002.md', {
      branch: 'feature/auth',
      created: '2026-01-01T00:00:02',
      supersedes: 'user-other-design-20260101-000001.md',
    });
    const result = runScript(REVISIONS, ['check']);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('different branches');
  });

  it('reports a supersedes target that does not exist as missing', () => {
    initBranchRepo();
    writeDesign('user-feature-auth-design-20260101-000002.md', {
      branch: 'feature/auth',
      created: '2026-01-01T00:00:02',
      supersedes: 'user-feature-auth-design-20260101-000001.md',
    });
    const result = runScript(REVISIONS, ['check']);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('missing');
  });

  it('lists at most 50 revisions and says how many were left out', () => {
    initBranchRepo();
    for (let index = 1; index <= 51; index += 1) {
      const suffix = String(index).padStart(2, '0');
      writeDesign(`user-feature-auth-design-20260101-0000${suffix}.md`, {
        branch: 'feature/auth',
        created: `2026-01-01T00:00:${suffix}`,
      });
    }
    const result = runScript(REVISIONS, ['list']);
    expect(result.status, result.stderr).toBe(0);
    const listed = result.stdout.trim().split('\n').filter((line) => line.includes('-feature-auth-design-'));
    expect(listed).toHaveLength(50);
    expect(result.stdout).toMatch(/1 older revision not shown/);
  });
});

describe('issue register (issues)', () => {
  it('adds issues with sequential ids for the day', () => {
    initBranchRepo();
    const first = runScript(ISSUES, ['add', '--severity', 'high', '--category', 'integration', '--desc', 'Auth not working']);
    const second = runScript(ISSUES, ['add', '--severity', 'low', '--category', 'docs', '--desc', 'Typo in README']);
    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);

    const text = readFileSync(issuesFile(), 'utf-8');
    expect(text).toContain(`| ISS-${today()}-001 |`);
    expect(text).toContain(`| ISS-${today()}-002 |`);
    expect(text).toContain('Auth not working');
  });

  it('ends list with a pattern line when three open issues share a category', () => {
    initBranchRepo();
    for (const desc of ['First', 'Second', 'Third']) {
      const added = runScript(ISSUES, ['add', '--severity', 'medium', '--category', 'integration', '--desc', desc]);
      expect(added.status, added.stderr).toBe(0);
    }
    const result = runScript(ISSUES, ['list']);
    expect(result.status, result.stderr).toBe(0);
    const lines = result.stdout.trim().split('\n');
    expect(lines[lines.length - 1]).toBe('Pattern detected: 3 open issues in category "integration"');
  });

  it('moves a resolved issue to the Resolved section with its note', () => {
    initBranchRepo();
    runScript(ISSUES, ['add', '--severity', 'high', '--category', 'integration', '--desc', 'Auth not working']);
    const id = `ISS-${today()}-001`;
    const result = runScript(ISSUES, ['resolve', id, '--note', 'fixed']);
    expect(result.status, result.stderr).toBe(0);

    const text = readFileSync(issuesFile(), 'utf-8');
    const [open, resolved] = text.split('## Resolved');
    expect(open).not.toContain(id);
    expect(resolved).toContain(id);
    expect(resolved).toContain('fixed');
  });

  it('refuses to add when ISSUES.md cannot be read, and leaves the path as it is', () => {
    initBranchRepo();
    // A directory where the file belongs: the read fails with EISDIR, which is not a missing file.
    mkdirSync(issuesFile(), { recursive: true });
    const result = runScript(ISSUES, ['add', '--severity', 'low', '--category', 'docs', '--desc', 'New']);

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/EISDIR/);
    expect(statSync(issuesFile()).isDirectory()).toBe(true);
  });

  it('lists nothing from a register it cannot read, and reports the read error', () => {
    initBranchRepo();
    mkdirSync(issuesFile(), { recursive: true });
    const result = runScript(ISSUES, ['list']);

    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('No open issues.');
    expect(result.stderr).toMatch(/EISDIR/);
  });

  it('refuses to add when a row cannot be parsed, and keeps the file', () => {
    initBranchRepo();
    const malformed = [
      '# Issues',
      '',
      '## Open',
      '',
      '| ID | Added | Severity | Category | Phase | Description |',
      '| --- | --- | --- | --- | --- | --- |',
      `| ISS-${today()}-001 | 2026-01-01 | high | integration | - | Auth | not working |`,
      '',
      '## Resolved',
      '',
      '| ID | Added | Resolved | Severity | Category | Phase | Description | Note |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      '',
    ].join('\n');
    mkdirSync(join(repo, '.omc'), { recursive: true });
    writeFileSync(issuesFile(), malformed);

    const result = runScript(ISSUES, ['add', '--severity', 'low', '--category', 'docs', '--desc', 'New']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('line 7');
    expect(readFileSync(issuesFile(), 'utf-8')).toBe(malformed);
  });

  it('refuses to resolve when ISSUES.md has text outside the layout, and keeps the text', () => {
    initBranchRepo();
    runScript(ISSUES, ['add', '--severity', 'high', '--category', 'integration', '--desc', 'Auth not working']);
    const withNotes = `${readFileSync(issuesFile(), 'utf-8')}\n## Notes\n\nHand-written note that the writer does not keep.\n`;
    writeFileSync(issuesFile(), withNotes);

    const result = runScript(ISSUES, ['resolve', `ISS-${today()}-001`, '--note', 'fixed']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unknown section "Notes"');
    expect(readFileSync(issuesFile(), 'utf-8')).toBe(withNotes);
  });

  it('leaves ISSUES.md unchanged when the id does not exist', () => {
    initBranchRepo();
    runScript(ISSUES, ['add', '--severity', 'high', '--category', 'integration', '--desc', 'Auth not working']);
    const before = readFileSync(issuesFile(), 'utf-8');
    const result = runScript(ISSUES, ['resolve', 'ISS-1', '--note', 'fixed']);
    expect(result.status).toBe(1);
    expect(readFileSync(issuesFile(), 'utf-8')).toBe(before);
  });
});

describe('SessionStart indicator (OMC_PROJECT_REGISTERS)', () => {
  function startContext(enabled: boolean): string {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, 'config'),
      CLAUDE_CONFIG_DIR: join(home, 'claude'),
      OMC_NOTIFY: '0',
      NODE_NO_WARNINGS: '1',
    };
    if (enabled) env.OMC_PROJECT_REGISTERS = '1';
    const result = spawnSync(process.execPath, [SESSION_START], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'project-registers', cwd: repo, source: 'startup' }),
      encoding: 'utf-8',
      env,
      timeout: 20000,
    });
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout.trim().split('\n').pop() ?? '{}');
    return (output.hookSpecificOutput?.additionalContext ?? '') as string;
  }

  it('adds the open-issue counts within 440 bytes only when the switch is on', () => {
    initBranchRepo();
    for (const [severity, category, desc] of [
      ['high', 'alpha', 'Auth not working'],
      ['medium', 'beta', 'Slow login'],
      ['medium', 'gamma', 'Flaky export'],
    ]) {
      const added = runScript(ISSUES, ['add', '--severity', severity, '--category', category, '--desc', desc]);
      expect(added.status, added.stderr).toBe(0);
    }

    const enabled = startContext(true);
    expect(enabled).toContain('Open issues: 3 (0 critical, 1 high)');
    const registerLines = enabled.split('\n').filter((line) => line.startsWith('Open issues:') || line.startsWith('Designs on branch'));
    expect(Buffer.byteLength(registerLines.join('\n'))).toBeLessThanOrEqual(440);

    expect(startContext(false)).not.toContain('Open issues:');
  }, 60000);
});
