import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const root = join(__dirname, '..', '..');
const SETUP_SCRIPT = join(root, 'scripts', 'hud-setup.mjs');
const TEMPLATE = join(root, 'scripts', 'lib', 'hud-wrapper-template.txt');

const tempDirs: string[] = [];

function makeHome(): { home: string; customConfigDir: string } {
  const base = mkdtempSync(join(tmpdir(), 'omc-hud-setup-'));
  tempDirs.push(base);
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  return { home, customConfigDir: join(base, 'custom-config') };
}

function runSetup(configDir: string, home: string): void {
  execFileSync(process.execPath, [SETUP_SCRIPT], {
    cwd: root,
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, HOME: home },
    stdio: 'pipe',
  });
}

function readSettings(configDir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf-8'));
}

// The installer's command for the same config dir, computed by the real function.
async function installerStatusLineCommand(configDir: string, home: string): Promise<string> {
  vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
  vi.stubEnv('HOME', home);
  vi.resetModules();
  const { buildStatusLineCommand } = await import('../installer/index.js');
  const hudDir = join(configDir, 'hud');
  return buildStatusLineCommand(
    process.execPath,
    join(hudDir, 'omc-hud.mjs'),
    join(hudDir, 'find-node.sh'),
    join(hudDir, 'omc-hud-cache.sh'),
  );
}

describe.skipIf(process.platform === 'win32')('scripts/hud-setup.mjs', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const [label, configDirFor] of [
    ['custom config dir', (_home: string, custom: string) => custom],
    ['default config dir', (home: string) => join(home, '.claude')],
  ] as const) {
    describe(`with ${label}`, () => {
      it('installs the wrapper, its helpers and the installer statusLine command', async () => {
        const { home, customConfigDir } = makeHome();
        const configDir = configDirFor(home, customConfigDir);

        runSetup(configDir, home);

        const hudDir = join(configDir, 'hud');
        expect(readFileSync(join(hudDir, 'omc-hud.mjs'), 'utf-8')).toBe(readFileSync(TEMPLATE, 'utf-8'));
        expect(readFileSync(join(hudDir, 'lib', 'config-dir.mjs'), 'utf-8')).toContain('getClaudeConfigDir');
        expect(readFileSync(join(hudDir, 'omc-hud-cache.sh'), 'utf-8')).toContain('HUD cached statusLine launcher');
        expect(readFileSync(join(hudDir, 'find-node.sh'), 'utf-8').length).toBeGreaterThan(0);
        expect(readFileSync(join(hudDir, 'lib', 'config-dir.sh'), 'utf-8').length).toBeGreaterThan(0);

        const statusLine = readSettings(configDir).statusLine as { type: string; command: string };
        expect(statusLine.type).toBe('command');
        expect(statusLine.command).toBe(await installerStatusLineCommand(configDir, home));
      });

      it('replaces an OMC statusLine that runs the HUD without the cache wrapper', async () => {
        const { home, customConfigDir } = makeHome();
        const configDir = configDirFor(home, customConfigDir);
        mkdirSync(configDir, { recursive: true });
        writeFileSync(join(configDir, 'settings.json'), JSON.stringify({
          theme: 'dark',
          statusLine: { type: 'command', command: `node ${join(configDir, 'hud', 'omc-hud.mjs')}` },
        }));

        runSetup(configDir, home);

        const settings = readSettings(configDir);
        expect(settings.theme).toBe('dark');
        expect((settings.statusLine as { command: string }).command)
          .toBe(await installerStatusLineCommand(configDir, home));
      });
    });
  }

  it('passes literal custom paths to the cache wrapper through sh', async () => {
    const { home, customConfigDir } = makeHome();
    const configDir = join(customConfigDir, 'a "$slot" `true` \\path');
    runSetup(configDir, home);
    const { command } = readSettings(configDir).statusLine as { command: string };
    expect(command).toBe(await installerStatusLineCommand(configDir, home));
    const hud = join(configDir, 'hud');
    writeFileSync(join(hud, 'omc-hud-cache.sh'), 'printf "%s" "$1"');
    expect(execFileSync('sh', ['-c', command], { encoding: 'utf8' }))
      .toBe(join(hud, 'omc-hud.mjs'));
  });

  it('restores a missing statusLine when the wrapper already exists', async () => {
    const { home, customConfigDir } = makeHome();
    runSetup(customConfigDir, home);
    writeFileSync(join(customConfigDir, 'settings.json'), '{"theme":"dark"}');
    runSetup(customConfigDir, home);
    expect(readSettings(customConfigDir)).toEqual({
      theme: 'dark',
      statusLine: { type: 'command', command: await installerStatusLineCommand(customConfigDir, home) },
    });
  });

  it('replaces a legacy string statusLine', async () => {
    const { home, customConfigDir } = makeHome();
    mkdirSync(customConfigDir, { recursive: true });
    writeFileSync(join(customConfigDir, 'settings.json'), JSON.stringify({
      statusLine: '~/.claude/hud/omc-hud.mjs',
    }));

    runSetup(customConfigDir, home);

    expect((readSettings(customConfigDir).statusLine as { command: string }).command)
      .toBe(await installerStatusLineCommand(customConfigDir, home));
  });

  it('leaves a statusLine owned by another tool unchanged', () => {
    const { home, customConfigDir } = makeHome();
    mkdirSync(customConfigDir, { recursive: true });
    const foreign = { type: 'command', command: 'my-statusline --compact' };
    writeFileSync(join(customConfigDir, 'settings.json'), JSON.stringify({ statusLine: foreign }));

    runSetup(customConfigDir, home);

    expect(readSettings(customConfigDir).statusLine).toEqual(foreign);
  });

  it('fails without touching settings.json when it is not valid JSON', () => {
    const { home, customConfigDir } = makeHome();
    mkdirSync(customConfigDir, { recursive: true });
    writeFileSync(join(customConfigDir, 'settings.json'), '{ not json');

    expect(() => runSetup(customConfigDir, home)).toThrow();
    expect(readFileSync(join(customConfigDir, 'settings.json'), 'utf-8')).toBe('{ not json');
  });
});
