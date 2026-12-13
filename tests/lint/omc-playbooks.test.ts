/**
 * Doc-lint: the project-playbook extension checker validates extends targets
 * and anchors, passes clean fixtures, and exits 0 with no playbooks present.
 *
 * Mechanism credit: pstack's check-playbooks pattern (see
 * scripts/check-omc-playbooks.mjs header).
 */

import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = join(import.meta.dirname, '../..');
const CHECKER = join(REPO_ROOT, 'scripts', 'check-omc-playbooks.mjs');

interface Fixture {
  readonly name: string;
}

function buildProject(): { root: string; skillsRoot: string } & Fixture {
  const root = mkdtempSync(join(tmpdir(), 'omc-playbooks-'));
  // The checker resolves the playbooks dir through resolveOmcStateRoot(),
  // which returns <project>/.omc for a git repo and redirects elsewhere for
  // a bare directory — so the fixture models a real project with git init.
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['config', 'user.email', 'fixture@example.com'], { cwd: root });
  spawnSync('git', ['config', 'user.name', 'fixture'], { cwd: root });
  const skillsRoot = join(root, 'skills');
  mkdirSync(join(skillsRoot, 'tdd', ''), { recursive: true });
  writeFileSync(
    join(skillsRoot, 'tdd', 'SKILL.md'),
    '---\nname: tdd\n---\n\n# TDD\n\nWrite the failing test first. Watch it fail for the intended reason.\n',
  );
  mkdirSync(join(root, '.omc', 'playbooks'), { recursive: true });
  return { root, skillsRoot, name: 'omc-playbooks-checker' };
}

function writePlaybook(root: string, file: string, body: string): void {
  writeFileSync(join(root, '.omc', 'playbooks', file), body);
}

// Every fixture gets its own empty user config: dropping CLAUDE_CONFIG_DIR alone falls back to the
// real ~/.claude, whose personal playbooks would leak into these runs.
function runChecker(root: string, skillsRoot: string) {
  const configDir = mkdtempSync(join(tmpdir(), 'omc-playbooks-config-'));
  try {
    return spawnSync('node', [CHECKER, root, '--skills-root', skillsRoot], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    });
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
}

describe('check-omc-playbooks', () => {
  it('resolves bundled skills from OMC_PLUGIN_ROOT (local --plugin-dir mode)', () => {
    const { root } = buildProject();
    // --plugin-dir mode: bundled skills live ONLY under OMC_PLUGIN_ROOT and
    // nothing was copied into the config dir; the resolver must honor it.
    const pluginRoot = join(root, 'plugin-dir');
    mkdirSync(join(pluginRoot, 'skills', 'tdd'), { recursive: true });
    writeFileSync(
      join(pluginRoot, 'skills', 'tdd', 'SKILL.md'),
      '---\nname: tdd\n---\n\n# TDD\n\nWrite the failing test first. Watch it fail for the intended reason.\n',
    );
    const configDir = join(root, 'empty-config');
    mkdirSync(configDir, { recursive: true });
    writePlaybook(
      root,
      'plugin-dir.md',
      '---\nextends: tdd\nwhen: Local checkout without a setup copy.\n---\n\n**After** "Write the failing test first." keep the output artifact path.\n',
    );
    const env = { ...process.env };
    delete env.CLAUDE_PLUGIN_ROOT;
    env.OMC_PLUGIN_ROOT = pluginRoot;
    env.CLAUDE_CONFIG_DIR = configDir;
    const r = spawnSync('node', [CHECKER, root], { encoding: 'utf8', env });
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('1 project playbook(s) valid');
    rmSync(root, { recursive: true, force: true });
  });

  it('ignores anchor-like text in frontmatter', () => {
    const { root, skillsRoot } = buildProject();
    writeFileSync(join(skillsRoot, 'tdd', 'SKILL.md'), '---\nname: tdd\n---\n\nBundled step.\n');
    writePlaybook(root, 'frontmatter-anchor.md', '---\nextends: tdd\nwhen: Requests using **After** "metadata".\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects a plain file passed as the project root', () => {
    const { root, skillsRoot } = buildProject();
    const filePath = join(root, 'not-a-dir.txt');
    writeFileSync(filePath, 'placeholder');
    const r = runChecker(filePath, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('not a directory');
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects a nonexistent project root instead of validating an ancestor state', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'real.md', '---\nextends: tdd\nwhen: Real project has playbooks.\n---\n\nBody.\n');
    const missing = join(root, 'does-not-exist');
    const r = runChecker(missing, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('project root does not exist');
    rmSync(root, { recursive: true, force: true });
  });

  it('exits 0 with no .omc/playbooks directory', () => {
    const { root, skillsRoot } = buildProject();
    rmSync(join(root, '.omc', 'playbooks'), { recursive: true, force: true });
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(0);
    rmSync(root, { recursive: true, force: true });
  });

  it('accepts a playbook whose anchors quote the bundled skill', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(
      root,
      'strict-tdd.md',
      [
        '---',
        'extends: tdd',
        'when: The repo requires the failing-test evidence as a CI artifact.',
        '---',
        '',
        '**After** "Write the failing test first." also commit the failing run output.',
        '',
        '**In** "Watch it fail for the intended reason." require the assertion text in the quote.',
      ].join('\n'),
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('1 project playbook(s) valid');
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects an extends target with no bundled skill', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(
      root,
      'ghost.md',
      '---\nextends: no-such-skill\nwhen: Nothing.\n---\n\nBody.\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no bundled skill named "no-such-skill"');
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects an anchor the bundled skill no longer contains', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(
      root,
      'drifted.md',
      '---\nextends: tdd\nwhen: Old wording.\n---\n\n**After** "Write the failing test second." do nothing.\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('does not appear in any extended skill');
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects a playbook without extends', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'loose.md', '---\nwhen: Vague.\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('missing an "extends:"');
    rmSync(root, { recursive: true, force: true });
  });

  it('reports both missing required fields before skipping anchor validation', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'bare.md', '---\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('missing an "extends:"');
    expect(r.stderr).toContain('missing a "when:"');
    rmSync(root, { recursive: true, force: true });
  });

  it('resolves a quoted extends scalar', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'quoted.md', '---\nextends: "tdd"\nwhen: Quoted extends.\n---\n\n**After** "Write the failing test first." keep the output artifact path.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('no bundled skill');
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects a semantically empty when scalar', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'quoted.md', '---\nextends: tdd\nwhen: ""\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('missing a "when:"');
    rmSync(root, { recursive: true, force: true });
  });

  it('indexes a quoted registered name the way the runtime parser does', () => {
    const { root, skillsRoot } = buildProject();
    mkdirSync(join(skillsRoot, 'plan'), { recursive: true });
    writeFileSync(
      join(skillsRoot, 'plan', 'SKILL.md'),
      '---\nname: "omc-plan"\n---\n\n# Plan\n\nPlan body step.\n',
    );
    writePlaybook(
      root,
      'quoted-name.md',
      '---\nextends: omc-plan\nwhen: Quoted-name target.\n---\n\n**After** "Plan body step." keep the output artifact path.\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.stderr).not.toContain('no bundled skill');
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['--- ', '---'],
    ['---', '---\t'],
  ])('rejects a registered name behind runtime-invalid skill fences %j and %j', (open, close) => {
    const { root, skillsRoot } = buildProject();
    writeFileSync(join(skillsRoot, 'tdd', 'SKILL.md'), `${open}\nname: omc-tdd\n${close}\n\nBody.\n`);
    writePlaybook(root, 'alias.md', '---\nextends: omc-tdd\nwhen: Alias.\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no bundled skill');
    expect(r.stderr).toContain('omc-tdd');
    rmSync(root, { recursive: true, force: true });
  });

  it('indexes a quoted registered name with trailing blanks', () => {
    const { root, skillsRoot } = buildProject();
    mkdirSync(join(skillsRoot, 'audit'), { recursive: true });
    writeFileSync(
      join(skillsRoot, 'audit', 'SKILL.md'),
      '---\nname: "omc-audit"  \n---\n\n# Audit\n\nAudit body text.\n',
    );
    writePlaybook(
      root,
      'trailing-blanks.md',
      '---\nextends: omc-audit\nwhen: Trailing blanks in skill name.\n---\n\n**After** "Audit body text." keep the output artifact path.\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('no bundled skill');
    rmSync(root, { recursive: true, force: true });
  });

  it('validates a playbook saved with a UTF-8 BOM', () => {
    const { root, skillsRoot } = buildProject();
    writeFileSync(
      join(root, '.omc', 'playbooks', 'bom.md'),
      '\uFEFF---\nextends: tdd\nwhen: Local checkout without a setup copy.\n---\n\n**After** "Write the failing test first." keep the output artifact path.\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('missing an "extends:"');
    rmSync(root, { recursive: true, force: true });
  });

  it('parses CRLF frontmatter and excludes metadata from body anchors', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'crlf.md', [
      '---',
      'extends: tdd',
      'when: Requests using **After** "metadata".',
      '---',
      '',
      '**After** "Write the failing test first." keep the output path.',
      '',
    ].join('\r\n'));
    const r = runChecker(root, skillsRoot);
    expect(r.status, r.stderr).toBe(0);
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['tdd, verify', 0],
    ['"tdd, verify"', 0],
    ["'tdd, verify'", 0],
    ['[tdd, verify]  \t', 0],
    ["tdd, 'verify'", 1],
    [`"tdd, 'verify'"`, 1],
  ])('validates extends: %s without decoding CSV items twice', (value, status) => {
    const { root, skillsRoot } = buildProject();
    mkdirSync(join(skillsRoot, 'verify'));
    writeFileSync(join(skillsRoot, 'verify', 'SKILL.md'), '---\nname: verify\n---\n\nCheck the result.\n');
    writePlaybook(root, 'bases.md', `---\nextends: ${value}\nwhen: Both bases.\n---\n\nBody.\n`);
    const r = runChecker(root, skillsRoot);
    expect(r.status, r.stderr).toBe(status);
    if (status === 1) expect(r.stderr).toContain(`invalid extended skill name "'verify'"`);
    rmSync(root, { recursive: true, force: true });
  });

  it('parses quoted items in a flow list independently', () => {
    const { root, skillsRoot } = buildProject();
    mkdirSync(join(skillsRoot, 'verify'), { recursive: true });
    writeFileSync(
      join(skillsRoot, 'verify', 'SKILL.md'),
      '---\nname: verify\n---\n\n# Verify\n\nCheck the result.\n',
    );
    writePlaybook(
      root,
      'quoted-flow-list.md',
      '---\nextends: ["tdd", "verify"]\nwhen: Both quoted items in flow list.\n---\n\n**After** "Write the failing test first." keep the output artifact path.\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('invalid extended skill name');
    rmSync(root, { recursive: true, force: true });
  });

  it('reads a block-list extends as one list of base skills', () => {
    const { root, skillsRoot } = buildProject();
    mkdirSync(join(skillsRoot, 'verify'), { recursive: true });
    writeFileSync(
      join(skillsRoot, 'verify', 'SKILL.md'),
      '---\nname: verify\n---\n\n# Verify\n\nCheck the result.\n',
    );
    writePlaybook(
      root,
      'block-list.md',
      '---\nextends:\n  - tdd\n  - verify\nwhen: A block list names both bases.\n---\n\n**After** "Write the failing test first." keep the output artifact path.\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('missing an "extends:"');
    expect(r.stderr).not.toContain('does not appear in any extended skill');
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    '- tdd',
    '  - tdd # base skill',
    '  - "tdd" # base skill',
    "  - 'tdd' # base skill",
    '  - "tdd\n    " # base skill',
  ])('accepts a block base written as %s', (item) => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'base.md', `---\nextends:\n${item}\nwhen: Base skill.\n---\n\nBody.\n`);
    const r = runChecker(root, skillsRoot);
    expect(r.status, r.stderr).toBe(0);
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    'extends:\n  -\n    tdd',
    'extends:\n  - # base\n    "tdd" # skill',
    'extends: # base skills\n  - tdd',
  ])('reads block bases after empty YAML indicators: %s', (bases) => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'base.md', `---\n${bases}\nwhen: Base skill.\n---\n\nBody.\n`);
    expect(runChecker(root, skillsRoot).status).toBe(0);
  });

  it.each([
    '  -\n  tdd',
    '  - tdd\n  - # base\n "tdd"',
    '-\ntdd',
  ])('rejects a scalar not nested under a bare marker: %s', (items) => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'base.md', `---\nextends:\n${items}\nwhen: Base skill.\n---\n\nBody.\n`);
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('indent the skill name');
    rmSync(root, { recursive: true, force: true });
  });

  it('does not treat a non-breaking space as YAML comment separation', () => {
    const { root, skillsRoot } = buildProject();
    const base = 'tdd\u00a0# missing';
    writePlaybook(root, 'hash.md', `---\nextends:\n- ${base}\nwhen: Base.\n---\n\nBody.\n`);
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`invalid extended skill name "${base}"`);
  });

  it('keeps literal hashes while stripping trailing block comments', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'hash.md', '---\nextends:\n- "tdd # literal" # note\n- tdd#suffix # note\nwhen: Bases.\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('invalid extended skill name "tdd # literal"');
    expect(r.stderr).toContain('invalid extended skill name "tdd#suffix"');
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps collecting block bases across blank and whitespace-only lines', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(
      root,
      'blank-lines.md',
      '---\nextends:\n\n  - tdd\n   \n  - unknown-base\nwhen: Check all bases.\n---\n\nBody.\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('extends "unknown-base" but no bundled skill named "unknown-base" exists');
    rmSync(root, { recursive: true, force: true });
  });

  it('validates continued block-list scalars and subsequent bases', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'continued.md', '---\nextends:\n  - tdd\n    missing\n  - unknown-base\nwhen: Continued base.\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('invalid extended skill name "tdd missing"');
    expect(r.stderr).toContain('unknown-base');
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['"', "'"])('preserves literal hash lines inside %s block items', (quote) => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'quoted.md', `---\nextends:\n  - ${quote}tdd\n    # missing\n    ${quote}\nwhen: Continued base.\n---\n\nBody.\n`);
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('invalid extended skill name "tdd # missing"');
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['"', "'"])('keeps mapping keys inside a continued %s block item', (quote) => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'keys.md', `---\nextends:\n  - ${quote}missing\nextends:\n  - tdd\nwhen: injected${quote}\n---\n\nBody.\n`);
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('missing a "when:" field');
    expect(r.stderr).toContain('invalid extended skill name "missing extends: - tdd when: injected"');
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['"', String.raw`tdd\" # literal`],
    ["'", "tdd'' # literal"],
  ])('preserves hashes after escaped %s in block items', (quote, value) => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'escape.md', `---\nextends:\n  - ${quote}${value}${quote} # comment\nwhen: Escapes.\n---\n\nBody.\n`);
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`invalid extended skill name "${value}"`);
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects a non-list line before the first block item', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'prefix.md', '---\nextends:\n  missing\n  - tdd\nwhen: Mixed bases.\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('missing an "extends:" field');
    rmSync(root, { recursive: true, force: true });
  });

  it('ignores comments outside quoted block items', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'comments.md', '---\nextends:\n  # before\n  - "tdd"\n    # after\nwhen: Comments.\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status, r.stderr).toBe(0);
    rmSync(root, { recursive: true, force: true });
  });

  it('does not replace a scalar extends with a following block item', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'mixed.md', '---\nextends: missing\n  - tdd\nwhen: Mixed bases.\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no bundled skill');
    expect(r.stderr).toContain('missing');
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['""', 'A request.'])('rejects a block-list when containing %s', (item) => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'list.md', `---\nextends: tdd\nwhen:\n  - ${item}\n---\n\nBody.\n`);
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('missing a "when:"');
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['- ""', '-'])('reports no skills for a block list containing only %s', (item) => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'empty.md', `---\nextends:\n  ${item}\nwhen: No bases.\n---\n\nBody.\n`);
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('"extends:" lists no skills');
    rmSync(root, { recursive: true, force: true });
  });

  it('ignores empty block items around a valid base', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'mixed.md', '---\nextends:\n  -\n  - tdd\n  - ""\nwhen: Mixed bases.\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status, r.stderr).toBe(0);
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects an empty block-list extends', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(
      root,
      'empty-block-list.md',
      '---\nextends:\nwhen: An empty list names nothing.\n---\n\nBody.\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('missing an "extends:" field');
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects a symlinked playbook instead of skipping it', { skip: process.platform === 'win32' }, () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'real.md', '---\nextends: tdd\nwhen: Real playbook.\n---\n\nBody.\n');
    symlinkSync(join(root, '.omc', 'playbooks', 'real.md'), join(root, '.omc', 'playbooks', 'link.md'));
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('link.md: is a symlink');
    rmSync(root, { recursive: true, force: true });
  });

  it('indexes a registered name from a BOM-prefixed bundled skill', () => {
    const { root, skillsRoot } = buildProject();
    writeFileSync(
      join(skillsRoot, 'tdd', 'SKILL.md'),
      '\uFEFF---\nname: test-driven-development\n---\n\n# TDD\n\nWrite the failing test first. Watch it fail for the intended reason.\n',
    );
    writePlaybook(
      root,
      'bom.md',
      '---\nextends: test-driven-development\nwhen: Local checkout without a setup copy.\n---\n\n**After** "Write the failing test first." keep the output artifact path.\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.stderr).not.toContain('no bundled skill');
    rmSync(root, { recursive: true, force: true });
  });

  it('prints the validated playbooks directory, following OMC_STATE_DIR', () => {
    const { root, skillsRoot } = buildProject();
    // Assert behavior, not path text: whatever the flag prints, a playbook
    // written there must be the one validation reads — on the default layout
    // and under an OMC_STATE_DIR redirect (win32 8.3 short paths make text
    // comparison unreliable).
    const plain = spawnSync('node', [CHECKER, root, '--print-playbooks-dir'], { encoding: 'utf8' });
    expect(plain.status).toBe(0);
    expect(plain.stdout.trim().replace(/\\/g, '/').endsWith('playbooks')).toBe(true);
    const plainDir = plain.stdout.trim();
    writeFileSync(join(plainDir, 'flag-default.md'), '---\nextends: tdd\nwhen: Flag default.\n---\n\nBody.\n');
    const validated = runChecker(root, skillsRoot);
    expect(validated.status).toBe(0);

    const stateDir = mkdtempSync(join(tmpdir(), 'omc-playbooks-state-'));
    const prev = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      const redirected = spawnSync('node', [CHECKER, root, '--print-playbooks-dir'], { encoding: 'utf8' });
      expect(redirected.status).toBe(0);
      expect(redirected.stdout.trim().replace(/\\/g, '/').endsWith('playbooks')).toBe(true);
      const redirectedDir = redirected.stdout.trim();
      mkdirSync(redirectedDir, { recursive: true });
      writeFileSync(
        join(redirectedDir, 'flag-redirected.md'),
        '---\n---\n\nBody.\n',
      );
      const invalid = runChecker(root, skillsRoot);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain('flag-redirected.md');
    } finally {
      if (prev === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = prev;
      rmSync(stateDir, { recursive: true, force: true });
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('reports a malformed anchor marker with an unterminated quote', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(
      root,
      'broken.md',
      '---\nextends: tdd\nwhen: Broken anchor.\n---\n\n**After** "unclosed quote with no end\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('malformed After anchor marker');
    expect(r.stderr).toContain('without a closing quote');
    rmSync(root, { recursive: true, force: true });
  });

  it('reports a playbooks path that is a regular file (ENOTDIR)', () => {
    const { root, skillsRoot } = buildProject();
    rmSync(join(root, '.omc', 'playbooks'), { recursive: true, force: true });
    writeFileSync(join(root, '.omc', 'playbooks'), 'regular file');
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is not a directory');
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects an extends target that is an archive-only compact shim', () => {
    const { root, skillsRoot } = buildProject();
    writeFileSync(
      join(skillsRoot, 'tdd', 'SKILL.md'),
      '<!-- OMC:COMPACT-PLUGIN-SKILL -->\nRead and follow the full skill body at `skill-bodies/tdd/SKILL.md`.\n',
    );
    writePlaybook(root, 'shimmed.md', '---\nextends: tdd\nwhen: Shim target.\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('archive-only compact shim');
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects an extends list that names no skills', () => {
    const { root, skillsRoot } = buildProject();
    writePlaybook(root, 'empty.md', '---\nextends: ,\nwhen: Bypass.\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('lists no skills');
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects a path-like extends value that would leave the skills root', () => {
    const { root, skillsRoot } = buildProject();
    mkdirSync(join(root, 'outside'), { recursive: true });
    writeFileSync(
      join(root, 'outside', 'SKILL.md'),
      '---\nname: outside\n---\n\nWrite the failing test first.\n',
    );
    writePlaybook(root, 'escape.md', '---\nextends: ../outside\nwhen: Escape.\n---\n\nBody.\n');
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('invalid extended skill name');
    rmSync(root, { recursive: true, force: true });
  });

  it('validates anchors against the installer archive layout (skill-bodies sibling of skills)', () => {
    const { root } = buildProject();
    // Real `omc setup` layout: the plugin root holds `skills/` (compact
    // registry shims) and `skill-bodies/` (full bodies) as SIBLINGS. The
    // checker receives skills/ as the skills root and must find the archive
    // next to it, not inside it.
    const fullBody = '---\nname: tdd\n---\n\n# TDD\n\nWrite the failing test first. Watch it fail for the intended reason.\n';
    const pluginRoot = join(root, 'plugin');
    mkdirSync(join(pluginRoot, 'skills', 'tdd'), { recursive: true });
    mkdirSync(join(pluginRoot, 'skill-bodies', 'tdd'), { recursive: true });
    writeFileSync(join(pluginRoot, 'skill-bodies', 'tdd', 'SKILL.md'), fullBody);
    writeFileSync(
      join(pluginRoot, 'skills', 'tdd', 'SKILL.md'),
      '---\nname: tdd\ndescription: Registry shim; full body archived under skill-bodies.\n---\n\nLoad on demand.\n',
    );
    writePlaybook(
      root,
      'installed.md',
      '---\nextends: tdd\nwhen: Resync after a compacting setup.\n---\n\n**After** "Write the failing test first." keep the output artifact path.\n',
    );
    const r = runChecker(root, join(pluginRoot, 'skills'));
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('1 project playbook(s) valid');
    rmSync(root, { recursive: true, force: true });
  });

  it('also accepts a self-contained archive nested under the skills root', () => {
    const { root, skillsRoot } = buildProject();
    const fullBody = '---\nname: tdd\n---\n\n# TDD\n\nWrite the failing test first. Watch it fail for the intended reason.\n';
    mkdirSync(join(skillsRoot, 'skill-bodies', 'tdd'), { recursive: true });
    writeFileSync(join(skillsRoot, 'skill-bodies', 'tdd', 'SKILL.md'), fullBody);
    writeFileSync(
      join(skillsRoot, 'tdd', 'SKILL.md'),
      '---\nname: tdd\ndescription: Registry shim; full body archived under skill-bodies.\n---\n\nLoad on demand.\n',
    );
    writePlaybook(
      root,
      'installed-nested.md',
      '---\nextends: tdd\nwhen: Self-contained archive.\n---\n\n**After** "Write the failing test first." keep the output artifact path.\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    rmSync(root, { recursive: true, force: true });
  });

  it('matches each multi-base anchor against any extended skill, not every one', () => {
    const { root, skillsRoot } = buildProject();
    mkdirSync(join(skillsRoot, 'verify', ''), { recursive: true });
    writeFileSync(
      join(skillsRoot, 'verify', 'SKILL.md'),
      '---\nname: verify\n---\n\n# Verify\n\nDemand real command output as evidence. Evidence must be fresh.\n',
    );
    // One anchor quotes tdd, the other quotes verify; both must pass against the union.
    writePlaybook(
      root,
      'both.md',
      [
        '---',
        'extends: tdd, verify',
        'when: TDD work whose evidence must satisfy the verify bar.',
        '---',
        '',
        '**After** "Write the failing test first." keep the output artifact path.',
        '',
        '**In** "Demand real command output as evidence." name the freshness window.',
      ].join('\n'),
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status, `stderr: ${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('1 project playbook(s) valid');
    rmSync(root, { recursive: true, force: true });
  });

  it('rejects a multi-base anchor absent from every extended skill', () => {
    const { root, skillsRoot } = buildProject();
    mkdirSync(join(skillsRoot, 'verify', ''), { recursive: true });
    writeFileSync(
      join(skillsRoot, 'verify', 'SKILL.md'),
      '---\nname: verify\n---\n\n# Verify\n\nDemand real command output as evidence.\n',
    );
    writePlaybook(
      root,
      'drifted-both.md',
      '---\nextends: tdd, verify\nwhen: Drifted.\n---\n\n**After** "Write the failing test second." nothing.\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('does not appear in any extended skill');
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps the shared helper isolated from the real user config', () => {
    const { root, skillsRoot } = buildProject();
    const home = join(root, 'fake-home');
    mkdirSync(join(home, '.claude', 'omc', 'playbooks'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'omc', 'playbooks', 'personal.md'),
      '---\nextends: not-a-bundled-skill\nwhen: A personal playbook.\n---\n\n**After** "x" y.\n',
    );
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
    try {
      const r = runChecker(root, skillsRoot);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).not.toContain('personal.md');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('validates a user-level playbook with no project playbooks present', () => {
    const { root, skillsRoot } = buildProject();
    rmSync(join(root, '.omc', 'playbooks'), { recursive: true, force: true });
    const configDir = join(root, 'user-config');
    mkdirSync(join(configDir, 'omc', 'playbooks'), { recursive: true });
    writeFileSync(
      join(configDir, 'omc', 'playbooks', 'user-flow.md'),
      '---\nextends: tdd\nwhen: The user-level flow applies in every repository.\n---\n\n**After** "Write the failing test first." report the artifact path.\n',
    );
    const r = spawnSync('node', [CHECKER, root, '--skills-root', skillsRoot], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('1 user playbook(s) valid');
    rmSync(root, { recursive: true, force: true });
  });

  it('prefixes user-level problems with user/ and reports both scopes in the summary', () => {
    const { root, skillsRoot } = buildProject();
    const configDir = join(root, 'user-config');
    mkdirSync(join(configDir, 'omc', 'playbooks'), { recursive: true });
    writeFileSync(
      join(configDir, 'omc', 'playbooks', 'drifted-user.md'),
      '---\nextends: tdd\nwhen: A drifted user-level playbook.\n---\n\n**After** "Write the failing test second." nothing.\n',
    );
    writePlaybook(
      root,
      'clean-project.md',
      '---\nextends: tdd\nwhen: A clean project-level playbook.\n---\n\n**After** "Write the failing test first." report the artifact path.\n',
    );
    const r = spawnSync('node', [CHECKER, root, '--skills-root', skillsRoot], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('user/drifted-user.md');
    expect(r.stderr).toContain('does not appear in any extended skill');
    rmSync(root, { recursive: true, force: true });
  });

  it('counts project and user playbooks separately in the summary', () => {
    const { root, skillsRoot } = buildProject();
    const configDir = join(root, 'user-config');
    mkdirSync(join(configDir, 'omc', 'playbooks'), { recursive: true });
    writeFileSync(
      join(configDir, 'omc', 'playbooks', 'user-flow.md'),
      '---\nextends: tdd\nwhen: The user-level flow applies in every repository.\n---\n\n**After** "Write the failing test first." report the artifact path.\n',
    );
    writePlaybook(
      root,
      'clean-project.md',
      '---\nextends: tdd\nwhen: A clean project-level playbook.\n---\n\n**After** "Write the failing test first." report the artifact path.\n',
    );
    const r = spawnSync('node', [CHECKER, root, '--skills-root', skillsRoot], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('1 project + 1 user playbook(s) valid');
    rmSync(root, { recursive: true, force: true });
  });
});

describe("check-omc-playbooks YAML frontmatter robustness (upstream #455)", () => {
  const cases: [string, string][] = [
    ["a quoted extends and when", '---\nextends: "tdd"\nwhen: \'Run the red-green cycle.\'\n---\n'],
    ["an extends flow list", "---\nextends: [tdd]\nwhen: Run the red-green cycle.\n---\n"],
    ["blanks after a delimiter", "--- \nextends: tdd\nwhen: Run the red-green cycle.\n---\t\n"],
    ["a closing delimiter at the end of the file", "---\nextends: tdd\nwhen: Run the red-green cycle.\n---"],
  ];
  for (const [name, front] of cases) {
    it(`frontmatter written as valid YAML passes: ${name}`, () => {
      const { root, skillsRoot } = buildProject();
      // Match upstream's fixture: when the frontmatter ends at the closing
      // delimiter, the file is frontmatter-only (no anchor body appended).
      const body = front.endsWith("---")
        ? ""
        : "- **In** \"Write the failing test first.\" keep the output artifact path.\n";
      writeFileSync(join(root, ".omc", "playbooks", "yaml-form.md"), `${front}\n${body}`);
      const r = runChecker(root, skillsRoot);
      expect(r.status).toBe(0);
      rmSync(root, { recursive: true, force: true });
    });
  }

  it("a quoted flow list stays one stem, as YAML reads it", () => {
    const { root, skillsRoot } = buildProject();
    writeFileSync(
      join(root, ".omc", "playbooks", "quoted-list.md"),
      '---\nextends: "[tdd]" \nwhen: Run the cycle.\n---\n',
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('invalid extended skill name "[tdd]"');
    rmSync(root, { recursive: true, force: true });
  });

  it("CRLF-encoded playbooks with anchors pass after normalization", () => {
    const { root, skillsRoot } = buildProject();
    // Write a CRLF-encoded playbook with anchor text that includes '---' (which
    // could confuse an LF-only fence regex). The CRLF normalization ensures the
    // frontmatter is correctly identified and removed before anchor validation.
    // If normalization were skipped, the LF-only body-fence regex would fail to
    // match the CRLF-delimited frontmatter and leak it into anchor scanning.
    const crlfContent = [
      '---\r',
      'extends: tdd\r',
      'when: When the body starts with anchor-like text.\r',
      '---\r',
      '- In **Before** "---" (a fence-like anchor) write the failing test.\r',
      '',
    ].join('\n');
    writeFileSync(
      join(root, ".omc", "playbooks", "crlf-encoded.md"),
      crlfContent,
    );
    const r = runChecker(root, skillsRoot);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('1 project playbook(s) valid');
    rmSync(root, { recursive: true, force: true });
  });
});
