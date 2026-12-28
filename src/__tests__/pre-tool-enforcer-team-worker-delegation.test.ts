/**
 * Team worker delegation deny of scripts/pre-tool-enforcer.mjs: a worker named by OMC_TEAM_WORKER or by OMX_TEAM_WORKER cannot
 * spawn sub-agents through Task or Agent. Each hook run gets its own temporary home, state and log directories.
 */

import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const WORKER = 'demo-team/worker-1';
const REFUSAL = `Worker ${WORKER} cannot spawn/delegate Task/Agent calls in worker mode.`;

let tmp = '';
let homeDir = '';
let projectDir = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'team-worker-delegation-'));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  for (const dir of [join(homeDir, '.claude'), projectDir, join(tmp, 'state'), join(tmp, 'logs')]) {
    mkdirSync(dir, { recursive: true });
  }
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// One PreToolUse run of the enforcer for a delegation tool call. A variable given as undefined is removed from the environment.
function runDelegationCall(toolName: string, extra: Record<string, string | undefined>): string | undefined {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|OMX_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    OMC_STATE_DIR: join(tmp, 'state'),
    OMC_JEV_LOG_DIR: join(tmp, 'logs'),
    OMC_JEV_QUIET: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const payload = {
    session_id: 'team-worker-delegation',
    cwd: projectDir,
    tool_name: toolName,
    tool_input: { subagent_type: 'general-purpose', description: 'Nested spawn', prompt: 'Do the subtask on your own' },
  };
  const result = spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env,
  });
  expect(result.status).toBe(0);
  const output = JSON.parse(result.stdout.trim() || '{}') as {
    hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
  };
  if (output.hookSpecificOutput?.permissionDecision !== 'deny') return undefined;
  return output.hookSpecificOutput.permissionDecisionReason;
}

describe('team worker delegation deny (pre-tool-enforcer.mjs)', () => {
  it('denies Task and Agent for a worker named by OMC_TEAM_WORKER', () => {
    for (const tool of ['Task', 'Agent']) {
      expect(runDelegationCall(tool, { OMC_TEAM_WORKER: WORKER, OMX_TEAM_WORKER: undefined })).toContain(REFUSAL);
    }
  });

  it('denies Task and Agent for a worker named only by OMX_TEAM_WORKER', () => {
    for (const tool of ['Task', 'Agent']) {
      expect(runDelegationCall(tool, { OMC_TEAM_WORKER: undefined, OMX_TEAM_WORKER: WORKER })).toContain(REFUSAL);
    }
  });

  it('an empty OMC_TEAM_WORKER falls back to OMX_TEAM_WORKER', () => {
    expect(runDelegationCall('Agent', { OMC_TEAM_WORKER: '', OMX_TEAM_WORKER: WORKER })).toContain(REFUSAL);
  });

  it('does not refuse Task or Agent outside a team worker', () => {
    for (const tool of ['Task', 'Agent']) {
      expect(runDelegationCall(tool, { OMC_TEAM_WORKER: undefined, OMX_TEAM_WORKER: undefined })).toBeUndefined();
    }
  });
});
