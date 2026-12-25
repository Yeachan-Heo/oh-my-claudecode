import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The npm install writes the secrets hooks of the plugin (hooks/hooks.json) into settings.json as entries that run the
// package scripts. A reinstall must not duplicate them, and they must be recognised as OMC hooks so a removal finds them.

const SECRETS_SCRIPTS = ['pre-tool-enforcer.mjs', 'post-tool-verifier.mjs', 'post-tool-use-failure.mjs'];
const ORIG_ENV = { ...process.env };

type SettingsHooks = Record<string, Array<{ hooks?: Array<{ command?: string }> }>>;

async function loadInstaller() {
  vi.resetModules();
  return await import('../index.js');
}

function readSettingsHooks(configDir: string): SettingsHooks {
  const settings = JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf-8')) as { hooks?: SettingsHooks };
  return settings.hooks ?? {};
}

function commandsContaining(hooks: SettingsHooks, script: string): string[] {
  return Object.values(hooks)
    .flat()
    .flatMap(group => group.hooks ?? [])
    .map(hook => hook.command ?? '')
    .filter(command => command.replace(/\\/g, '/').includes(`/scripts/${script}`));
}

describe('npm install writes the secrets hooks', () => {
  let tempRoot: string;
  let configDir: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'npm-secrets-hooks-'));
    configDir = join(tempRoot, '.claude');
    process.env.CLAUDE_CONFIG_DIR = configDir;
    delete process.env.CLAUDE_PLUGIN_ROOT;
    delete process.env.OMC_PLUGIN_ROOT;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (!(key in ORIG_ENV)) delete process.env[key];
    }
    Object.assign(process.env, ORIG_ENV);
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('points each secrets hook at a script that exists in the package', async () => {
    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true, skipHud: true });
    expect(result.success).toBe(true);

    const hooks = readSettingsHooks(configDir);
    for (const script of SECRETS_SCRIPTS) {
      const commands = commandsContaining(hooks, script);
      expect(commands).toHaveLength(1);
      const scriptPath = /"([^"]+)"/.exec(commands[0])?.[1];
      expect(scriptPath).toBeDefined();
      expect(existsSync(scriptPath as string)).toBe(true);
    }
  });

  it('does not duplicate the secrets hooks when installing again', async () => {
    const first = await loadInstaller();
    expect(first.install({ force: true, skipClaudeCheck: true, skipHud: true }).success).toBe(true);

    const second = await loadInstaller();
    expect(second.install({ skipClaudeCheck: true, skipHud: true }).success).toBe(true);

    const hooks = readSettingsHooks(configDir);
    for (const script of SECRETS_SCRIPTS) {
      expect(commandsContaining(hooks, script)).toHaveLength(1);
    }
  });

  it('recognises the secrets hook commands as OMC hooks, so a removal finds them', async () => {
    const { install, isOmcHook } = await loadInstaller();
    expect(install({ force: true, skipClaudeCheck: true, skipHud: true }).success).toBe(true);

    const hooks = readSettingsHooks(configDir);
    for (const script of SECRETS_SCRIPTS) {
      for (const command of commandsContaining(hooks, script)) {
        expect(isOmcHook(command)).toBe(true);
      }
    }
    expect(isOmcHook('node "/home/alice/my-app/scripts/post-tool-verifier.mjs"')).toBe(true);
    expect(isOmcHook('node "/home/alice/my-app/scripts/other.mjs"')).toBe(false);
  });
});
