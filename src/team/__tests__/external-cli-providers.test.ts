import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { delimiter, join, relative } from 'path';
import { validateTeamConfig } from '../../config/loader.js';
import {
  buildWorkerArgv,
  getContract,
  getPromptModeArgs,
  getWorkerEnv,
  resolveDefaultWorkerModel,
  resolveExternalModelsDefaults,
  resolveValidatedBinaryPath,
  validateCliAvailable,
} from '../model-contract.js';
import { validateRevisionedTeamConfig } from '../monitor.js';
import { buildProviderEnvironment } from '../worker-launch-ack.js';
import { parseWorkerLaunchBinaryAttestationFailure } from '../runtime-record-schemas.generated.js';
import { buildResolvedRoutingSnapshot, resolveRoleAssignment } from '../stage-router.js';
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

function openhandsMissing(settings: string): Error {
  return new Error(
    `CLI agent 'openhands' needs ${settings} (its model and key); workers do not receive LLM_MODEL. Create the file with openhands, then start the team again.`,
  );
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

  it('passes the configured opencode model to its argv with --model', () => {
    const argv = buildWorkerArgv('opencode', {
      teamName: 'team-a', workerName: 'worker-1', cwd: tempDir('omc-team-oc-'), model: 'provider/model-x',
    });
    expect(argv.slice(1)).toEqual(['--model', 'provider/model-x']);
  });

  it('refuses a model for blackbox and openhands at argv build instead of dropping it', () => {
    const base = { teamName: 'team-a', workerName: 'worker-1', cwd: tempDir('omc-team-nomodel-') };
    for (const provider of ['blackbox', 'openhands'] as const) {
      expect(() => buildWorkerArgv(provider, { ...base, model: 'provider/model-x' })).toThrow(
        new Error(`CLI agent '${provider}' takes no model option from OMC; its CLI picks the model from its own configuration. Remove the model.`),
      );
    }
  });

  it('refuses a team.roleRouting model for blackbox and openhands at config load', () => {
    for (const provider of ['blackbox', 'openhands'] as const) {
      const cfg = { team: { roleRouting: { executor: { provider, model: 'provider/model-x' } } } } as unknown as PluginConfig;
      expect(() => validateTeamConfig(cfg)).toThrow(new Error(
        `[OMC] team.roleRouting.executor.model: provider "${provider}" takes no model option from OMC; its CLI picks the model from its own configuration. Remove the model`,
      ));
    }
  });

  it('no longer reads blackbox or openhands model defaults from env', () => {
    expect(resolveExternalModelsDefaults(undefined, { OMC_BLACKBOX_DEFAULT_MODEL: 'x', OMC_OPENHANDS_DEFAULT_MODEL: 'y' })).toEqual({});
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

  it('refuses openhands without agent_settings.json under ~/.openhands and names the file', () => {
    const home = homeDir('omc-team-oh-home-');
    const binDir = writeFakeBinary(homeDir('omc-team-oh-bin-'), 'openhands');
    vi.stubEnv('HOME', home);
    vi.stubEnv('OPENHANDS_PERSISTENCE_DIR', '');
    vi.stubEnv('PATH', `${binDir}${delimiter}${process.env.PATH ?? ''}`);
    expect(() => validateCliAvailable('openhands')).toThrow(
      openhandsMissing(join(home, '.openhands', 'agent_settings.json')),
    );
  });

  it('accepts openhands when agent_settings.json exists under OPENHANDS_PERSISTENCE_DIR', () => {
    const persistence = homeDir('omc-team-oh-persist-');
    writeFileSync(join(persistence, 'agent_settings.json'), '{}', 'utf8');
    const binDir = writeFakeBinary(homeDir('omc-team-oh-ok-bin-'), 'openhands');
    vi.stubEnv('OPENHANDS_PERSISTENCE_DIR', persistence);
    vi.stubEnv('PATH', `${binDir}${delimiter}${process.env.PATH ?? ''}`);
    expect(() => validateCliAvailable('openhands')).not.toThrow();
  });

  it('gives the openhands worker the resolved OPENHANDS_PERSISTENCE_DIR and no other provider one', () => {
    const persistence = homeDir('omc-team-oh-worker-');
    writeFileSync(join(persistence, 'agent_settings.json'), '{}', 'utf8');
    const binDir = writeFakeBinary(homeDir('omc-team-oh-worker-bin-'), 'openhands');
    // Relative on purpose: the preflight and the worker must both resolve it against the leader's cwd.
    vi.stubEnv('OPENHANDS_PERSISTENCE_DIR', relative(process.cwd(), persistence));
    vi.stubEnv('PATH', `${binDir}${delimiter}${process.env.PATH ?? ''}`);
    expect(() => validateCliAvailable('openhands')).not.toThrow();

    // The launch path: getWorkerEnv -> provider_env -> buildProviderEnvironment -> the openhands process env.
    const workerEnv = getWorkerEnv('team-a', 'worker-1', 'openhands', process.env);
    expect(workerEnv.OPENHANDS_PERSISTENCE_DIR).toBe(persistence);
    expect(buildProviderEnvironment(workerEnv, process.env, 'linux').OPENHANDS_PERSISTENCE_DIR).toBe(persistence);
    expect(getWorkerEnv('team-a', 'worker-1', 'opencode', process.env)).not.toHaveProperty('OPENHANDS_PERSISTENCE_DIR');
    expect(getWorkerEnv('team-a', 'worker-1', 'claude', process.env)).not.toHaveProperty('OPENHANDS_PERSISTENCE_DIR');
  });

  it('refuses openhands on the launch path without agent_settings.json', () => {
    const home = homeDir('omc-team-oh-launch-home-');
    const binDir = writeFakeBinary(homeDir('omc-team-oh-launch-bin-'), 'openhands');
    vi.stubEnv('HOME', home);
    vi.stubEnv('OPENHANDS_PERSISTENCE_DIR', '');
    vi.stubEnv('PATH', `${binDir}${delimiter}${process.env.PATH ?? ''}`);
    expect(() => resolveValidatedBinaryPath('openhands')).toThrow(
      openhandsMissing(join(home, '.openhands', 'agent_settings.json')),
    );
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

  it('accepts a revisioned team config with opencode and openhands workers, routing and defaults', () => {
    const cfg = {
      team: { roleRouting: { executor: { provider: 'opencode' }, 'code-reviewer': { provider: 'openhands' } } },
      externalModels: { defaults: { opencodeModel: 'provider/model-x' } },
    } as unknown as PluginConfig;
    const config = {
      name: 'team-new-providers',
      task: 'new providers',
      worker_count: 2,
      max_workers: 20,
      workers: [
        {
          name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], worker_cli: 'opencode',
          launch_descriptor: { schema_version: 1, provider: 'opencode', model: 'provider/model-x', binary: 'opencode', args: ['--model', 'provider/model-x'] },
        },
        {
          name: 'worker-2', index: 2, role: 'code-reviewer', assigned_tasks: [], worker_cli: 'openhands',
          launch_descriptor: { schema_version: 1, provider: 'openhands', model: null, binary: 'openhands', args: ['--headless', '--json', '--exit-without-confirmation'] },
        },
      ],
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      created_at: new Date().toISOString(),
      tmux_session: 'team-new-providers:0',
      next_task_id: 1,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      state_revision: 1,
      resolved_routing: buildResolvedRoutingSnapshot(cfg),
      external_models_defaults: { opencodeModel: 'provider/model-x' },
    };
    expect(validateRevisionedTeamConfig(config, 'team-new-providers')).toBe(config);
    expect(validateRevisionedTeamConfig({ ...config, external_models_defaults: { blackboxModel: 'x' } }, 'team-new-providers')).toBeNull();
  });

  it('reads a binary attestation failure record written for opencode', () => {
    const record = {
      schema_version: 1,
      attempt_id: '0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8',
      nonce: '1c2d3e4f-5061-4b72-9c83-a4b5c6d7e8f9',
      instance_id: 'a1b2c3d4-e5f6-7081-92a3-b4c5d6e7f809',
      team_name: 'team-a',
      worker_name: 'worker-1',
      pane_id: '%3',
      provider: 'opencode',
      created_at: '2026-12-22T10:00:00.000Z',
      kind: 'worker_launch_binary_attestation_failed',
      error: 'worker_binary_attestation_failed',
      authority_digest: 'ab'.repeat(32),
      written_at: '2026-12-22T10:00:01.000Z',
    };
    expect(parseWorkerLaunchBinaryAttestationFailure(record)).toEqual(record);
  });
});
