import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { HookGroup, InstallResult } from '../index.js';

const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
const originalHome = process.env.HOME;

let testClaudeDir: string;
let testHomeDir: string;

type SettingsHookGroup = { matcher?: string; hooks: Array<{ type?: string; command?: string }> };

async function loadInstaller() {
  vi.resetModules();
  return import('../index.js');
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function writeSettings(settings: Record<string, unknown>): void {
  writeFile(join(testClaudeDir, 'settings.json'), JSON.stringify(settings, null, 2));
}

function readSettingsHookGroups(event: string): SettingsHookGroup[] {
  const settings = JSON.parse(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')) as {
    hooks?: Record<string, SettingsHookGroup[] | null>;
  };
  return settings.hooks?.[event] ?? [];
}

function writeCompletePluginPayload(root: string): void {
  writeFile(join(root, 'dist', 'hooks', 'skill-bridge.cjs'), 'console.log("skill bridge");\n');
  writeFile(join(root, 'bridge', 'cli.cjs'), 'console.log("bridge");\n');
  writeFile(join(root, 'bridge', 'claude-md-coordinator.cjs'), 'console.log("CLAUDE.md coordinator");\n');
  writeFile(join(root, 'hooks', 'hooks.json'), JSON.stringify({
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node test.mjs' }] }] },
  }));
  writeFile(join(root, 'skills', 'plan', 'SKILL.md'), '# plan\n');
  writeFile(join(root, 'commands', 'omc-setup.md'), 'Read skills/omc-setup/SKILL.md and pass $ARGUMENTS.\n');
  writeFile(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'oh-my-claudecode',
    commands: './commands/',
    skills: ['./skills/plan/'],
  }, null, 2));
  writeFile(join(root, 'package.json'), JSON.stringify({ name: 'oh-my-claude-sisyphus', version: '9.9.9' }, null, 2));
  writeFile(join(root, 'docs', 'CLAUDE.md'), readFileSync(join(process.cwd(), 'docs', 'CLAUDE.md'), 'utf-8'));
}

describe('installer review regressions', () => {
  beforeEach(() => {
    // No "omc" word in these names: isOmcHook's omc-segment rule would otherwise match every test path.
    testClaudeDir = mkdtempSync(join(tmpdir(), 'review-regr-'));
    testHomeDir = mkdtempSync(join(tmpdir(), 'review-regr-home-'));
    writeFile(join(testHomeDir, 'CLAUDE.md'), '# test home claude');
    process.env.CLAUDE_CONFIG_DIR = testClaudeDir;
    process.env.HOME = testHomeDir;
    delete process.env.CLAUDE_PLUGIN_ROOT;
  });

  afterEach(() => {
    rmSync(testClaudeDir, { recursive: true, force: true });
    rmSync(testHomeDir, { recursive: true, force: true });
    if (originalClaudeConfigDir !== undefined) {
      process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
    } else {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
    if (originalPluginRoot !== undefined) {
      process.env.CLAUDE_PLUGIN_ROOT = originalPluginRoot;
    } else {
      delete process.env.CLAUDE_PLUGIN_ROOT;
    }
    if (originalHome !== undefined) {
      process.env.HOME = originalHome;
    } else {
      delete process.env.HOME;
    }
  });

  it('does not treat sibling or traversal paths of the global plugin base as global', async () => {
    const { isProjectScopedPlugin } = await loadInstaller();

    process.env.CLAUDE_PLUGIN_ROOT = join(testClaudeDir, 'plugins-project', 'oh-my-claudecode');
    expect(isProjectScopedPlugin()).toBe(true);

    process.env.CLAUDE_PLUGIN_ROOT = `${testClaudeDir}/plugins/../project-plugin`;
    expect(isProjectScopedPlugin()).toBe(true);

    process.env.CLAUDE_PLUGIN_ROOT = join(testClaudeDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    expect(isProjectScopedPlugin()).toBe(false);
  });

  it('keeps a symlinked plugin root inside the global plugin base global', async () => {
    const checkout = join(testHomeDir, 'work', 'oh-my-claudecode');
    const linkedRoot = join(testClaudeDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.1.5');
    mkdirSync(checkout, { recursive: true });
    mkdirSync(dirname(linkedRoot), { recursive: true });
    symlinkSync(checkout, linkedRoot, 'dir');

    const { isProjectScopedPlugin } = await loadInstaller();
    process.env.CLAUDE_PLUGIN_ROOT = linkedRoot;

    expect(isProjectScopedPlugin()).toBe(false);
  });

  it('keeps non-OMC hooks when a plugin hook refresh runs with forceHooks', async () => {
    const pluginRoot = join(testClaudeDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.1.5');
    writeCompletePluginPayload(pluginRoot);
    // Without hooks.json the plugin does not own hook files, so settings hooks are configured.
    // The payload sync is skipped: an incomplete payload would make install return before settings.
    rmSync(join(pluginRoot, 'hooks', 'hooks.json'));
    writeSettings({
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'node /opt/custom/guard.mjs' }] }],
      },
    });
    process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;

    const { install } = await loadInstaller();
    const result = install({
      refreshHooksInPlugin: true,
      forceHooks: true,
      skipClaudeCheck: true,
      skipPluginPayloadSync: true,
    });

    const commands = readSettingsHookGroups('PreToolUse').flatMap(group => group.hooks.map(h => h.command));
    expect(result.success).toBe(true);
    expect(result.hooksConfigured).toBe(true);
    expect(commands).toContain('node /opt/custom/guard.mjs');
  });

  it('keeps the standalone OMC hook when a custom hook shares its event', async () => {
    const omcCommand = `node "${join(testClaudeDir, 'hooks', 'pre-tool-use.mjs').replace(/\\/g, '/')}"`;
    writeSettings({
      hooks: {
        PreToolUse: [
          { hooks: [{ type: 'command', command: omcCommand }] },
          { hooks: [{ type: 'command', command: 'node /opt/custom/guard.mjs' }] },
        ],
      },
    });

    const { install } = await loadInstaller();
    const result = install({ skipClaudeCheck: true });

    const commands = readSettingsHookGroups('PreToolUse').flatMap(group => group.hooks.map(h => h.command));
    expect(result.success).toBe(true);
    expect(commands).toContain(omcCommand);
    expect(commands).toContain('node /opt/custom/guard.mjs');
  });

  it('keeps non-command user hooks and does not duplicate OMC hooks under force', async () => {
    const { mergeHookGroups } = await loadInstaller();
    const result = { hookConflicts: [] } as unknown as InstallResult;
    const omcCommand = `node "${join(testClaudeDir, 'hooks', 'keyword-detector.mjs').replace(/\\/g, '/')}"`;
    const newOmcGroups: HookGroup[] = [{ hooks: [{ type: 'command', command: omcCommand }] }];

    const httpGroups = [{ hooks: [{ type: 'http', url: 'https://example.com/hook' }] }] as unknown as HookGroup[];
    const mergedHttp = mergeHookGroups('PreToolUse', httpGroups, newOmcGroups, { force: true }, () => undefined, result);
    expect(mergedHttp.flatMap(group => group.hooks).some(h => h.type === 'http')).toBe(true);

    const mixedGroups: HookGroup[] = [{
      hooks: [
        { type: 'command', command: omcCommand },
        { type: 'command', command: 'node /opt/custom/guard.mjs' },
      ],
    }];
    const mergedMixed = mergeHookGroups('PreToolUse', mixedGroups, newOmcGroups, { force: true }, () => undefined, result);
    const commands = mergedMixed.flatMap(group => group.hooks.map(h => h.command));
    expect(commands.filter(command => command === omcCommand)).toHaveLength(1);
    expect(commands).toContain('node /opt/custom/guard.mjs');
  });

  it('does not recognise an OMC-named hook file under an unrelated hooks directory', async () => {
    const { isOmcHook } = await loadInstaller();
    expect(isOmcHook('node /home/alice/my-app/hooks/pre-tool-use.mjs')).toBe(false);
    expect(isOmcHook(`node "${join(testClaudeDir, 'hooks', 'pre-tool-use.mjs')}"`)).toBe(true);
  });

  it('recognises a shipped OMC hook file in a config dir whose name has no claude segment', async () => {
    const { isOmcHook } = await loadInstaller();
    const customHooksDir = join(testHomeDir, 'cfg', 'hooks');
    mkdirSync(customHooksDir, { recursive: true });
    writeFileSync(join(customHooksDir, 'session-start.mjs'), readFileSync(join(process.cwd(), 'templates', 'hooks', 'session-start.mjs')));
    writeFile(join(testHomeDir, 'other', 'hooks', 'session-start.mjs'), 'console.log("custom");\n');

    expect(isOmcHook(`node "${join(customHooksDir, 'session-start.mjs')}"`)).toBe(true);
    expect(isOmcHook(`node "${join(testHomeDir, 'other', 'hooks', 'session-start.mjs')}"`)).toBe(false);
  });

  it('configures hooks when a settings event holds a non-array value', async () => {
    writeSettings({ hooks: { PreToolUse: null } });

    const { install, isOmcHook } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });

    const commands = readSettingsHookGroups('PreToolUse').flatMap(group => group.hooks.map(h => h.command ?? ''));
    expect(result.success).toBe(true);
    expect(result.hooksConfigured).toBe(true);
    expect(commands.some(command => isOmcHook(command))).toBe(true);
  });

  it('keeps a group with an empty hooks list instead of deleting it as legacy', async () => {
    writeSettings({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [] }] } });

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });

    expect(result.success).toBe(true);
    expect(readSettingsHookGroups('PreToolUse').some(group => group.matcher === 'Bash' && group.hooks.length === 0)).toBe(true);
  });

  it('keeps the archived full skill body when compaction runs twice', async () => {
    const { compactPluginSkillPayload } = await loadInstaller();
    const root = join(testClaudeDir, 'payload');
    writeFile(join(root, 'skills', 'plan', 'SKILL.md'), '---\nname: plan\ndescription: Plan work\n---\n\nFULL-BODY-MARKER\n');

    compactPluginSkillPayload(root);
    compactPluginSkillPayload(root);

    expect(readFileSync(join(root, 'skill-bodies', 'plan', 'SKILL.md'), 'utf-8')).toContain('FULL-BODY-MARKER');
  });

  it('keeps YAML frontmatter intact for $ sequences and block scalar descriptions', async () => {
    const { compactPluginSkillPayload } = await loadInstaller();
    const root = join(testClaudeDir, 'payload');
    writeFile(join(root, 'skills', 'plan', 'SKILL.md'), '---\nname: plan\ndescription: Use $& and $$PID in shell\n---\n\nBody\n');
    writeFile(join(root, 'skills', 'review', 'SKILL.md'), '---\nname: review\ndescription: >\n  first line\n  second line\n---\n\nBody\n');

    compactPluginSkillPayload(root);

    const planShim = readFileSync(join(root, 'skills', 'plan', 'SKILL.md'), 'utf-8');
    expect(planShim).toContain('description: "Use $& and $$PID in shell"');

    const reviewFrontmatter = readFileSync(join(root, 'skills', 'review', 'SKILL.md'), 'utf-8').split('\n---')[0];
    expect(reviewFrontmatter).toContain('description: "first line second line"');
    expect(reviewFrontmatter.split('\n').filter(line => /^\s/.test(line))).toEqual([]);
  });

  it('replaces a block scalar description that holds a blank line without leaving orphaned lines', async () => {
    const { compactPluginSkillPayload } = await loadInstaller();
    const root = join(testClaudeDir, 'payload');
    writeFile(join(root, 'skills', 'ask', 'SKILL.md'), '---\nname: ask\ndescription: |\n  Para one.\n\n  Para two.\n---\n\nBody\n');

    compactPluginSkillPayload(root);

    const frontmatter = readFileSync(join(root, 'skills', 'ask', 'SKILL.md'), 'utf-8').split('\n---')[0];
    expect(frontmatter).toContain('description: "Para one. Para two."');
    expect(frontmatter.split('\n').filter(line => /^\s/.test(line))).toEqual([]);
  });

  it('treats a v-prefixed installed version as comparable and skips an older install', async () => {
    const { install, VERSION_FILE } = await loadInstaller();
    writeFile(VERSION_FILE, JSON.stringify({ version: 'v9.9.9' }));

    const result = install({ version: 'v4.0.0', skipClaudeCheck: true });

    expect(result.message).toContain('Skipping install');
  });

  it('writes version metadata without the v prefix', async () => {
    const { install, VERSION_FILE } = await loadInstaller();

    install({ version: 'v4.0.1', skipClaudeCheck: true });

    expect((JSON.parse(readFileSync(VERSION_FILE, 'utf-8')) as { version?: string }).version).toBe('4.0.1');
  });

  it('reports the plugin payload as not synced when compacting its skills fails', async () => {
    const { copyPluginSyncPayload } = await loadInstaller();
    const sourceRoot = join(testClaudeDir, 'source');
    const targetRoot = join(testClaudeDir, 'target');
    writeCompletePluginPayload(sourceRoot);
    writeFile(join(sourceRoot, 'skills', 'map', 'playbooks', 'index.json'), '{not json');
    mkdirSync(targetRoot, { recursive: true });

    const result = copyPluginSyncPayload(sourceRoot, [targetRoot]);

    expect(result.errors.some(error => error.includes('playbook'))).toBe(true);
    expect(result.synced).toBe(false);
  });

  it('treats OMC as disabled when enabledPlugins disables it even if legacy plugins lists it', async () => {
    writeSettings({
      enabledPlugins: { 'oh-my-claudecode@omc': false },
      plugins: ['oh-my-claudecode@omc'],
    });

    const { hasEnabledOmcPlugin } = await loadInstaller();

    expect(hasEnabledOmcPlugin()).toBe(false);
  });
});
