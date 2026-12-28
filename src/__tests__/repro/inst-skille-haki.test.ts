import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HookGroup, InstallResult } from '../../installer/index.js';

// Reproduces D05546 and D05535/D05537 on origin/dev. Each `it` asserts the correct behaviour.

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BUNDLED_SKILLS_DIR = join(REPO_ROOT, 'skills');

const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalHome = process.env.HOME;

let testClaudeDir: string;
let testHomeDir: string;

beforeEach(() => {
  testClaudeDir = mkdtempSync(join(tmpdir(), 'inst-claude-'));
  testHomeDir = mkdtempSync(join(tmpdir(), 'inst-home-'));
  process.env.CLAUDE_CONFIG_DIR = testClaudeDir;
  process.env.HOME = testHomeDir;
});

afterEach(() => {
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(testClaudeDir, { recursive: true, force: true });
  rmSync(testHomeDir, { recursive: true, force: true });
});

async function loadInstaller() {
  vi.resetModules();
  return import('../../installer/index.js');
}

function makeResult(): InstallResult {
  return { hookConflicts: [] } as unknown as InstallResult;
}

function commandsOf(groups: HookGroup[]): string[] {
  return groups.flatMap(group => group.hooks.map(hook => hook.command ?? ''));
}

describe('[D05546] install() overwrites a user skill that has the name of a bundled skill', () => {
  it('keeps the user SKILL.md text when a bundled skill of the same name is synced', async () => {
    const bundledName = readdirSync(BUNDLED_SKILLS_DIR, { withFileTypes: true })
      .find(entry => entry.isDirectory() && existsSync(join(BUNDLED_SKILLS_DIR, entry.name, 'SKILL.md')))?.name;
    expect(bundledName).toBeTruthy();

    // A user-owned skill directory: no .omc-managed marker, user text in SKILL.md.
    const userSkillDir = join(testClaudeDir, 'skills', bundledName as string);
    mkdirSync(userSkillDir, { recursive: true });
    writeFileSync(join(userSkillDir, 'SKILL.md'), '---\nname: user-own\n---\nUSER TEXT KEEP ME\n');

    const installer = await loadInstaller();
    installer.install({
      skipClaudeCheck: true,
      skipHooks: true,
      skipHud: true,
      skipPluginPayloadSync: true,
      force: true,
    });

    expect(readFileSync(join(userSkillDir, 'SKILL.md'), 'utf-8')).toContain('USER TEXT KEEP ME');
  });
});

describe('[D05535] mergeHookGroups drops a user hook whose command only resembles an OMC hook', () => {
  it('[D05535] keeps a user command with a "-omc-" word in its file name when force merges', async () => {
    const installer = await loadInstaller();
    const userCommand = 'node /home/user/hooks/my-omc-guard.mjs';
    const existing: HookGroup[] = [{ matcher: '', hooks: [{ type: 'command', command: userCommand }] }];
    const newOmc: HookGroup[] = [{ matcher: '', hooks: [{ type: 'command', command: 'node /opt/omc/scripts/omc-hook.mjs' }] }];

    const merged = installer.mergeHookGroups('PreToolUse', existing, newOmc, { force: true }, () => undefined, makeResult());

    expect(commandsOf(merged)).toContain(userCommand);
  });
});

describe('[D05537] mergeHookGroups drops a user hook kept in a folder named omc', () => {
  it('[D05537] keeps a user command under a folder named omc when force merges', async () => {
    const installer = await loadInstaller();
    const userCommand = 'node /home/user/omc/guard.mjs';
    const existing: HookGroup[] = [{ matcher: '', hooks: [{ type: 'command', command: userCommand }] }];
    const newOmc: HookGroup[] = [{ matcher: '', hooks: [{ type: 'command', command: 'node /opt/omc/scripts/omc-hook.mjs' }] }];

    const merged = installer.mergeHookGroups('PreToolUse', existing, newOmc, { force: true }, () => undefined, makeResult());

    expect(commandsOf(merged)).toContain(userCommand);
  });
});
