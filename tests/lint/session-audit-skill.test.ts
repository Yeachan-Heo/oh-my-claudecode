import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compactPluginSkillPayload } from '../../src/installer/index.js';

const root = process.cwd();
const skillBody = readFileSync(join(root, 'skills', 'session-audit', 'SKILL.md'), 'utf8');
const frontmatter = skillBody.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? '';
const bangLines = skillBody.split(/\r?\n/).filter((line) => line.startsWith('!'));

describe('session-audit skill', () => {
  it('is a manual fork skill that runs the critic, pre-approves only the bundle script for Bash and disallows Write, Edit, WebFetch, WebSearch and Agent', () => {
    expect(frontmatter).toMatch(/^name: session-audit$/m);
    expect(frontmatter).toMatch(/^disable-model-invocation: true$/m);
    expect(frontmatter).toMatch(/^context: fork$/m);
    expect(frontmatter).toMatch(/^agent: oh-my-claudecode:critic$/m);
    expect(frontmatter).toMatch(/^allowed-tools: Bash\(node \*\/scripts\/session-audit-bundle\.mjs --session \*\)$/m);
    expect(frontmatter).not.toMatch(/Bash\(node \*\)/);
    expect(frontmatter).toMatch(/^disallowed-tools: Write, Edit, WebFetch, WebSearch, Agent$/m);
  });

  it('states that Bash is not restricted by the frontmatter and lists the Bash residual risk as a probe item', () => {
    expect(skillBody).toContain('Run no Bash command except the step 1 environment checks and the bundle command of step 2');
    expect(readFileSync(join(root, 'docs', 'session-audit-probe.md'), 'utf8')).toMatch(/^\| h \| residual risk, Bash:/m);
  });

  it('names the four verdict words of the audit profile', () => {
    for (const word of ['OKAY', 'ITERATE', 'REJECT', 'INSUFFICIENT_EVIDENCE']) expect(skillBody).toContain(word);
  });

  it('runs the bundle from a Bash command the model writes, with no line that only the host can expand', () => {
    expect(bangLines).toEqual([]);
    expect(skillBody).not.toContain('$ARGUMENTS');
    expect(skillBody).toContain('node ${CLAUDE_SKILL_DIR}/../../scripts/session-audit-bundle.mjs --session "${CLAUDE_SESSION_ID}"');
    expect(skillBody).toContain('$CLAUDE_PLUGIN_ROOT/scripts/session-audit-bundle.mjs');
    expect(skillBody).toContain('$OMC_PLUGIN_ROOT');
    expect(skillBody).toContain('session id was not available');
  });

  it('is listed on the plugin surface', () => {
    const plugin = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')) as { skills: string[] };
    expect(plugin.skills).toContain('./skills/session-audit/');
  });
});

describe('session-audit skill in a compacted plugin install', () => {
  it('leaves the bundle steps in the full body that the shim points to, and the script beside it', () => {
    const work = mkdtempSync(join(tmpdir(), 'omc-session-audit-compact-'));
    try {
      cpSync(join(root, 'scripts'), join(work, 'scripts'), { recursive: true });
      cpSync(join(root, 'skills'), join(work, 'skills'), { recursive: true });
      expect(compactPluginSkillPayload(work).errors).toEqual([]);

      const shim = readFileSync(join(work, 'skills', 'session-audit', 'SKILL.md'), 'utf8');
      expect(shim).toContain('skill-bodies/session-audit/SKILL.md');
      expect(shim).not.toContain('Run the script once');

      const body = readFileSync(join(work, 'skill-bodies', 'session-audit', 'SKILL.md'), 'utf8');
      expect(body.split(/\r?\n/).filter((line) => line.startsWith('!'))).toEqual([]);
      expect(body).toContain('$CLAUDE_PLUGIN_ROOT/scripts/session-audit-bundle.mjs');
      expect(body).toContain('--session "${CLAUDE_SESSION_ID}"');
      expect(existsSync(join(work, 'scripts', 'session-audit-bundle.mjs'))).toBe(true);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
