import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMobileDisable, runMobileDoctor, runMobileEnable } from '../commands/mobile.js';
import type { IntakeRunner } from '../commands/intake.js';

// Literal on purpose: the test must fail when the pinned version changes, not follow the constant.
const PINNED_PACKAGE = '@qwen-code/mobile-mcp@0.1.5';
const MOBILE_ENTRY = { command: 'npx', args: ['-y', PINNED_PACKAGE] };

function runnerWith(exitCodes: Record<string, number>): { runner: IntakeRunner; calls: string[] } {
  const calls: string[] = [];
  const runner: IntakeRunner = (cmd, args) => {
    const key = [cmd, ...args].join(' ');
    calls.push(key);
    const status = exitCodes[key] ?? 0;
    return { status, stdout: status === 0 ? 'ok\n' : '', stderr: status === 0 ? '' : 'not found' };
  };
  return { runner, calls };
}

describe('omc mobile', () => {
  let root: string;
  let bin: string;
  let callLog: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  const registryPath = (): string => join(root, 'omc', 'mcp-registry.json');
  const claudeConfigPath = (): string => join(root, '.claude.json');
  const projectConfigPath = (): string => join(root, 'project', '.mcp.json');

  function fakeTool(name: string): void {
    writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, name), 0o755);
  }

  function fakeAdbUnder(sdkRoot: string): void {
    mkdirSync(join(sdkRoot, 'platform-tools'), { recursive: true });
    writeFileSync(join(sdkRoot, 'platform-tools', 'adb'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(sdkRoot, 'platform-tools', 'adb'), 0o755);
  }

  function claudeCalls(): string[][] {
    if (!existsSync(callLog)) return [];
    return readFileSync(callLog, 'utf8')
      .split('---\n')
      .filter((block) => block.length > 0)
      .map((block) => block.trimEnd().split('\n'));
  }

  function printed(): string {
    return [...logSpy.mock.calls, ...errorSpy.mock.calls].map((call) => call.join(' ')).join('\n');
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-mobile-'));
    callLog = join(root, 'claude-calls.log');
    bin = join(root, 'bin');
    mkdirSync(bin);
    mkdirSync(join(root, 'project'));
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done >> '${callLog}'\necho '---' >> '${callLog}'\n`);
    chmodSync(join(bin, 'claude'), 0o755);
    fakeTool('adb');
    // `which` is the lookup the enable check runs. PATH holds only the fake bin, so a real adb or xcrun on the host cannot count.
    symlinkSync(execFileSync('which', ['which'], { encoding: 'utf8' }).trim(), join(bin, 'which'));

    vi.stubEnv('PATH', bin);
    vi.stubEnv('ANDROID_HOME', '');
    vi.stubEnv('ANDROID_SDK_ROOT', '');
    // Empty folders: the default SDK locations the server checks must not exist on the developer's machine.
    vi.stubEnv('HOME', join(root, 'home'));
    vi.stubEnv('LOCALAPPDATA', join(root, 'localappdata'));
    vi.stubEnv('OMC_MCP_REGISTRY_PATH', registryPath());
    vi.stubEnv('CLAUDE_MCP_CONFIG_PATH', claudeConfigPath());
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, '.claude'));
    vi.stubEnv('CODEX_HOME', join(root, '.codex'));
    vi.stubEnv('OMC_HOME', join(root, '.omc'));
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'project'));
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  describe('enable', () => {
    it('refuses when neither adb nor xcrun is on PATH, names the install, and writes nothing', async () => {
      rmSync(join(bin, 'adb'));

      const code = await runMobileEnable({});

      expect(code).toBe(1);
      expect(printed()).toContain('adb was not found on PATH');
      expect(printed()).toContain('Nothing was changed.');
      expect(claudeCalls()).toEqual([]);
      expect(existsSync(registryPath())).toBe(false);
    });

    it('on macOS refuses when neither adb nor xcrun is on PATH', async () => {
      rmSync(join(bin, 'adb'));

      const code = await runMobileEnable({}, 'darwin');

      expect(code).toBe(1);
      expect(printed()).toContain('Neither adb nor xcrun was found on PATH');
      expect(claudeCalls()).toEqual([]);
    });

    it('accepts adb on PATH alone', async () => {
      const code = await runMobileEnable({});

      expect(code).toBe(0);
      expect(claudeCalls()).toHaveLength(1);
    });

    it('on macOS accepts xcrun alone', async () => {
      rmSync(join(bin, 'adb'));
      fakeTool('xcrun');

      expect(await runMobileEnable({}, 'darwin')).toBe(0);
    });

    it('on Linux does not consider xcrun, so xcrun alone is refused', async () => {
      rmSync(join(bin, 'adb'));
      fakeTool('xcrun');

      expect(await runMobileEnable({}, 'linux')).toBe(1);
      expect(claudeCalls()).toEqual([]);
    });

    it('accepts adb only under ANDROID_HOME/platform-tools, the folder the server reads', async () => {
      rmSync(join(bin, 'adb'));
      const sdk = join(root, 'sdk');
      fakeAdbUnder(sdk);
      vi.stubEnv('ANDROID_HOME', sdk);

      expect(await runMobileEnable({})).toBe(0);
      expect(claudeCalls()).toHaveLength(1);
    });

    it('on macOS accepts adb only under ~/Library/Android/sdk/platform-tools, the default SDK folder the server checks', async () => {
      rmSync(join(bin, 'adb'));
      const home = join(root, 'home');
      fakeAdbUnder(join(home, 'Library', 'Android', 'sdk'));
      vi.stubEnv('HOME', home);

      expect(await runMobileEnable({}, 'darwin')).toBe(0);
      expect(claudeCalls()).toHaveLength(1);
    });

    it('on Windows accepts adb.exe only under %LOCALAPPDATA%\\Android\\Sdk\\platform-tools, the default SDK folder the server checks', async () => {
      rmSync(join(bin, 'adb'));
      const localAppData = join(root, 'localappdata');
      const platformTools = join(localAppData, 'Android', 'Sdk', 'platform-tools');
      mkdirSync(platformTools, { recursive: true });
      writeFileSync(join(platformTools, 'adb.exe'), '');
      vi.stubEnv('LOCALAPPDATA', localAppData);

      expect(await runMobileEnable({}, 'win32')).toBe(0);
      expect(claudeCalls()).toHaveLength(1);
    });

    it('refuses adb only under ANDROID_SDK_ROOT and says that folder must be on PATH', async () => {
      rmSync(join(bin, 'adb'));
      const sdk = join(root, 'sdk-root');
      fakeAdbUnder(sdk);
      vi.stubEnv('ANDROID_SDK_ROOT', sdk);

      const code = await runMobileEnable({});

      expect(code).toBe(1);
      expect(printed()).toContain(`put ${join(sdk, 'platform-tools')} on PATH`);
      expect(claudeCalls()).toEqual([]);
    });

    it('refuses when ANDROID_HOME lacks adb, even with adb on PATH, because the server ignores PATH then', async () => {
      vi.stubEnv('ANDROID_HOME', join(root, 'empty-sdk'));

      const code = await runMobileEnable({});

      expect(code).toBe(1);
      expect(printed()).toContain('ANDROID_HOME is set to');
      expect(claudeCalls()).toEqual([]);
    });

    it('keeps an existing project entry when the refusal is for a missing tool', async () => {
      const before = JSON.stringify({ mcpServers: { mobile: { command: 'custom' } } });
      writeFileSync(projectConfigPath(), before);
      rmSync(join(bin, 'adb'));

      const code = await runMobileEnable({ force: true });

      expect(code).toBe(1);
      expect(readFileSync(projectConfigPath(), 'utf8')).toBe(before);
      expect(claudeCalls()).toEqual([]);
    });

    it('keeps an existing user registry entry when the refusal is for a missing tool', async () => {
      mkdirSync(join(root, 'omc'), { recursive: true });
      const before = JSON.stringify({ mobile: { command: 'custom' } });
      writeFileSync(registryPath(), before);
      rmSync(join(bin, 'adb'));

      const code = await runMobileEnable({ scope: 'user', force: true });

      expect(code).toBe(1);
      expect(readFileSync(registryPath(), 'utf8')).toBe(before);
    });

    it('writes one claude add-json call in project scope by default, with the pinned npx entry', async () => {
      const code = await runMobileEnable({});

      expect(code).toBe(0);
      const calls = claudeCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0].slice(0, 5)).toEqual(['mcp', 'add-json', '--scope', 'project', 'mobile']);
      expect(JSON.parse(calls[0][5])).toEqual(MOBILE_ENTRY);
      expect(existsSync(registryPath())).toBe(false);
    });

    it('adds the coordinate-space variable with --normalized and no env without it', async () => {
      await runMobileEnable({ normalized: true });

      expect(JSON.parse(claudeCalls()[0][5])).toEqual({ ...MOBILE_ENTRY, env: { MOBILE_MCP_COORDINATE_SPACE: '1' } });
    });

    it('with --scope user writes the OMC registry, keeps other entries and does not call claude', async () => {
      mkdirSync(join(root, 'omc'), { recursive: true });
      writeFileSync(registryPath(), JSON.stringify({ other: { command: 'node', args: ['x.js'] } }));

      const code = await runMobileEnable({ scope: 'user' });

      expect(code).toBe(0);
      // The registry adds the startup timeout that an npx launcher entry gets.
      expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({ other: { command: 'node', args: ['x.js'] }, mobile: { ...MOBILE_ENTRY, timeout: 15 } });
      expect(claudeCalls()).toEqual([]);
    });

    it('refuses a second enable without --force and changes nothing', async () => {
      writeFileSync(projectConfigPath(), JSON.stringify({ mcpServers: { mobile: { command: 'custom' } } }));

      const code = await runMobileEnable({});

      expect(code).toBe(1);
      expect(claudeCalls()).toEqual([]);
      expect(printed()).toContain('--force');
    });

    it('with --force removes the existing project entry first, then adds the new one', async () => {
      writeFileSync(projectConfigPath(), JSON.stringify({ mcpServers: { mobile: { command: 'custom' } } }));

      const code = await runMobileEnable({ force: true });

      expect(code).toBe(0);
      const calls = claudeCalls();
      expect(calls).toHaveLength(2);
      expect(calls[0]).toEqual(['mcp', 'remove', '--scope', 'project', 'mobile']);
      expect(calls[1].slice(0, 5)).toEqual(['mcp', 'add-json', '--scope', 'project', 'mobile']);
      expect(JSON.parse(calls[1][5])).toEqual(MOBILE_ENTRY);
    });

    it('with --scope user and --force replaces the registry entry', async () => {
      mkdirSync(join(root, 'omc'), { recursive: true });
      writeFileSync(registryPath(), JSON.stringify({ mobile: { command: 'custom' } }));

      const code = await runMobileEnable({ scope: 'user', force: true });

      expect(code).toBe(0);
      expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({ mobile: { ...MOBILE_ENTRY, timeout: 15 } });
    });

    it('refuses a user-scope enable over an entry the registry normalizer drops, and keeps the file as it was', async () => {
      mkdirSync(join(root, 'omc'), { recursive: true });
      const before = JSON.stringify({ mobile: { args: ['custom'] } });
      writeFileSync(registryPath(), before);

      const code = await runMobileEnable({ scope: 'user' });

      expect(code).toBe(1);
      expect(readFileSync(registryPath(), 'utf8')).toBe(before);
      expect(printed()).toContain('--force');
    });

    it('reports Replaced for a user-scope --force', async () => {
      mkdirSync(join(root, 'omc'), { recursive: true });
      writeFileSync(registryPath(), JSON.stringify({ mobile: { command: 'custom' } }));

      await runMobileEnable({ scope: 'user', force: true });

      expect(printed()).toContain('Replaced mobile');
      expect(printed()).not.toContain('Added mobile');
    });

    it('restores the old project entry when the new one cannot be added', async () => {
      writeFileSync(projectConfigPath(), JSON.stringify({ mcpServers: { mobile: { command: 'custom' } } }));
      writeFileSync(join(root, 'bin', 'claude'), `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done >> '${callLog}'\necho '---' >> '${callLog}'\ncase "$*" in *'${PINNED_PACKAGE}'*) echo 'add failed' >&2; exit 1 ;; esac\n`);

      const code = await runMobileEnable({ force: true });

      expect(code).toBe(1);
      const restore = claudeCalls().find((call) => call[0] === 'mcp' && call[1] === 'add-json' && call[4] === 'mobile' && call[5]?.includes('"custom"'));
      expect(restore).toBeDefined();
    });

    it('refuses a second user-scope enable without --force and keeps the registry as it was', async () => {
      mkdirSync(join(root, 'omc'), { recursive: true });
      writeFileSync(registryPath(), JSON.stringify({ mobile: { command: 'custom' } }));

      const code = await runMobileEnable({ scope: 'user' });

      expect(code).toBe(1);
      expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({ mobile: { command: 'custom' } });
    });

    it('refuses a user-scope enable when the Claude config already holds a mobile entry, and keeps both files', async () => {
      mkdirSync(join(root, 'omc'), { recursive: true });
      const registryBefore = JSON.stringify({ other: { command: 'node', args: ['x.js'] } });
      writeFileSync(registryPath(), registryBefore);
      const before = JSON.stringify({ mcpServers: { mobile: { command: 'custom' } } });
      writeFileSync(claudeConfigPath(), before);

      const code = await runMobileEnable({ scope: 'user' });

      expect(code).toBe(1);
      expect(printed()).toContain('--force');
      expect(readFileSync(claudeConfigPath(), 'utf8')).toBe(before);
      expect(readFileSync(registryPath(), 'utf8')).toBe(registryBefore);
    });

    it('with --scope user and --force replaces a mobile entry that only the Claude config holds', async () => {
      mkdirSync(join(root, 'omc'), { recursive: true });
      writeFileSync(registryPath(), JSON.stringify({ other: { command: 'node', args: ['x.js'] } }));
      writeFileSync(claudeConfigPath(), JSON.stringify({ mcpServers: { mobile: { command: 'custom' } } }));

      const code = await runMobileEnable({ scope: 'user', force: true });

      expect(code).toBe(0);
      expect(printed()).toContain('Replaced mobile');
      expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({ other: { command: 'node', args: ['x.js'] }, mobile: { ...MOBILE_ENTRY, timeout: 15 } });
    });

    it('exits 1 and names the Claude config when the registry is written but the corrupt Claude config cannot be synced', async () => {
      mkdirSync(join(root, 'omc'), { recursive: true });
      writeFileSync(registryPath(), JSON.stringify({ other: { command: 'node', args: ['x.js'] } }));
      const corrupt = '{ not json';
      writeFileSync(claudeConfigPath(), corrupt);

      const code = await runMobileEnable({ scope: 'user' });

      expect(code).toBe(1);
      expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toHaveProperty('mobile');
      expect(readFileSync(claudeConfigPath(), 'utf8')).toBe(corrupt);
      expect(printed()).toContain(`NOT synced to:\n  ${claudeConfigPath()}: not valid JSON, left unchanged`);
      expect(printed()).not.toContain('synced Claude and Codex config');
    });

    it('refuses a user-scope enable over a corrupt Claude config with no registry, and writes nothing', async () => {
      const corrupt = '{ not json';
      writeFileSync(claudeConfigPath(), corrupt);

      const code = await runMobileEnable({ scope: 'user' });

      expect(code).toBe(1);
      expect(existsSync(registryPath())).toBe(false);
      expect(readFileSync(claudeConfigPath(), 'utf8')).toBe(corrupt);
      expect(printed()).toContain('is not valid JSON, so the registry cannot be bootstrapped');
    });

    it('with --scope user and --force exits 1 and names config.toml when a manual Codex mobile table keeps the entry out of Codex', async () => {
      mkdirSync(join(root, '.codex'), { recursive: true });
      writeFileSync(join(root, '.codex', 'config.toml'), '[mcp_servers.mobile]\ncommand = "manual"\n');

      const code = await runMobileEnable({ scope: 'user', force: true });

      expect(code).toBe(1);
      expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toHaveProperty('mobile');
      expect(printed()).toContain('manual [mcp_servers.mobile] table kept, no entry written');
    });

    it('refuses a user-scope enable over a manual Codex mobile table without --force, names the file and says to remove the table by hand', async () => {
      mkdirSync(join(root, '.codex'), { recursive: true });
      writeFileSync(join(root, '.codex', 'config.toml'), '[mcp_servers.mobile]\ncommand = "manual"\n');

      const code = await runMobileEnable({ scope: 'user' });

      expect(code).toBe(1);
      expect(existsSync(registryPath())).toBe(false);
      expect(printed()).toContain('config.toml');
      expect(printed()).toContain('remove that table by hand');
      expect(printed()).not.toContain('pass --force');
    });
  });

  describe('disable', () => {
    it('with --scope user says when the entry stays in the Claude config because OMC does not manage it', async () => {
      writeFileSync(claudeConfigPath(), JSON.stringify({ mcpServers: { mobile: MOBILE_ENTRY } }));

      const code = await runMobileDisable({ scope: 'user' });

      expect(code).toBe(0);
      expect(printed()).toContain('still in the Claude config');
    });

    it('with --scope user removes only the mobile entry from the registry', async () => {
      mkdirSync(join(root, 'omc'), { recursive: true });
      writeFileSync(registryPath(), JSON.stringify({ other: { command: 'node', args: ['x.js'] }, mobile: MOBILE_ENTRY }));

      const code = await runMobileDisable({ scope: 'user' });

      expect(code).toBe(0);
      expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({ other: { command: 'node', args: ['x.js'] } });
      expect(claudeCalls()).toEqual([]);
    });

    it('with --scope project calls claude mcp remove for the mobile entry', async () => {
      writeFileSync(projectConfigPath(), JSON.stringify({ mcpServers: { mobile: MOBILE_ENTRY } }));

      const code = await runMobileDisable({});

      expect(code).toBe(0);
      expect(claudeCalls()).toEqual([['mcp', 'remove', '--scope', 'project', 'mobile']]);
    });

    it('exits 0 and calls nothing when the scope has no mobile entry', async () => {
      const code = await runMobileDisable({});

      expect(code).toBe(0);
      expect(claudeCalls()).toEqual([]);
      expect(existsSync(registryPath())).toBe(false);
    });

    it('with --scope user refuses, instead of reporting nothing to remove, when the Claude config is corrupt and there is no registry', async () => {
      writeFileSync(claudeConfigPath(), '{ not json');

      const code = await runMobileDisable({ scope: 'user' });

      expect(code).toBe(1);
      expect(printed()).toContain('is not valid JSON, so the registry cannot be bootstrapped');
      expect(printed()).not.toContain('nothing to remove');
    });

    it('with --scope user removes the registry entry and exits 1 when the corrupt Claude config still holds mobile', async () => {
      mkdirSync(join(root, 'omc'), { recursive: true });
      writeFileSync(registryPath(), JSON.stringify({ mobile: MOBILE_ENTRY }));
      writeFileSync(claudeConfigPath(), '{ not json');

      const code = await runMobileDisable({ scope: 'user' });

      expect(code).toBe(1);
      expect(JSON.parse(readFileSync(registryPath(), 'utf8'))).toEqual({});
      expect(printed()).toContain(`NOT synced to:\n  ${claudeConfigPath()}: not valid JSON, left unchanged`);
    });

    it('with --scope user removes the Claude entry on a second disable once the corrupt Claude config is repaired, not nothing to remove', async () => {
      expect(await runMobileEnable({ scope: 'user' })).toBe(0);
      writeFileSync(claudeConfigPath(), '{ not json');
      expect(await runMobileDisable({ scope: 'user' })).toBe(1);
      writeFileSync(claudeConfigPath(), JSON.stringify({ mcpServers: { mobile: MOBILE_ENTRY } }));

      const code = await runMobileDisable({ scope: 'user' });

      expect(code).toBe(0);
      expect(JSON.parse(readFileSync(claudeConfigPath(), 'utf8')).mcpServers?.mobile).toBeUndefined();
      expect(printed()).not.toContain('nothing to remove');
    });
  });

  describe('doctor', () => {
    it('prints adb: missing and exits 1 when adb is absent on Android', () => {
      const { runner } = runnerWith({ 'adb version': 127 });

      const code = runMobileDoctor({ platform: 'android' }, runner, 'linux');

      expect(code).toBe(1);
      expect(printed()).toContain('adb: missing');
    });

    it('exits 0 when adb answers and the pinned package resolves', () => {
      const { runner } = runnerWith({});

      const code = runMobileDoctor({}, runner, 'linux');

      expect(code).toBe(0);
      expect(printed()).toContain('adb: ok');
      expect(printed()).not.toContain('warning');
    });

    it('warns and exits 1 when the pinned package does not resolve, because the server cannot start', () => {
      const { runner, calls } = runnerWith({ [`npm view ${PINNED_PACKAGE} version`]: 1 });

      const code = runMobileDoctor({}, runner, 'linux');

      expect(code).toBe(1);
      expect(calls).toContain(`npm view ${PINNED_PACKAGE} version`);
      expect(printed()).toContain(`warning: npm cannot resolve ${PINNED_PACKAGE}`);
    });

    it('on win32, runs the npm check through cmd.exe, as the other npm calls in the repo do', () => {
      vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
      const { runner, calls } = runnerWith({});

      const code = runMobileDoctor({}, runner, 'win32');

      expect(code).toBe(0);
      expect(calls).toContain(`C:\\Windows\\System32\\cmd.exe /d /s /c npm view ${PINNED_PACKAGE} version`);
      expect(calls).not.toContain(`npm view ${PINNED_PACKAGE} version`);
    });

    it('on win32, warns and exits 1 when cmd.exe cannot resolve the pinned package', () => {
      vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
      const { runner } = runnerWith({
        [`C:\\Windows\\System32\\cmd.exe /d /s /c npm view ${PINNED_PACKAGE} version`]: 1,
      });

      const code = runMobileDoctor({}, runner, 'win32');

      expect(code).toBe(1);
      expect(printed()).toContain(`warning: npm cannot resolve ${PINNED_PACKAGE}`);
    });

    it('on macOS, iOS needs xcrun simctl and treats go-ios as optional', () => {
      const { runner } = runnerWith({ 'ios --help': 127 });

      const code = runMobileDoctor({ platform: 'ios' }, runner, 'darwin');

      expect(code).toBe(0);
      expect(printed()).toContain('xcrun simctl: ok');
      expect(printed()).toContain('ios: not found (only needed for real iOS devices)');
    });

    it('on macOS, iOS exits 1 when xcrun simctl is missing', () => {
      const { runner } = runnerWith({ 'xcrun simctl help': 127 });

      const code = runMobileDoctor({ platform: 'ios' }, runner, 'darwin');

      expect(code).toBe(1);
      expect(printed()).toContain('xcrun simctl: missing');
    });

    it('refuses the iOS check on a host that is not macOS', () => {
      const { runner, calls } = runnerWith({});

      const code = runMobileDoctor({ platform: 'ios' }, runner, 'linux');

      expect(code).toBe(1);
      expect(calls).toEqual([]);
      expect(printed()).toContain('macOS');
    });
  });
});
