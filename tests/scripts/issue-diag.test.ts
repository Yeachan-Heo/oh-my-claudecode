/**
 * Diagnostics and draft lint of the issue-create skill (skills/issue-create/scripts/diag.mjs), and the text of issue-create
 * and contribute-fix. The script is loaded inside each test so one missing export does not hide the others.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const DIAG = join(REPO, 'skills', 'issue-create', 'scripts', 'diag.mjs');
const ISSUE_SKILL = join(REPO, 'skills', 'issue-create', 'SKILL.md');
const CONTRIBUTE_SKILL = join(REPO, 'skills', 'contribute-fix', 'SKILL.md');
const ROUTING = join(REPO, 'skills', 'contribute-fix', 'references', 'routing.md');
const CHILD_TIMEOUT_MS = 30000;

const loadDiag = (): Promise<typeof import('../../skills/issue-create/scripts/diag.mjs')> =>
  import('../../skills/issue-create/scripts/diag.mjs');

const FULL_DRAFT = [
  '## Summary',
  'Start fails.',
  '## Environment',
  'OMC 5.0.0, Linux.',
  '## Reproduction',
  '1. Run the start command.',
  '## Expected',
  'The session starts.',
  '## Actual',
  'The session exits.',
  '',
].join('\n');

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'issue-diag-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('issue-create diagnostics: collect', () => {
  it('marks claude Unavailable when claude --version fails and fills the other fields', async () => {
    const { collect } = await loadDiag();
    const configDir = join(dir, 'claude');
    mkdirSync(join(configDir, 'plugins'), { recursive: true });
    writeFileSync(
      join(configDir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'oh-my-claudecode@omc': [] } }),
    );
    const run = (command: string): string => {
      if (command === 'claude') throw new Error('spawn claude ENOENT');
      return '';
    };
    const report = collect({
      run,
      env: { TERM: 'xterm-256color', TERM_PROGRAM: 'ghostty', SHELL: '/bin/zsh', CLAUDE_CONFIG_DIR: configDir },
    });
    expect(report.claude.startsWith('Unavailable:')).toBe(true);
    for (const key of ['omc', 'system', 'terminal', 'shell', 'node', 'plugins'] as const) {
      expect(report[key], key).toBeTruthy();
      expect(String(report[key]), key).not.toMatch(/^Unavailable:/);
    }
    expect(report.terminal).toBe('xterm-256color (ghostty)');
    expect(report.plugins).toContain('oh-my-claudecode@omc');
  });

  it('marks plugins Unavailable when the installed plugin registry is missing', async () => {
    const { collect } = await loadDiag();
    const report = collect({
      run: () => '2.0.0 (Claude Code)',
      env: { CLAUDE_CONFIG_DIR: join(dir, 'no-such-config') },
    });
    expect(report.claude).toBe('2.0.0 (Claude Code)');
    expect(report.plugins.startsWith('Unavailable:')).toBe(true);
  });

  it('shows only the shell name and keeps a private host name out of the plugin list', async () => {
    const { collect } = await loadDiag();
    const configDir = join(dir, 'claude');
    mkdirSync(join(configDir, 'plugins'), { recursive: true });
    writeFileSync(
      join(configDir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'tools@build.corp.internal': [] } }),
    );
    const report = collect({
      run: () => '2.0.0 (Claude Code)',
      env: { SHELL: '/home/anna/.nix-profile/bin/zsh', CLAUDE_CONFIG_DIR: configDir },
    });
    expect(report.shell).toBe('zsh');
    expect(report.plugins).not.toContain('corp.internal');
  });
});

describe('issue-create diagnostics: --log --around excerpt', () => {
  it('cuts 40 lines around the match and redacts the token and the home path', async () => {
    const { excerpt } = await loadDiag();
    const token = `ghp_${'a1'.repeat(18)}`;
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`);
    lines[97] = `token ${token} read ${homedir()}/work/app.log`;
    lines[99] = 'ERROR boom';
    const out = excerpt(lines.join('\n'), 'ERROR');
    expect(out.split('\n')).toHaveLength(40);
    expect(out).toContain('ERROR boom');
    expect(out).not.toContain(token);
    expect(out).toContain('token ghp_*** read [path]');
    expect(out).not.toContain(homedir());
  });

  it('fails when the pattern matches no line', async () => {
    const { excerpt } = await loadDiag();
    expect(() => excerpt('one\ntwo\n', 'ERROR')).toThrow(/no line matches/);
  });
});

describe('issue-create diagnostics: --lint-draft', () => {
  it('reports the missing Reproduction section', async () => {
    const { lintDraft } = await loadDiag();
    const draft = FULL_DRAFT.replace('## Reproduction\n1. Run the start command.\n', '');
    expect(lintDraft(draft)).toEqual(['missing: Reproduction']);
  });

  it('accepts a complete draft', async () => {
    const { lintDraft } = await loadDiag();
    expect(lintDraft(FULL_DRAFT)).toEqual([]);
  });

  it('reports a token, a home directory and a TODO', async () => {
    const { lintDraft } = await loadDiag();
    const problems = lintDraft(`${FULL_DRAFT}\nTODO ghp_${'b2'.repeat(18)} ${homedir()}/x\n`);
    expect(problems).toContain('todo');
    expect(problems).toContain('home-directory');
    expect(problems.some((p) => p.startsWith('unredacted:'))).toBe(true);
  });

  it('accepts a feature request without Reproduction, Expected or Actual', async () => {
    const { lintDraft } = await loadDiag();
    const draft = ['## Summary', 'Add a dry-run flag.', '## Environment', 'OMC 5.0.0, Linux.', ''].join('\n');
    expect(lintDraft(draft, 'feature')).toEqual([]);
  });

  it('still requires Reproduction, Expected and Actual for a bug', async () => {
    const { lintDraft } = await loadDiag();
    const draft = ['## Summary', 'Start fails.', '## Environment', 'OMC 5.0.0, Linux.', ''].join('\n');
    expect(lintDraft(draft, 'bug')).toEqual(['missing: Reproduction', 'missing: Expected', 'missing: Actual']);
  });

  it('rejects an unknown draft type', async () => {
    const { lintDraft } = await loadDiag();
    expect(() => lintDraft(FULL_DRAFT, 'epic')).toThrow(/unknown type/);
  });

  it('accepts a slash command, a GitHub link and the shell of the environment report', async () => {
    const { lintDraft } = await loadDiag();
    const draft = FULL_DRAFT.replace('OMC 5.0.0, Linux.', 'OMC 5.0.0, Linux, shell: /bin/zsh.')
      .replace('1. Run the start command.', '1. Run /oh-my-claudecode:setup.')
      .concat('Duplicate of https://github.com/Yeachan-Heo/oh-my-claudecode/issues/123\n');
    expect(lintDraft(draft)).toEqual([]);
  });

  it('reports a private path and a non-GitHub link, each on its own line', async () => {
    const { lintDraft } = await loadDiag();
    const problems = lintDraft(`${FULL_DRAFT}Log at /srv/private/app.log\nSee https://db.internal.example/x\n`);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^unredacted: line 11: /);
    expect(problems[0]).toContain('/srv/private/app.log');
    expect(problems[1]).toMatch(/^unredacted: line 12: /);
    expect(problems[1]).toContain('https://db.internal.example/x');
  });

  it('reports a private path next to an allowed GitHub link, and names the path', async () => {
    const { lintDraft } = await loadDiag();
    const problems = lintDraft(`${FULL_DRAFT}Duplicate https://github.com/a/b/issues/1 at /srv/private/app.log\n`);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^unredacted: line 11: /);
    expect(problems[0]).toContain('/srv/private/app.log');
  });

  it('reports a secret next to an allowed link on the same line, without printing the secret', async () => {
    const { lintDraft } = await loadDiag();
    const token = `ghp_${'c3'.repeat(18)}`;
    const problems = lintDraft(`${FULL_DRAFT}Duplicate https://github.com/a/b/issues/1 with ${token}\n`);
    expect(problems.some((p) => p.startsWith('unredacted: line 11: '))).toBe(true);
    expect(problems.join('\n')).not.toContain(token);
  });

  it('reports a secret whose value is on the line after its name, without printing the value', async () => {
    const { lintDraft } = await loadDiag();
    const problems = lintDraft(`${FULL_DRAFT}Config dump:\npassword:\nhunter2\n`);
    expect(problems.some((p) => /^unredacted: line 1[23]: /.test(p))).toBe(true);
    expect(problems.join('\n')).not.toContain('hunter2');
  });

  it('reports a full 40 or 64 character hex string as a secret, and does not print it', async () => {
    const { lintDraft } = await loadDiag();
    const sha = '3f2a9c1d8e4b7a6051c2d3e4f5a6b7c8d9e0f1a2';
    const sha256 = 'ab'.repeat(32);
    const problems = lintDraft(`${FULL_DRAFT}Regression since ${sha}\nDigest ${sha256}\n`);
    expect(problems.some((p) => p.startsWith('unredacted: line 11: '))).toBe(true);
    expect(problems.some((p) => p.startsWith('unredacted: line 12: '))).toBe(true);
    expect(problems.join('\n')).not.toContain(sha);
    expect(problems.join('\n')).not.toContain(sha256);
  });

  it('accepts a GitHub release tag link and a pull request file link', async () => {
    const { lintDraft } = await loadDiag();
    const draft = `${FULL_DRAFT}Newest: https://github.com/Yeachan-Heo/oh-my-claudecode/releases/tag/v5.1.0\n`
      .concat('Diff: https://github.com/Yeachan-Heo/oh-my-claudecode/pull/12/files\n');
    expect(lintDraft(draft)).toEqual([]);
  });

  it('reports an internal host after http:// and a private path that holds a shell-like directory', async () => {
    const { lintDraft } = await loadDiag();
    const host = lintDraft(`${FULL_DRAFT}See http://jenkins-prod:8080 for the log\n`);
    expect(host.some((p) => p.startsWith('unredacted: line 11: '))).toBe(true);
    const path = lintDraft(`${FULL_DRAFT}Run /srv/x/bin/y\n`);
    expect(path.some((p) => p.startsWith('unredacted: line 11: '))).toBe(true);
  });

  it('takes --type from the command line', () => {
    const file = join(dir, 'feature.md');
    writeFileSync(file, '## Summary\nAdd a flag.\n## Environment\nOMC 5.0.0, Linux.\n');
    const result = spawnSync(process.execPath, [DIAG, '--lint-draft', file, '--type', 'feature'], {
      encoding: 'utf-8',
      timeout: CHILD_TIMEOUT_MS,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('exits with code 1 from the command line when the draft has a problem', () => {
    const file = join(dir, 'draft.md');
    writeFileSync(file, FULL_DRAFT.replace('## Reproduction\n1. Run the start command.\n', ''));
    const result = spawnSync(process.execPath, [DIAG, '--lint-draft', file], {
      encoding: 'utf-8',
      timeout: CHILD_TIMEOUT_MS,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('missing: Reproduction');
  });

  it('runs the lint when the script is started through a symbolic link', () => {
    const file = join(dir, 'draft.md');
    writeFileSync(file, FULL_DRAFT.replace('## Reproduction\n1. Run the start command.\n', ''));
    const link = join(dir, 'diag-link.mjs');
    symlinkSync(DIAG, link);
    const result = spawnSync(process.execPath, [link, '--lint-draft', file], {
      encoding: 'utf-8',
      timeout: CHILD_TIMEOUT_MS,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('missing: Reproduction');
  });
});

describe('issue-create and contribute-fix text', () => {
  it('routes a defect in skills/pr/SKILL.md to the OMC repository', () => {
    const routing = readFileSync(ROUTING, 'utf-8');
    const row = routing.split('\n').find((line) => line.includes('skills/pr/SKILL.md'));
    expect(row, 'routing row for skills/pr/SKILL.md').toBeDefined();
    expect(row).toContain('Yeachan-Heo/oh-my-claudecode');
  });

  it('checks for a duplicate in the first section, and creates only after the agreement', () => {
    const skill = readFileSync(ISSUE_SKILL, 'utf-8');
    const before = skill.indexOf('## Before you draft');
    const procedure = skill.indexOf('## Procedure');
    const list = skill.indexOf('gh issue list');
    const show = skill.indexOf('Show and wait');
    const create = skill.indexOf('gh issue create --repo');
    expect(before).toBeGreaterThan(-1);
    expect(list).toBeGreaterThan(before);
    expect(list).toBeLessThan(procedure);
    expect(show).toBeGreaterThan(procedure);
    expect(create).toBeGreaterThan(show);
  });

  it('writes the diagnostics path in full in each command, not as a variable from an earlier call', () => {
    const skill = readFileSync(ISSUE_SKILL, 'utf-8');
    expect(skill).not.toContain('"$DIAG"');
    expect(skill).toContain('${CLAUDE_SKILL_DIR:-${CLAUDE_PLUGIN_ROOT}/skills/issue-create}/scripts/diag.mjs');
  });

  it('reads the template of a --repo target from that repository', () => {
    const skill = readFileSync(ISSUE_SKILL, 'utf-8');
    expect(skill).toContain('gh api repos/<owner/name>/contents/.github/ISSUE_TEMPLATE');
  });

  it('publishes only after the user agrees, and pushes to the fork rather than origin', () => {
    const skill = readFileSync(CONTRIBUTE_SKILL, 'utf-8');
    const search = skill.indexOf('gh pr list');
    const consent = skill.indexOf('Stop for consent');
    const publish = skill.indexOf('Publish after consent');
    expect(search).toBeGreaterThan(-1);
    expect(consent).toBeGreaterThan(search);
    expect(publish).toBeGreaterThan(consent);
    for (const step of ['gh repo fork', 'remote add fork', 'push -u fork', 'gh pr create']) {
      expect(skill.indexOf(step), step).toBeGreaterThan(consent);
    }
    expect(skill).toContain('never to `origin`');
  });

  it('keeps the temporary clone path literal in each command', () => {
    const skill = readFileSync(CONTRIBUTE_SKILL, 'utf-8');
    expect(skill).not.toContain('"$work"');
  });
});
