// Each occupancy probe starts powershell.exe on Windows, so the cleanup helper of SessionStart must probe rarely (#6443).
import { spawn } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { publishCacheOccupancy } from '../../../scripts/lib/cache-occupancy.mjs';
import { provisionStandaloneStateLockBridge } from '../index.js';
import { copyHookLibDir } from '../../__tests__/helpers/hook-lib.js';

// The template runs from its installed layout: the hook files next to a copy of the shared library.
const repoRoot = process.cwd();
const installed = mkdtempSync(join(tmpdir(), 'omc-occupancy-template-'));
const installedHooks = join(installed, 'templates', 'hooks');
copyHookLibDir(join(installedHooks, 'lib'));
cpSync(join(repoRoot, 'templates', 'hooks'), installedHooks, { recursive: true });
copyFileSync(join(repoRoot, 'package.json'), join(installed, 'package.json'));
provisionStandaloneStateLockBridge(repoRoot, join(installedHooks, 'lib', 'state-lock.mjs'));

const roots: string[] = [];

afterAll(() => {
  rmSync(installed, { recursive: true, force: true });
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Runs the helper at its default probe interval until it exits, and counts how often it read the occupancy registry. */
async function probesOf(script: string, olderRootActive: boolean, stabilizationMs: number, lifetimeMs: number): Promise<number> {
  const base = mkdtempSync(join(tmpdir(), 'omc-occupancy-probes-'));
  roots.push(base);
  const configDir = join(base, '.claude');
  const plugins = join(base, 'plugin-cache', 'oh-my-claudecode');
  const omcRoot = join(base, 'project', '.omc');
  const log = join(base, 'probes.log');
  const preload = join(base, 'count-probes.mjs');
  mkdirSync(join(omcRoot, 'state'), { recursive: true });
  mkdirSync(join(configDir, '.omc', 'cache-occupancy'), { recursive: true });
  if (olderRootActive) expect(publishCacheOccupancy(join(plugins, 'older'), configDir, process.pid)).toBe(true);
  writeFileSync(preload, [
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const readdirSync = fs.readdirSync;',
    'fs.readdirSync = (path, ...rest) => {',
    "  if (String(path).endsWith('cache-occupancy')) fs.appendFileSync(process.env.PROBE_LOG, 'probe\\n');",
    '  return readdirSync(path, ...rest);',
    '};',
    'syncBuiltinESMExports();',
    '',
  ].join('\n'));
  const child = spawn(process.execPath, [
    '--import', pathToFileURL(preload).href, script,
    '--stabilize-legacy-tool-failure-state', omcRoot, String(stabilizationMs), String(lifetimeMs),
  ], {
    stdio: 'ignore',
    env: {
      ...process.env,
      HOME: base,
      USERPROFILE: base,
      CLAUDE_CONFIG_DIR: configDir,
      CLAUDE_PLUGIN_ROOT: join(plugins, 'current'),
      OMC_HOOK_BACKGROUND_CHILD: '1',
      PROBE_LOG: log,
    },
  });
  const code = await new Promise((done, fail) => {
    child.once('error', fail);
    child.once('exit', done);
  });
  expect(code).toBe(0);
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0;
}

describe.each([
  ['the plugin script', join(repoRoot, 'scripts', 'session-start.mjs')],
  ['the installed template', join(installedHooks, 'session-start.mjs')],
])('occupancy probes of the cleanup helper in %s', (_name, script) => {
  it('does not probe during the quiet period while no older plugin root is active', async () => {
    // At the start, once it holds the lock, and before it exits.
    expect(await probesOf(script, false, 6500, 30_000)).toBe(3);
  }, 40_000);

  it('does not probe an active older plugin root every few seconds', async () => {
    // At the start and once it holds the lock; the next one is due after a minute.
    expect(await probesOf(script, true, 500, 7000)).toBe(2);
  }, 40_000);
});
