import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { delimiter, join } from 'path';
import {
  buildWorkerArgv,
  getContract,
  getPromptModeArgs,
  resolveDefaultWorkerModel,
  resolveValidatedBinaryPath,
  validateCliAvailable,
} from '../model-contract.js';
import { resolveRoleAssignment } from '../stage-router.js';
import { BUILTIN_AGENT_TYPES } from '../providers.js';
import type { PluginConfig } from '../../shared/types.js';

const NEW_PROVIDERS = ['opencode', 'blackbox', 'openhands'] as const;

const tempDirs: string[] = [];

// Captured before any test stubs HOME.
const REAL_HOME = homedir();

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// A binary the PATH check must accept cannot sit under the temp dir: resolveBinaryPath refuses /tmp and /var/tmp
// (UNTRUSTED_PATH_PATTERNS), so such a fixture would read as "not found".
function homeDir(prefix: string): string {
  const dir = mkdtempSync(join(REAL_HOME, prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFakeBinary(dir: string, name: string): string {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const binPath = join(binDir, name);
  writeFileSync(binPath, '#!/bin/sh\necho "fake"\nexit 0\n', 'utf8');
  chmodSync(binPath, 0o755);
  return binDir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('external CLI providers opencode, blackbox and openhands', () => {
  it('adds the three providers to the built-in list', () => {
    expect([...BUILTIN_AGENT_TYPES]).toEqual([
      'claude', 'codex', 'gemini', 'grok', 'cursor', 'antigravity', ...NEW_PROVIDERS,
    ]);
  });

  it('maps each provider to its binary and gives an install hint', () => {
    expect(getContract('opencode').binary).toBe('opencode');
    expect(getContract('blackbox').binary).toBe('blackbox');
    expect(getContract('openhands').binary).toBe('openhands');
    for (const provider of NEW_PROVIDERS) {
      expect(getContract(provider).installInstructions).toContain(provider);
    }
  });

  it('keeps opencode as a persistent pane and runs openhands one-shot with -t after its start arguments', () => {
    expect(getContract('opencode').supportsPromptMode).toBe(false);
    expect(getContract('openhands').supportsPromptMode).toBe(true);
    expect(getPromptModeArgs('openhands', 'zrob X')).toEqual(['-t', 'zrob X']);

    const argv = buildWorkerArgv('openhands', { teamName: 'team-a', workerName: 'worker-1', cwd: tempDir('omc-team-oh-') });
    expect(argv.slice(1)).toEqual(['--headless', '--json', '--exit-without-confirmation']);
  });

  it('starts blackbox interactively with --yolo', () => {
    const argv = buildWorkerArgv('blackbox', { teamName: 'team-a', workerName: 'worker-1', cwd: tempDir('omc-team-bb-') });
    expect(argv.slice(1)).toEqual(['--yolo']);
  });

  it('reads the openhands answer from the FinishAction event of the worker output', () => {
    const raw = ['+------+', '{"kind":"ActionEvent","action":{"kind":"FinishAction","message":"OK-1"}}', 'Goodbye!'].join('\n');
    expect(getContract('openhands').parseOutput(raw)).toBe('OK-1');
    expect(getContract('openhands').parseOutput('no json here')).toBe('no json here');
  });

  it('reports the install hint when the opencode binary is not on PATH', () => {
    vi.stubEnv('PATH', tempDir('omc-team-empty-'));
    expect(() => validateCliAvailable('opencode')).toThrow(/CLI agent 'opencode' not found\. Install/);
  });

  it('refuses openhands without ~/.openhands/settings.json and names the file', () => {
    const home = tempDir('omc-team-oh-home-');
    const binDir = writeFakeBinary(tempDir('omc-team-oh-bin-'), 'openhands');
    vi.stubEnv('HOME', home);
    vi.stubEnv('PATH', `${binDir}${delimiter}${process.env.PATH ?? ''}`);
    expect(() => validateCliAvailable('openhands')).toThrow(/settings\.json/);
  });

  it('accepts openhands when ~/.openhands/settings.json exists', () => {
    const home = tempDir('omc-team-oh-ok-home-');
    mkdirSync(join(home, '.openhands'), { recursive: true });
    writeFileSync(join(home, '.openhands', 'settings.json'), '{}', 'utf8');
    const binDir = writeFakeBinary(homeDir('.omc-team-oh-ok-bin-'), 'openhands');
    vi.stubEnv('HOME', home);
    vi.stubEnv('PATH', `${binDir}${delimiter}${process.env.PATH ?? ''}`);
    expect(() => validateCliAvailable('openhands')).not.toThrow();
  });

  it('refuses openhands on the launch path without ~/.openhands/settings.json', () => {
    const home = tempDir('omc-team-oh-launch-home-');
    const binDir = writeFakeBinary(tempDir('omc-team-oh-launch-bin-'), 'openhands');
    vi.stubEnv('HOME', home);
    vi.stubEnv('PATH', `${binDir}${delimiter}${process.env.PATH ?? ''}`);
    expect(() => resolveValidatedBinaryPath('openhands')).toThrow(/settings\.json/);
  });

  it('tells the user that opencode permissions are set in its own config', () => {
    expect(getContract('opencode').installInstructions).toMatch(/permission/);
  });

  it('does not give the new providers the gemini default model', () => {
    for (const provider of NEW_PROVIDERS) {
      expect(resolveDefaultWorkerModel(provider, {}, {})).toBeUndefined();
      const cfg = { team: { roleRouting: { executor: { provider } } } } as unknown as PluginConfig;
      expect(resolveRoleAssignment('executor', cfg).model).toBe('');
    }
  });

  it('takes the new providers default model from externalModels.defaults', () => {
    const cfg = {
      team: { roleRouting: { executor: { provider: 'opencode' } } },
      externalModels: { defaults: { opencodeModel: 'provider/model-x' } },
    } as unknown as PluginConfig;
    expect(resolveRoleAssignment('executor', cfg).model).toBe('provider/model-x');
  });
});
