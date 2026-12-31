import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { explicitWorkerRole } from '../scaling.js';

// A worker's OMC_TEAM_ROLE reaches it through three connections: the start, the recovery and the scale-up. Each one passes
// the role to getWorkerEnv and to the worker's protocol files, and each source is checked here with whitespace collapsed
// (the same source check as tmux-session.herdr-arms.test.ts), so cutting one connection fails this file.
const runtimeSource = readFileSync(new URL('../runtime-v2.ts', import.meta.url), 'utf8').replace(/\s+/g, ' ');
const scalingSource = readFileSync(new URL('../scaling.ts', import.meta.url), 'utf8').replace(/\s+/g, ' ');

describe('scale-up role of the owned tasks', () => {
  it('a task without a role gives no role, whatever its text says', () => {
    expect(explicitWorkerRole([{ role: undefined }])).toBeUndefined();
  });

  it('a task that names a role gives that role', () => {
    expect(explicitWorkerRole([{ role: 'code-reviewer' }])).toBe('code-reviewer');
  });

  it('owned tasks that name different roles, or a role and none, give no role', () => {
    expect(explicitWorkerRole([{ role: 'architect' }, { role: 'executor' }])).toBeUndefined();
    expect(explicitWorkerRole([{ role: 'executor' }, {}])).toBeUndefined();
  });

  it('owned tasks that all name one role give that role', () => {
    expect(explicitWorkerRole([{ role: 'executor' }, { role: 'executor' }])).toBe('executor');
  });
});

describe('start, recovery and scale-up connections of the role', () => {
  it('start: the role reaches the child env, the persisted record and the protocol overlay', () => {
    expect(runtimeSource).toMatch(/getModelWorkerEnv\([^;]*?process\.env, opts\.permissionRole,/);
    expect(runtimeSource).toContain('? { permissionRole: prepared.permissionRole } : {})');
    expect(runtimeSource).toContain('permission_role: preparedLaunches.get(wName)!.permissionRole');
    expect(runtimeSource).toContain('readOnlyRole: isReadOnlyTeamWorker(prepared.agentType, prepared.permissionRole)');
  });

  it('recovery: the role recorded on the worker reaches the child env', () => {
    expect(runtimeSource).toContain('const env: NodeJS.ProcessEnv = { ...process.env }; for (const [key, value] of Object.entries(worker.launch_env ?? {})) { if (env[key] === undefined) env[key] = value; }');
    expect(runtimeSource).toMatch(
      /getModelWorkerEnv\(\s*input\.teamName,\s*sagaInput\.workerName,\s*agentType,\s*withPrFlowEnv\(env, recoveryConfig\?\.pr_flow_base_branch\),\s*worker\.permission_role,\s*worker\.read_guard \?\?/,
    );
  });

  it('scale-up: the role of the owned tasks reaches the child env, the persisted record and the protocol overlay', () => {
    expect(scalingSource).toContain('const permissionRole = explicitWorkerRole(workerTasks);');
    expect(scalingSource).toMatch(
      /getModelWorkerEnv\(\s*sanitized,\s*workerName,\s*workerAgentType,\s*withPrFlowEnv\(env, config\.pr_flow_base_branch\),\s*permissionRole,/,
    );
    expect(scalingSource).toContain('readOnlyRole: isReadOnlyTeamWorker(workerAgentType, permissionRole)');
  });
});
