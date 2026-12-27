/* global process */
// Subagent roles for the account pool: the role a SubagentStart hook writes for an agent, and the file the gateway reads
// for it. The hook runs for real (scripts/subagent-tracker.mjs) with HOME and the working directory inside a temp directory.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { makeTmp, runNode } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const LIB = fileURLToPath(new URL('../../../scripts/provider/lib/', import.meta.url));
const roles = require(join(LIB, 'agent-role.cjs'));
const HOOK = fileURLToPath(new URL('../../../scripts/subagent-tracker.mjs', import.meta.url));
const PROBE = fileURLToPath(new URL('../../../scripts/provider/probe-agent-id.cjs', import.meta.url));
const FALLBACK_PROBE = fileURLToPath(new URL('../../../scripts/provider/probe-fallback-thinking.sh', import.meta.url));

// Runs the SubagentStart hook once with the payload on stdin; resolves to its exit code.
function startHook(env, cwd, payload) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [HOOK, 'start'], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.resume();
    child.stderr.resume();
    child.stdin.on('error', () => {}); // the hook may exit without reading its stdin
    child.on('error', fail);
    child.on('exit', (code) => done(code));
    child.stdin.end(JSON.stringify(payload));
  });
}

const PAYLOAD = { hook_event_name: 'SubagentStart', session_id: 'sess-1', agent_id: 'agent-a', agent_type: 'oh-my-claudecode:executor' };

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
    const env = { PATH: process.env.PATH, HOME: join(work, 'home'), OMC_PROVIDER_STATE_DIR: join(work, 'state'), OMC_PROVIDER_AGENT_ROLES: '1' };
    const ids = Array.from({ length: 13 }, (_, i) => `agent-${i}`);
    const codes = await Promise.all(
      ids.map((agent) => startHook(env, cwd, { hook_event_name: 'SubagentStart', session_id: 'sess-1', agent_id: agent, agent_type: 'oh-my-claudecode:executor' })),
    );
    expect(codes).toEqual(Array(13).fill(0));
    const accounts = join(work, 'state', 'accounts');
    expect(readdirSync(join(accounts, 'agents', 'sess-1')).sort()).toEqual(ids.map((agent) => `${agent}.json`).sort());
    for (const agent of ids) expect(roles.readAgentRole(accounts, 'sess-1', agent)).toBe('executor');
  }, 60000);

  it('writes no role file without OMC_PROVIDER_AGENT_ROLES (the pool is off, or no account lists roles), on the normal and the skipped path', async () => {
    const work = join(tmp.dir, 'no-roles');
    const cwd = join(work, 'cwd');
    mkdirSync(cwd, { recursive: true });
    const state = join(work, 'state');
    const env = { PATH: process.env.PATH, HOME: join(work, 'home'), OMC_PROVIDER_STATE_DIR: state };
    expect(await startHook(env, cwd, PAYLOAD)).toBe(0);
    expect(await startHook({ ...env, DISABLE_OMC: '1' }, cwd, PAYLOAD)).toBe(0);
    expect(existsSync(join(state, 'accounts'))).toBe(false);
  }, 60000);

  it('with OMC_PROVIDER_AGENT_ROLES=1 the skipped path records the role as well', async () => {
    const work = join(tmp.dir, 'skip-roles');
    const cwd = join(work, 'cwd');
    mkdirSync(cwd, { recursive: true });
    const state = join(work, 'state');
    const env = { PATH: process.env.PATH, HOME: join(work, 'home'), OMC_PROVIDER_STATE_DIR: state, OMC_PROVIDER_AGENT_ROLES: '1', DISABLE_OMC: '1' };
    expect(await startHook(env, cwd, PAYLOAD)).toBe(0);
    expect(roles.readAgentRole(join(state, 'accounts'), 'sess-1', 'agent-a')).toBe('executor');
  }, 60000);
});

// The owner's probes (not part of the test suite): they read the recording of a gateway and the role files of a session.
describe.skipIf(process.platform === 'win32')('owner probes of the subagent id and the fallback route', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('provider-agent-probe-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  // One probe case: the role files of a session (their ids) and the rows of the recording (raw lines, or objects written as JSON).
  function probe(name, { files = [], rows = [] }) {
    const base = join(tmp.dir, name);
    const dir = join(base, 'agents', 'sess-1');
    mkdirSync(dir, { recursive: true });
    for (const id of files) writeFileSync(join(dir, `${id}.json`), '{"role":"executor"}\n');
    const recording = join(base, 'recording.jsonl');
    writeFileSync(recording, rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n');
    const run = runNode(PROBE, [recording, dir]);
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(run.stdout);
  }

  it('equal: every role file id is in the recording, which may hold more ids from other sessions and earlier runs', () => {
    expect(probe('equal', { files: ['a', 'b'], rows: [{ agentId: 'a' }, { agentId: 'b' }, { agentId: 'a' }] })).toEqual({ verdict: 'equal', hookFiles: 2, headerIds: 2, extraHeaderIds: 0 });
    expect(probe('superset', { files: ['a', 'b'], rows: [{ agentId: 'a' }, { agentId: 'b' }, { agentId: 'c' }, { agentId: 'd' }] })).toEqual({ verdict: 'equal', hookFiles: 2, headerIds: 4, extraHeaderIds: 2 });
  });

  it('affix: every role file id is the header id with one prefix and suffix, also with an extra header id', () => {
    expect(probe('affix', { files: ['a'], rows: [{ agentId: 'x-a-y' }] })).toEqual({ verdict: 'affix', hookFiles: 1, headerIds: 1, extraHeaderIds: 0, prefix: 'x-', suffix: '-y' });
    expect(probe('affix-extra', { files: ['a', 'b'], rows: [{ agentId: 'x-a-y' }, { agentId: 'x-b-y' }, { agentId: 'z' }] })).toEqual({ verdict: 'affix', hookFiles: 2, headerIds: 3, extraHeaderIds: 1, prefix: 'x-', suffix: '-y' });
  });

  it('none: no role file id is in the recording, and so is a session with no header id at all', () => {
    expect(probe('none', { files: ['a'], rows: [{ agentId: 'zzz' }] })).toEqual({ verdict: 'none', hookFiles: 1, headerIds: 1, extraHeaderIds: null });
    expect(probe('no-header', { files: ['a'], rows: [{ sessionIdPresent: true }] })).toEqual({ verdict: 'none', hookFiles: 1, headerIds: 0, extraHeaderIds: null });
  });

  it('none: a session directory with no role file is no evidence, so it is never equal', () => {
    expect(probe('empty-dir', { files: [], rows: [{ agentId: 'a' }] })).toEqual({ verdict: 'none', hookFiles: 0, headerIds: 1, extraHeaderIds: null });
    expect(probe('empty-both', { files: [], rows: [] })).toEqual({ verdict: 'none', hookFiles: 0, headerIds: 0, extraHeaderIds: null });
  });

  it('skips a row that is not a JSON object with a string agentId, and does not throw on a malformed line', () => {
    expect(probe('bad-rows', { files: ['a'], rows: ['not json', 'null', '[]', { agentId: 7 }, { agentId: 'a' }] })).toEqual({ verdict: 'equal', hookFiles: 1, headerIds: 1, extraHeaderIds: 0 });
  });

  it('bash -n accepts probe-fallback-thinking.sh', () => {
    expect(spawnSync('bash', ['-n', FALLBACK_PROBE]).status).toBe(0);
  });
});
