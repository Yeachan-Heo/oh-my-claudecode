import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Reproduces D05548 (plugin cache source chosen by entry count) and D156-N1 (npm hooks without secrets).

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const ORIG_ENV = { ...process.env };

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function writePayloadTree(root: string, version: string): void {
  mkdirSync(root, { recursive: true });
  writeFile(join(root, 'dist', 'lib', 'worktree-paths.js'), 'export const test = true;\n');
  writeFile(join(root, 'dist', 'hooks', 'skill-bridge.cjs'), 'console.log("skill bridge");\n');
  writeFile(join(root, 'bin', 'omc'), "import '../bridge/cli.cjs';\n");
  writeFile(join(root, 'bridge', 'cli.cjs'), 'console.log("bridge");\n');
  writeFile(join(root, 'bridge', 'claude-md-coordinator.cjs'), 'console.log("CLAUDE.md coordinator");\n');
  writeFile(join(root, 'hooks', 'hooks.json'), '{}\n');
  writeFile(join(root, 'scripts', 'run.cjs'), 'console.log("run");\n');
  writeFile(join(root, 'skills', 'plan', 'SKILL.md'), '# plan\n');
  writeFile(join(root, 'agents', 'executor.md'), '# executor\n');
  writeFile(join(root, 'commands', 'omc-setup.md'), 'Read skills/omc-setup/SKILL.md and pass $ARGUMENTS.\n');
  writeFile(join(root, 'templates', 'deliverables.json'), '{}\n');
  writeFile(join(root, 'docs', 'CLAUDE.md'), '# docs\n');
  writeFile(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'oh-my-claudecode', commands: './commands/', skills: ['./skills/plan/'] }, null, 2));
  writeFile(join(root, '.mcp.json'), '{}\n');
  writeFile(join(root, 'README.md'), '# readme\n');
  writeFile(join(root, 'LICENSE'), 'MIT\n');
  writeFile(join(root, 'NOTICE-qwen-code.md'), '# Notice\n');
  writeFile(join(root, 'LICENSES', 'Apache-2.0.txt'), 'Apache License\n');
  writeFile(join(root, 'package.json'), JSON.stringify({ name: 'oh-my-claude-sisyphus', version }, null, 2));
}

async function freshInstaller() {
  vi.resetModules();
  return await import('../../installer/index.js');
}

describe('[D05548] syncInstalledPluginPayload overwrites a healthy cache with another version', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'inst-plugin-cache-'));
    process.env.CLAUDE_CONFIG_DIR = join(tempRoot, '.claude');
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

  it('keeps the healthy 4.12.0 cache when the marketplace source is 9.9.9-test', async () => {
    const configDir = process.env.CLAUDE_CONFIG_DIR as string;
    const cacheRoot = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.12.0');
    const sourceRoot = join(tempRoot, 'marketplace-source');

    // Healthy installed cache of version 4.12.0 with a complete payload.
    writePayloadTree(cacheRoot, '4.12.0');
    // Marketplace source of another version with a complete payload.
    writePayloadTree(sourceRoot, '9.9.9-test');
    writeFile(
      join(configDir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'oh-my-claudecode@omc': [{ installPath: cacheRoot, version: '4.12.0' }],
        },
      }, null, 2),
    );
    writeFile(
      join(configDir, 'plugins', 'known_marketplaces.json'),
      JSON.stringify({
        omc: {
          installLocation: sourceRoot,
          source: { source: 'directory', path: sourceRoot },
        },
      }, null, 2),
    );

    const installer = await freshInstaller();
    installer.syncInstalledPluginPayload();

    expect(JSON.parse(readFileSync(join(cacheRoot, 'package.json'), 'utf-8')).version).toBe('4.12.0');
  });
});

describe('[D156-N1] npm install without the plugin ships no secrets hook', () => {
  it('[D156-N1] templates/hooks contains a hook that handles secret markers', () => {
    const templatesDir = join(REPO_ROOT, 'templates', 'hooks');
    expect(existsSync(templatesDir)).toBe(true);
    const hookFiles = readdirSync(templatesDir, { recursive: true })
      .map(entry => String(entry))
      .filter(entry => /\.(mjs|cjs|js|sh)$/.test(entry));
    const texts = hookFiles.map(entry => readFileSync(join(templatesDir, entry), 'utf-8'));

    expect(texts.some(text => /secret-substitute|omc-secret:/.test(text))).toBe(true);
  });
});
