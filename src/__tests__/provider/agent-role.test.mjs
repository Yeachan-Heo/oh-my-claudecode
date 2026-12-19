/* global process */
// Subagent roles for the account pool: the role a SubagentStart hook writes for an agent, and the file the gateway reads
// for it. The hook runs for real (scripts/subagent-tracker.mjs) with HOME and the working directory inside a temp directory.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { makeTmp } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const LIB = fileURLToPath(new URL('../../../scripts/provider/lib/', import.meta.url));
const roles = require(join(LIB, 'agent-role.cjs'));
const HOOK = fileURLToPath(new URL('../../../scripts/subagent-tracker.mjs', import.meta.url));

// Runs the SubagentStart hook once with the payload on stdin; resolves to its exit code.
function startHook(env, cwd, payload) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [HOOK, 'start'], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.resume();
    child.stderr.resume();
    child.on('error', fail);
    child.on('exit', (code) => done(code));
    child.stdin.end(JSON.stringify(payload));
  });
}

describe.skipIf(process.platform === 'win32')('subagent roles for the account pool', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('provider-agent-role-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  it('takes the role from the part of the agent type after the last colon, and reads no role from an empty type', () => {
    expect(roles.roleOf('oh-my-claudecode:executor')).toBe('executor');
    expect(roles.roleOf('my-plugin:team:reviewer')).toBe('reviewer');
    expect(roles.roleOf('critic')).toBe('critic');
    expect(roles.roleOf('oh-my-claudecode:')).toBeNull();
    expect(roles.roleOf('  ')).toBeNull();
    expect(roles.roleOf(undefined)).toBeNull();
  });

  it('writes one 0600 file per agent, reads its role back, and reads an agent without a file as null', () => {
    const accounts = join(tmp.dir, 'write', 'accounts');
    expect(roles.writeAgentRole(accounts, 'sess-1', 'agent-a', 'executor')).toBe(true);
    expect(roles.readAgentRole(accounts, 'sess-1', 'agent-a')).toBe('executor');
    expect(roles.readAgentRole(accounts, 'sess-1', 'agent-b')).toBeNull();
    expect(statSync(join(accounts, 'agents', 'sess-1', 'agent-a.json')).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(accounts, 'agents', 'sess-1'))).toEqual(['agent-a.json']);
  });

  it('refuses ids that are not plain names and a missing role, and writes nothing for them', () => {
    const accounts = join(tmp.dir, 'refuse', 'accounts');
    expect(roles.writeAgentRole(accounts, '../sess', 'agent-a', 'executor')).toBe(false);
    expect(roles.writeAgentRole(accounts, 'sess-1', 'a/b', 'executor')).toBe(false);
    expect(roles.writeAgentRole(accounts, 'sess-1', 'agent-a', null)).toBe(false);
    expect(roles.readAgentRole(accounts, '..', 'agent-a')).toBeNull();
    expect(existsSync(accounts)).toBe(false);
  });

  it('13 parallel SubagentStart hooks of one session leave 13 of 13 agent files, each with its role', async () => {
    const work = join(tmp.dir, 'parallel');
    const cwd = join(work, 'cwd');
    mkdirSync(cwd, { recursive: true });
    const env = { PATH: process.env.PATH, HOME: join(work, 'home'), OMC_PROVIDER_STATE_DIR: join(work, 'state') };
    const ids = Array.from({ length: 13 }, (_, i) => `agent-${i}`);
    const codes = await Promise.all(
      ids.map((agent) => startHook(env, cwd, { hook_event_name: 'SubagentStart', session_id: 'sess-1', agent_id: agent, agent_type: 'oh-my-claudecode:executor' })),
    );
    expect(codes).toEqual(Array(13).fill(0));
    const accounts = join(work, 'state', 'accounts');
    expect(readdirSync(join(accounts, 'agents', 'sess-1')).sort()).toEqual(ids.map((agent) => `${agent}.json`).sort());
    for (const agent of ids) expect(roles.readAgentRole(accounts, 'sess-1', agent)).toBe('executor');
  }, 60000);
});
