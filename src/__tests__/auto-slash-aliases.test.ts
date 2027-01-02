import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

vi.mock('../team/model-contract.js', () => ({
  isCliAvailable: (agentType: string) => agentType === 'codex',
}));

const originalCwd = process.cwd();
const originalPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
const originalPath = process.env.PATH;
let tempConfigDir: string;
let tempProjectDir: string;

async function loadExecutor() {
  vi.resetModules();
  return import('../hooks/auto-slash-command/executor.js');
}

describe('auto slash aliases + skill guidance', () => {
  beforeEach(() => {
    tempConfigDir = join(tmpdir(), `omc-auto-slash-config-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    tempProjectDir = join(tmpdir(), `omc-auto-slash-project-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tempConfigDir, { recursive: true });
    mkdirSync(tempProjectDir, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = tempConfigDir;
    process.chdir(tempProjectDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(tempConfigDir, { recursive: true, force: true });
    rmSync(tempProjectDir, { recursive: true, force: true });
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.OMC_SECURITY;
    if (originalPluginRoot === undefined) {
      delete process.env.CLAUDE_PLUGIN_ROOT;
    } else {
      process.env.CLAUDE_PLUGIN_ROOT = originalPluginRoot;
    }
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
  });

  it('renders process-first setup routing guidance without unresolved placeholder tokens', async () => {
    mkdirSync(join(tempConfigDir, 'skills', 'setup'), { recursive: true });
    writeFileSync(
      join(tempConfigDir, 'skills', 'setup', 'SKILL.md'),
      `---
name: setup
description: Setup router
---

## Routing

- doctor -> /oh-my-claudecode:omc-doctor with remaining args
- mcp -> /oh-my-claudecode:mcp-setup with remaining args
- otherwise -> /oh-my-claudecode:omc-setup with remaining args`
    );

    const { executeSlashCommand } = await loadExecutor();
    const result = executeSlashCommand({
      command: 'setup',
      args: 'doctor --json',
      raw: '/setup doctor --json',
    });

    expect(result.success).toBe(true);
    expect(result.replacementText).toContain('doctor -> /oh-my-claudecode:omc-doctor with remaining args');
    expect(result.replacementText).not.toContain('{{ARGUMENTS_AFTER_DOCTOR}}');
    expect(result.replacementText).not.toContain('{{ARGUMENTS_AFTER_MCP}}');
  });

  it('renders worktree-first guidance for project session manager compatibility skill', async () => {
    mkdirSync(join(tempConfigDir, 'skills', 'project-session-manager'), { recursive: true });
    writeFileSync(
      join(tempConfigDir, 'skills', 'project-session-manager', 'SKILL.md'),
      `---
name: project-session-manager
description: Worktree-first manager
aliases: [psm]
---

> **Quick Start (worktree-first):** Start with \`omc teleport\` before tmux sessions.`
    );

    const { executeSlashCommand } = await loadExecutor();
    const result = executeSlashCommand({
      command: 'psm',
      args: 'fix omc#42',
      raw: '/psm fix omc#42',
    });

    expect(result.success).toBe(true);
    expect(result.replacementText).toContain('Quick Start (worktree-first)');
    expect(result.replacementText).toContain('`omc teleport`');
    expect(result.replacementText).toContain('Deprecated Alias');
  });

  it('renders provider-aware execution recommendations for deep-interview when codex is available', async () => {
    mkdirSync(join(tempConfigDir, 'skills', 'deep-interview'), { recursive: true });
    writeFileSync(
      join(tempConfigDir, 'skills', 'deep-interview', 'SKILL.md'),
      `---
name: deep-interview
description: Deep interview
---

Deep interview body`
    );

    const { executeSlashCommand } = await loadExecutor();
    const result = executeSlashCommand({
      command: 'deep-interview',
      args: 'improve onboarding',
      raw: '/deep-interview improve onboarding',
    });

    expect(result.success).toBe(true);
    expect(result.replacementText).toContain('## Provider-Aware Execution Recommendations');
    expect(result.replacementText).toContain('/ralplan --architect codex');
    expect(result.replacementText).toContain('/ralph --critic codex');
  });

  it('applies deep-interview threshold runtime injection in slash/materialized output', async () => {
    mkdirSync(join(tempConfigDir, 'skills', 'deep-interview'), { recursive: true });
    writeFileSync(
      join(tempConfigDir, 'skills', 'deep-interview', 'SKILL.md'),
      `---
name: deep-interview
description: Deep interview
---

Purpose default: (default: 20%)
Policy default: (default 0.2)
State:
"threshold": 0.2,
"ambiguityThreshold": 0.2,
4. **Initialize state** via \`state_write(mode="deep-interview")\`:
Announcement: We'll proceed to execution once ambiguity drops below 20%.
Diagram: Gate: ≤20% ambiguity
Warning: (threshold: 20%).
Advanced: ambiguity ≤ 20%
`
    );
    writeFileSync(
      join(tempConfigDir, 'settings.json'),
      JSON.stringify({ omc: { deepInterview: { ambiguityThreshold: 0.15 } } }),
    );

    const { executeSlashCommand } = await loadExecutor();
    const result = executeSlashCommand({
      command: 'deep-interview',
      args: 'improve onboarding',
      raw: '/deep-interview improve onboarding',
    });

    expect(result.success).toBe(true);
    expect(result.replacementText).toContain('ambiguityThreshold = 0.15');
    expect(result.replacementText).toContain('(default: 15%)');
    expect(result.replacementText).toContain('(default 0.15)');
    expect(result.replacementText).toContain('"threshold": 0.15,');
    expect(result.replacementText).toContain('drops below 15%.');
    expect(result.replacementText).toContain('Gate: ≤15% ambiguity');
    expect(result.replacementText).toContain('(threshold: 15%).');
    expect(result.replacementText).toContain('ambiguity ≤ 15%');
    expect(result.replacementText).toContain('"ambiguityThreshold": 0.15,');
    expect(result.replacementText).not.toContain('(default: 20%)');
    expect(result.replacementText).not.toContain('(default 0.2)');
    expect(result.replacementText).not.toContain('"threshold": 0.2,');
    expect(result.replacementText).not.toContain('drops below 20%.');
    expect(result.replacementText).not.toContain('Gate: ≤20% ambiguity');
    expect(result.replacementText).not.toContain('(threshold: 20%).');
    expect(result.replacementText).not.toContain('ambiguity ≤ 20%');
    expect(result.replacementText).not.toContain('"ambiguityThreshold": 0.2,');
  });

  it('renders skill pipeline guidance for slash-loaded skills with handoff metadata', async () => {
    mkdirSync(join(tempConfigDir, 'skills', 'deep-interview'), { recursive: true });
    writeFileSync(
      join(tempConfigDir, 'skills', 'deep-interview', 'SKILL.md'),
      `---
name: deep-interview
description: Deep interview
pipeline: [deep-interview, plan, autopilot]
next-skill: plan
next-skill-args: --consensus --direct
handoff: .omc/specs/deep-interview-{slug}.md
---

Deep interview body`
    );

    const { executeSlashCommand } = await loadExecutor();
    const result = executeSlashCommand({
      command: 'deep-interview',
      args: 'improve onboarding',
      raw: '/deep-interview improve onboarding',
    });

    expect(result.success).toBe(true);
    expect(result.replacementText).toContain('## Skill Pipeline');
    expect(result.replacementText).toContain('Pipeline: `deep-interview → plan → autopilot`');
    expect(result.replacementText).toContain('Next skill arguments: `--consensus --direct`');
    expect(result.replacementText).toContain('Skill("oh-my-claudecode:plan")');
    expect(result.replacementText).toContain('`.omc/specs/deep-interview-{slug}.md`');
  });

  it('discovers project-local compatibility skills from .agents/skills', async () => {
    mkdirSync(join(tempProjectDir, '.agents', 'skills', 'compat-skill', 'templates'), { recursive: true });
    writeFileSync(
      join(tempProjectDir, '.agents', 'skills', 'compat-skill', 'SKILL.md'),
      `---
name: compat-skill
description: Compatibility skill
---

Compatibility body`
    );
    writeFileSync(
      join(tempProjectDir, '.agents', 'skills', 'compat-skill', 'templates', 'example.txt'),
      'example'
    );

    const { findCommand, executeSlashCommand, listAvailableCommands } = await loadExecutor();

    expect(findCommand('compat-skill')?.scope).toBe('skill');
    expect(listAvailableCommands().some((command) => command.name === 'compat-skill')).toBe(true);

    const result = executeSlashCommand({
      command: 'compat-skill',
      args: '',
      raw: '/compat-skill',
    });

    expect(result.success).toBe(true);
    expect(result.replacementText).toContain('## Skill Resources');
    expect(result.replacementText).toContain('.agents/skills/compat-skill');
    expect(result.replacementText).toContain('`templates/`');
  });

  it('keeps top-level descriptions for compatibility skills with nested metadata', async () => {
    mkdirSync(join(tempProjectDir, '.agents', 'skills', 'nested-metadata-skill'), { recursive: true });
    writeFileSync(
      join(tempProjectDir, '.agents', 'skills', 'nested-metadata-skill', 'SKILL.md'),
      `---
  name: nested-metadata-skill
  description: Top-level skill description
  metadata:
    optionalEnv:
      - name: EXAMPLE_SECRET
        description: Nested environment description
---

Nested metadata skill body`
    );

    const { findCommand, executeSlashCommand, listAvailableCommands } = await loadExecutor();

    expect(findCommand('nested-metadata-skill')?.metadata.description).toBe('Top-level skill description');
    expect(listAvailableCommands()).toContainEqual({
      name: 'nested-metadata-skill',
      description: 'Top-level skill description',
      scope: 'skill',
    });

    const result = executeSlashCommand({
      command: 'nested-metadata-skill',
      args: '',
      raw: '/nested-metadata-skill',
    });

    expect(result.success).toBe(true);
    expect(result.replacementText).toContain('**Description**: Top-level skill description');
    expect(result.replacementText).not.toContain('Nested environment description');
  });

  it('discovers workspace-local Claude Code skills from .claude/skills before OMC compatibility skills', async () => {
    mkdirSync(join(tempProjectDir, '.claude', 'skills', 'workspace-skill', 'references'), { recursive: true });
    writeFileSync(
      join(tempProjectDir, '.claude', 'skills', 'workspace-skill', 'SKILL.md'),
      `---
name: workspace-skill
description: Workspace Claude skill
---

Workspace Claude skill body`
    );
    writeFileSync(
      join(tempProjectDir, '.claude', 'skills', 'workspace-skill', 'references', 'example.md'),
      'example'
    );

    mkdirSync(join(tempProjectDir, '.agents', 'skills', 'workspace-skill'), { recursive: true });
    writeFileSync(
      join(tempProjectDir, '.agents', 'skills', 'workspace-skill', 'SKILL.md'),
      `---
name: workspace-skill
description: Compatibility duplicate
---

Compatibility duplicate body`
    );

    const { findCommand, executeSlashCommand, listAvailableCommands } = await loadExecutor();

    expect(findCommand('workspace-skill')?.path).toContain(join('.claude', 'skills', 'workspace-skill', 'SKILL.md'));
    expect(listAvailableCommands().some((command) => command.name === 'workspace-skill')).toBe(true);

    const result = executeSlashCommand({
      command: 'workspace-skill',
      args: '',
      raw: '/workspace-skill',
    });

    expect(result.success).toBe(true);
    expect(result.replacementText).toContain('Workspace Claude skill body');
    expect(result.replacementText).toContain('## Skill Resources');
    expect(result.replacementText).toContain('.claude/skills/workspace-skill');
    expect(result.replacementText).toContain('`references/`');
    expect(result.replacementText).not.toContain('Compatibility duplicate body');
  });

  function seedHiddenSkillFixtures(): void {
    mkdirSync(join(tempProjectDir, '.claude', 'skills', 'project-hidden-skill'), { recursive: true });
    writeFileSync(
      join(tempProjectDir, '.claude', 'skills', 'project-hidden-skill', 'SKILL.md'),
      `---
name: project-hidden-skill
description: Project Claude skill
---

Project hidden body`
    );
    mkdirSync(join(tempProjectDir, '.agents', 'skills', 'project-hidden-compat'), { recursive: true });
    writeFileSync(
      join(tempProjectDir, '.agents', 'skills', 'project-hidden-compat', 'SKILL.md'),
      `---
name: project-hidden-compat
description: Project compatibility skill
---

Project compatibility body`
    );
    mkdirSync(join(tempConfigDir, 'skills', 'user-visible-skill'), { recursive: true });
    writeFileSync(
      join(tempConfigDir, 'skills', 'user-visible-skill', 'SKILL.md'),
      `---
name: user-visible-skill
description: User skill
---

User visible body`
    );
  }

  async function expectHiddenProjectSkillsNotRun(): Promise<void> {
    const { executeSlashCommand } = await loadExecutor();

    for (const command of ['project-hidden-skill', 'project-hidden-compat']) {
      const hidden = executeSlashCommand({ command, args: '', raw: `/${command}` });
      expect(hidden.success).toBe(false);
      expect(hidden.error).toContain('not found');
    }

    const visible = executeSlashCommand({ command: 'user-visible-skill', args: '', raw: '/user-visible-skill' });
    expect(visible.success).toBe(true);
    expect(visible.replacementText).toContain('User visible body');
  }

  it('hides project skills when security.disableProjectSkills is set and keeps user skills', async () => {
    seedHiddenSkillFixtures();
    writeFileSync(
      join(tempProjectDir, '.claude', 'omc.jsonc'),
      JSON.stringify({ security: { disableProjectSkills: true } })
    );

    const { findCommand, listAvailableCommands } = await loadExecutor();

    expect(findCommand('project-hidden-skill')).toBeNull();
    expect(findCommand('project-hidden-compat')).toBeNull();
    expect(findCommand('user-visible-skill')).not.toBeNull();
    expect(listAvailableCommands().map((command) => command.name)).not.toContain('project-hidden-skill');
    expect(listAvailableCommands().map((command) => command.name)).toContain('user-visible-skill');
    await expectHiddenProjectSkillsNotRun();
  });

  it('hides project skills under OMC_SECURITY=strict and keeps user skills', async () => {
    process.env.OMC_SECURITY = 'strict';
    seedHiddenSkillFixtures();

    await expectHiddenProjectSkillsNotRun();
  });

  it('renders deterministic autoresearch bridge guidance for deep-interview autoresearch mode', async () => {
    mkdirSync(join(tempConfigDir, 'skills', 'deep-interview'), { recursive: true });
    writeFileSync(
      join(tempConfigDir, 'skills', 'deep-interview', 'SKILL.md'),
      `---
name: deep-interview
description: Deep interview
pipeline: [deep-interview, plan, autopilot]
next-skill: plan
next-skill-args: --consensus --direct
handoff: .omc/specs/deep-interview-{slug}.md
---

Deep interview body`
    );

    const { executeSlashCommand } = await loadExecutor();
    const result = executeSlashCommand({
      command: 'deep-interview',
      args: '--autoresearch improve startup performance',
      raw: '/deep-interview --autoresearch improve startup performance',
    });

    expect(result.success).toBe(true);
    expect(result.replacementText).toContain('## Autoresearch Setup Mode');
    expect(result.replacementText).toContain('Skill("oh-my-claudecode:autoresearch")');
    expect(result.replacementText).toContain('Mission seed from invocation: `improve startup performance`');
    expect(result.replacementText).not.toContain('## Skill Pipeline');
  });

  it('renders plugin-safe autoresearch guidance when omc is unavailable in slash mode', async () => {
    process.env.CLAUDE_PLUGIN_ROOT = '/plugin-root';
    process.env.PATH = '';

    mkdirSync(join(tempConfigDir, 'skills', 'deep-interview'), { recursive: true });
    writeFileSync(
      join(tempConfigDir, 'skills', 'deep-interview', 'SKILL.md'),
      `---
name: deep-interview
description: Deep interview
---

Deep interview body`
    );

    const { executeSlashCommand } = await loadExecutor();
    const result = executeSlashCommand({
      command: 'deep-interview',
      args: '--autoresearch improve startup performance',
      raw: '/deep-interview --autoresearch improve startup performance',
    });

    expect(result.success).toBe(true);
    expect(result.replacementText)
      .toContain('Skill("oh-my-claudecode:autoresearch")');
  });

});
