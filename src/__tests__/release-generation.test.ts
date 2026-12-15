import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { execSync, execFileSync } from 'child_process';
import { tmpdir } from 'os';
import {
  extractPullRequestNumbers,
  isReleasePullRequest,
  deriveContributorLogins,
  buildReleaseNoteEntriesFromPullRequests,
  categorizeReleaseNoteEntries,
  generateChangelog,
  generateReleaseBody,
  getLatestTag,
  rewriteMigrationLinks,
  stampUnreleasedMigrationHeadings,
} from '../lib/release-generation.js';

describe('release generation', () => {
  it('stamps Unreleased MIGRATION headings and their anchors with the release version', () => {
    const migration = [
      '- [Unreleased: Team Instance Ownership](#unreleased-team-instance-ownership)',
      '- [Unreleased: Glossary File Rename (CONTEXT.md → GLOSSARY.md)](#unreleased-glossary-file-rename-contextmd--glossarymd)',
      '## Unreleased: Team Instance Ownership',
      '## Unreleased: Glossary File Rename (CONTEXT.md → GLOSSARY.md)',
      '## v4.x → v5.0: Workflow Retirement',
    ].join('\n');

    const stamped = stampUnreleasedMigrationHeadings(migration, '5.1.0');

    expect(stamped.content).toBe([
      '- [v5.1.0: Team Instance Ownership](#v510-team-instance-ownership)',
      '- [v5.1.0: Glossary File Rename (CONTEXT.md → GLOSSARY.md)](#v510-glossary-file-rename-contextmd--glossarymd)',
      '## v5.1.0: Team Instance Ownership',
      '## v5.1.0: Glossary File Rename (CONTEXT.md → GLOSSARY.md)',
      '## v4.x → v5.0: Workflow Retirement',
    ].join('\n'));
    expect(stamped.anchors).toEqual([
      { from: 'unreleased-team-instance-ownership', to: 'v510-team-instance-ownership' },
      { from: 'unreleased-glossary-file-rename-contextmd--glossarymd', to: 'v510-glossary-file-rename-contextmd--glossarymd' },
    ]);
  });

  it('preserves literal replacement tokens in migration titles without duplicating the body', () => {
    const title = "Using $& and $' in replacements";
    const migration = `## Unreleased: ${title}\nMigration steps.`;

    expect(stampUnreleasedMigrationHeadings(migration, '5.1.0').content)
      .toBe(`## v5.1.0: ${title}\nMigration steps.`);
  });

  it('stamps a heading whose title is a prefix of another heading without touching the other', () => {
    const migration = [
      '- [Unreleased: Team Instance](#unreleased-team-instance)',
      '- [Unreleased: Team Instance Ownership](#unreleased-team-instance-ownership)',
      '',
      '## Unreleased: Team Instance',
      'Body mentions Unreleased: Team Instance in prose.',
      '',
      '## Unreleased: Team Instance Ownership',
      'See [the first](#unreleased-team-instance) and [the second](#unreleased-team-instance-ownership).',
    ].join('\n');

    const stamped = stampUnreleasedMigrationHeadings(migration, '5.1.0');

    expect(stamped.content).toBe([
      '- [v5.1.0: Team Instance](#v510-team-instance)',
      '- [v5.1.0: Team Instance Ownership](#v510-team-instance-ownership)',
      '',
      '## v5.1.0: Team Instance',
      'Body mentions Unreleased: Team Instance in prose.',
      '',
      '## v5.1.0: Team Instance Ownership',
      'See [the first](#v510-team-instance) and [the second](#v510-team-instance-ownership).',
    ].join('\n'));
    expect(stamped.anchors).toEqual([
      { from: 'unreleased-team-instance', to: 'v510-team-instance' },
      { from: 'unreleased-team-instance-ownership', to: 'v510-team-instance-ownership' },
    ]);
  });

  it('rewrites MIGRATION.md links in another file to the stamped anchors, exact matches only', () => {
    const anchors = [
      { from: 'unreleased-team-instance', to: 'v510-team-instance' },
      { from: 'unreleased-team-instance-ownership', to: 'v510-team-instance-ownership' },
    ];
    const reference = 'a [x](MIGRATION.md#unreleased-team-instance-ownership) b [y](MIGRATION.md#unreleased-team-instance) c [z](HOOKS.md#unreleased-team-instance)';

    expect(rewriteMigrationLinks(reference, anchors)).toBe(
      'a [x](MIGRATION.md#v510-team-instance-ownership) b [y](MIGRATION.md#v510-team-instance) c [z](HOOKS.md#unreleased-team-instance)',
    );
  });

  it('extracts a deduped PR set from squash and merge subjects', () => {
    const prNumbers = extractPullRequestNumbers([
      'feat(hud): add configurable call count icon format (#2151)',
      'fix(hud): replace misleading CLI error with installation diagnostic (#2129)',
      'Merge pull request #2146 from Yeachan-Heo/issue-2143-omc-launch-followup',
      'Merge pull request #2162 from Yeachan-Heo/release/4.10.2',
      'feat(hud): add configurable call count icon format (#2151)',
    ]);

    expect(prNumbers).toEqual(['2151', '2129', '2146', '2162']);
  });

  it('identifies release PRs by release branch or release title', () => {
    expect(isReleasePullRequest({
      title: 'release: 4.10.2',
      headRefName: 'release/4.10.2',
    })).toBe(true);

    expect(isReleasePullRequest({
      title: 'chore(release): bump version to v4.10.2',
      headRefName: null,
    })).toBe(true);

    expect(isReleasePullRequest({
      title: 'fix(hud): replace misleading CLI error with installation diagnostic',
      headRefName: 'fix/hud-cli-diagnostic',
    })).toBe(false);
  });

  it('derives sorted deduped contributor handles from PR and compare metadata', () => {
    const contributors = deriveContributorLogins(
      [
        { author: 'Yeachan-Heo' },
        { author: 'blue-int' },
        { author: 'EthanJStark' },
        { author: 'blue-int' },
      ],
      ['tjsingleton', 'DdangJin', 'Yeachan-Heo', 'EthanJStark', null],
    );

    expect(contributors).toEqual([
      'blue-int',
      'DdangJin',
      'EthanJStark',
      'tjsingleton',
      'Yeachan-Heo',
    ]);
  });

  it('keeps non-conventional PRs in other changes and renders exact PR counts', () => {
    const pullRequests = [
      { number: '2107', title: 'fix(pre-tool-enforcer): deny subagent_type calls whose agent definition has a bare Anthropic model ID on Bedrock', author: 'EthanJStark', headRefName: 'fix/agent-def-model-routing-bedrock' },
      { number: '2108', title: 'chore: enforce dev base branch and gitignore build artifacts', author: 'EthanJStark', headRefName: 'fix/contributor-guardrails' },
      { number: '2122', title: 'fix(state-tools): add skill-active to STATE_TOOL_MODES so cancel can clear it', author: 'tjsingleton', headRefName: 'fix/cancel-clear-skill-active-state' },
      { number: '2127', title: 'fix(hud): show worktree name instead of volatile main repo HEAD', author: 'blue-int', headRefName: 'fix/hud-worktree-name' },
      { number: '2129', title: 'fix(hud): replace misleading CLI error with installation diagnostic', author: 'DdangJin', headRefName: 'fix/hud-cli-diagnostic' },
      { number: '2137', title: 'Fix team tmux pane geometry collapse and bundled agent path resolution', author: 'Yeachan-Heo', headRefName: 'fix-issue-2135-pane-geometry' },
      { number: '2144', title: 'fix: preserve existing global CLAUDE.md during setup', author: 'Yeachan-Heo', headRefName: 'issue-2143-safe-setup-config' },
      { number: '2146', title: 'fix: follow up #2143 with explicit overwrite choice + omc launch profile', author: 'Yeachan-Heo', headRefName: 'issue-2143-omc-launch-followup' },
      { number: '2149', title: 'fix: resolve global HUD npm package lookup outside Node projects', author: 'Yeachan-Heo', headRefName: 'fix/issue-2148-hud-global-npm' },
      { number: '2151', title: 'feat(hud): make call-count icon rendering configurable', author: 'Yeachan-Heo', headRefName: 'issue-2150-hud-call-count-icons' },
    ];

    const categories = categorizeReleaseNoteEntries(
      buildReleaseNoteEntriesFromPullRequests(pullRequests),
    );
    const changelog = generateChangelog('4.10.2', categories, pullRequests.length);

    expect(changelog).toContain('across **10 merged PRs**.');
    expect(changelog).toContain('### Other Changes');
    expect(changelog).toContain('Fix team tmux pane geometry collapse and bundled agent path resolution');
    expect(changelog).not.toContain('1+ PRs merged');
  });

  it('preserves literal shell substitution characters in refs and excluded tags', () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'release-literal-tag-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' });
    try {
      git('init');
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@example.com');
      git('commit', '--allow-empty', '-m', 'first');
      git('tag', 'v1.0.0');
      git('commit', '--allow-empty', '-m', 'second');
      const tag = 'v$(echo)';
      git('tag', tag);
      expect(getLatestTag({ cwd: repoDir, ref: tag })).toBe(tag);
      expect(getLatestTag({ cwd: repoDir, excludeTag: tag })).toBe('v1.0.0');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('excludes the current release tag when resolving the previous tag', () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'release-tag-test-'));

    try {
      execSync('git init', { cwd: repoDir, stdio: 'ignore' });
      execSync('git config user.name "Test User"', { cwd: repoDir, stdio: 'ignore' });
      execSync('git config user.email "test@example.com"', { cwd: repoDir, stdio: 'ignore' });

      writeFileSync(join(repoDir, 'notes.txt'), 'first\n');
      execSync('git add notes.txt', { cwd: repoDir, stdio: 'ignore' });
      execSync('git commit -m "first"', { cwd: repoDir, stdio: 'ignore' });
      execSync('git tag v4.10.2', { cwd: repoDir, stdio: 'ignore' });

      writeFileSync(join(repoDir, 'notes.txt'), 'second\n');
      execSync('git add notes.txt', { cwd: repoDir, stdio: 'ignore' });
      execSync('git commit -m "second"', { cwd: repoDir, stdio: 'ignore' });
      execSync('git tag v4.11.0', { cwd: repoDir, stdio: 'ignore' });

      expect(getLatestTag({ cwd: repoDir })).toBe('v4.11.0');
      expect(getLatestTag({ cwd: repoDir, excludeTag: 'v4.11.0' })).toBe('v4.10.2');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('assembles a single custom release body with compare link and contributors', () => {
    const body = generateReleaseBody(
      '4.10.2',
      '# oh-my-claudecode v4.10.2: Bug Fixes',
      ['blue-int', 'DdangJin', 'Yeachan-Heo'],
      'v4.10.1',
    );

    expect(body).toContain('The npm CLI and the Claude Code marketplace/plugin are separate install tracks');
    expect(body).toContain('if you have both installed, update both');
    expect(body).toContain('CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI');
    expect(body).toContain('npm install -g oh-my-claude-sisyphus@4.10.2');
    expect(body).toContain('/plugin marketplace update omc');
    expect(body).toContain('https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v4.10.1...v4.10.2');
    expect(body).toContain('@blue-int @DdangJin @Yeachan-Heo');
    expect(body.match(/## Contributors/g)).toHaveLength(1);
  });

});
