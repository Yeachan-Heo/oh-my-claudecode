import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bridgeExchange,
  consentKindOf,
  coordinatorPermissions,
  phoneSessionKey,
  questionOf,
  type PermissionPort,
  type PermissionRequest,
} from '../permissions.js';
import { runPhoneGate } from '../../../scripts/phone-gate.mjs';
import { phonePaths } from '../paths.js';
import { PERMISSION_WAIT_MS, PermissionDesk, runPermissionDesk } from '../supervisor.js';

/** A coordinator that keeps the open requests of one session and records every decision. */
class FakeCoordinator implements PermissionPort {
  readonly open: PermissionRequest[] = [];
  readonly decisions: Array<{ requestId: string; allowed: boolean; message: string }> = [];
  refuseDecisions = false;

  list(): PermissionRequest[] {
    return [...this.open];
  }

  decide(requestId: string, allowed: boolean, message: string): void {
    if (this.refuseDecisions) throw new Error('permission_expired');
    const index = this.open.findIndex((request) => request.requestId === requestId);
    if (index === -1) throw new Error('request_not_found');
    this.open.splice(index, 1);
    this.decisions.push({ requestId, allowed, message });
  }
}

function request(requestId: string, toolName: string, toolInput: unknown): PermissionRequest {
  return { requestId, toolName, toolInput };
}

describe('consentKindOf', () => {
  it.each([
    { kind: 'message', tool: 'Bash', input: { command: 'gh pr comment 12 --body ok' } },
    { kind: 'message', tool: 'Bash', input: { command: 'echo done | mail -s subject someone@example.com' } },
    { kind: 'message', tool: 'mcp__mailer__send_message', input: {} },
    { kind: 'payment', tool: 'mcp__bank__transfer_funds', input: {} },
    { kind: 'delete', tool: 'Bash', input: { command: 'rm -rf build' } },
    { kind: 'delete', tool: 'Bash', input: { command: 'git status && rm -r tmp' } },
    { kind: 'delete', tool: 'Bash', input: { command: 'git clean -fd' } },
    { kind: 'delete', tool: 'Bash', input: { command: 'git reset --hard HEAD~1' } },
    { kind: 'delete', tool: 'Bash', input: { command: 'git push --force origin main' } },
    { kind: 'delete', tool: 'Bash', input: { command: 'git push origin +main' } },
    { kind: 'delete', tool: 'Bash', input: { command: 'git push origin --delete old-branch' } },
    { kind: 'delete', tool: 'Bash', input: { command: 'find . -name "*.log" -delete' } },
    { kind: 'delete', tool: 'Bash', input: { command: 'psql -c "DROP TABLE users"' } },
    { kind: 'delete', tool: 'mcp__files__delete_file', input: {} },
    { kind: 'production_stop', tool: 'Bash', input: { command: 'sudo systemctl restart nginx' } },
    { kind: 'production_stop', tool: 'Bash', input: { command: 'docker compose down' } },
    { kind: 'production_stop', tool: 'Bash', input: { command: 'kubectl delete pod web-1' } },
    { kind: 'production_stop', tool: 'Bash', input: { command: 'sudo reboot' } },
    { kind: 'publish', tool: 'Bash', input: { command: 'npm publish --access public' } },
    { kind: 'publish', tool: 'Bash', input: { command: 'gh release create v1.2.0' } },
  ])('names $kind for $tool', ({ kind, tool, input }) => {
    expect(consentKindOf(tool, input)).toBe(kind);
  });

  it.each([
    { tool: 'Bash', input: { command: 'git status' } },
    { tool: 'Bash', input: { command: 'npm test' } },
    { tool: 'Bash', input: {} },
    { tool: 'Bash', input: { command: 'rm file.txt' } },
    { tool: 'Bash', input: { command: 'docker run --rm alpine true' } },
    { tool: 'Edit', input: { file_path: 'a.ts' } },
    { tool: 'Write', input: { file_path: 'b.ts' } },
    { tool: 'mcp__omc__omc_coordinator_send_prompt', input: {} },
    { tool: 'mcp__files__read_file', input: {} },
  ])('leaves $tool ordinary, so it is never asked about', ({ tool, input }) => {
    expect(consentKindOf(tool, input)).toBeNull();
  });
});

// The same commands through the phone gate (the PreToolUse hook) and through this module: one table decides both.
// The hook answers 'ask' for an action the owner is asked about, 'deny' for a call it cannot read, and 'allow' otherwise.
const SHARED_COMMANDS = [
  { name: 'rm -rf', tool: 'Bash', input: { command: 'rm -rf build' }, hook: 'ask', kind: 'delete' },
  { name: 'git push --force', tool: 'Bash', input: { command: 'git push --force origin main' }, hook: 'ask', kind: 'delete' },
  { name: 'psql DROP', tool: 'Bash', input: { command: 'psql -c "DROP TABLE users"' }, hook: 'ask', kind: 'delete' },
  { name: 'mail', tool: 'Bash', input: { command: 'echo done | mail -s subject someone@example.com' }, hook: 'ask', kind: 'message' },
  { name: 'gh pr comment', tool: 'Bash', input: { command: 'gh -R o/r pr comment 12 --body ok' }, hook: 'ask', kind: 'message' },
  { name: 'systemctl restart', tool: 'Bash', input: { command: 'systemctl restart nginx' }, hook: 'ask', kind: 'production_stop' },
  { name: 'docker compose down', tool: 'Bash', input: { command: 'docker compose down' }, hook: 'ask', kind: 'production_stop' },
  { name: 'reboot', tool: 'Bash', input: { command: 'sudo reboot' }, hook: 'ask', kind: 'production_stop' },
  { name: 'npm publish', tool: 'Bash', input: { command: 'npm publish --access public' }, hook: 'ask', kind: 'publish' },
  { name: 'gh release create', tool: 'Bash', input: { command: 'gh release create v1.2.0' }, hook: 'ask', kind: 'publish' },
  { name: 'mcp send', tool: 'mcp__mailer__send_message', input: {}, hook: 'ask', kind: 'message' },
  { name: 'mcp transfer', tool: 'mcp__bank__transfer_funds', input: {}, hook: 'ask', kind: 'payment' },
  { name: 'git status', tool: 'Bash', input: { command: 'git status' }, hook: 'allow', kind: null },
  { name: 'docker run', tool: 'Bash', input: { command: 'docker run --rm alpine true' }, hook: 'allow', kind: null },
  { name: 'coordinator prompt', tool: 'mcp__omc__omc_coordinator_send_prompt', input: {}, hook: 'allow', kind: null },
  { name: 'Edit', tool: 'Edit', input: { file_path: 'a.ts' }, hook: 'allow', kind: null },
  { name: 'unreadable Bash', tool: 'Bash', input: {}, hook: 'deny', kind: null },
] as const;

function hookDecisionOf(output: Record<string, unknown> | null): string {
  if (output === null) return 'allow';
  return (output.hookSpecificOutput as { permissionDecision: string }).permissionDecision;
}

describe('the phone gate and the permission desk read one table', () => {
  it.each(SHARED_COMMANDS)('decides $name the same way in the hook and in consentKindOf', ({ tool, input, hook, kind }) => {
    const output = runPhoneGate(['irreversible'], { tool_name: tool, tool_input: input }, {});

    expect(hookDecisionOf(output)).toBe(hook);
    expect(consentKindOf(tool, input)).toBe(kind);
  });
});

describe('questionOf', () => {
  it('carries the id, the kind and the session description, never the command', () => {
    const question = questionOf(request('r1', 'Bash', { command: 'rm -r build', description: 'Remove the build folder' }));

    expect(question).toEqual({ id: 'r1', kind: 'delete', description: 'Remove the build folder' });
  });

  it('drops a description that repeats the command, and shortens a long one', () => {
    expect(questionOf(request('r1', 'Bash', { command: 'rm -r build', description: 'rm -r build' }))?.description).toBe('');
    const long = questionOf(request('r2', 'Bash', { command: 'rm -r build', description: 'x'.repeat(300) }));
    expect(long?.description).toHaveLength(200);
  });

  it('is null for an ordinary tool', () => {
    expect(questionOf(request('r3', 'Edit', { file_path: 'a.ts' }))).toBeNull();
  });
});

describe('coordinatorPermissions', () => {
  it('lists the requests of the session key and decides them on the coordinator', () => {
    const calls = {
      listPermissionRequests: vi.fn(() => ({
        requests: [{ request_id: 'r1', tool_name: 'Bash', tool_input: { command: 'rm -r x' }, created_at: 'now' }],
        gates: true,
      })),
      decidePermission: vi.fn(() => ({ decided: true })),
    };
    const port = coordinatorPermissions('key-1', calls);

    expect(port.list()).toEqual([{ requestId: 'r1', toolName: 'Bash', toolInput: { command: 'rm -r x' } }]);
    expect(calls.listPermissionRequests).toHaveBeenCalledWith('key-1');

    port.decide('r1', false, 'not today');
    port.decide('r1', true, '');
    expect(calls.decidePermission).toHaveBeenNthCalledWith(1, { request_id: 'r1', decision: 'deny', message: 'not today' });
    expect(calls.decidePermission).toHaveBeenNthCalledWith(2, { request_id: 'r1', decision: 'allow' });
  });

  it('throws when the coordinator returns no request list', () => {
    const port = coordinatorPermissions('key-1', {
      listPermissionRequests: () => ({ gates: true }),
      decidePermission: () => ({}),
    });

    expect(() => port.list()).toThrow('the coordinator returned no request list');
  });

  it('keeps the other requests of a list that has one malformed entry', () => {
    const port = coordinatorPermissions('key-1', {
      listPermissionRequests: () => ({
        requests: [
          { tool_name: 'Bash', tool_input: { command: 'rm -r x' } },
          { request_id: 'r2', tool_input: {} },
          { request_id: 'r1', tool_name: 'Bash', tool_input: { command: 'rm -r x' } },
        ],
        gates: true,
      }),
      decidePermission: () => ({}),
    });

    expect(port.list()).toEqual([
      { requestId: 'r2', toolName: '', toolInput: {} },
      { requestId: 'r1', toolName: 'Bash', toolInput: { command: 'rm -r x' } },
    ]);
  });
});

describe('bridgeExchange', () => {
  let root: string;
  let bridgeDir: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-perm-exchange-')));
    bridgeDir = join(root, 'bridge');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('writes the question 0600, in one step, with no command in it', () => {
    bridgeExchange(bridgeDir).ask({ id: 'r1', kind: 'delete', description: 'Remove the build folder' });

    const file = join(bridgeDir, 'permission-question');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ id: 'r1', kind: 'delete', description: 'Remove the build folder' });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('reads the answer and refuses a file that is not an answer', () => {
    const exchange = bridgeExchange(bridgeDir);
    exchange.ask({ id: 'r1', kind: 'delete', description: '' });
    writeFileSync(join(bridgeDir, 'permission-answer'), JSON.stringify({ id: 'r1', allowed: true, reason: 'yes' }));
    expect(exchange.answer()).toEqual({ id: 'r1', allowed: true, reason: 'yes' });

    writeFileSync(join(bridgeDir, 'permission-answer'), 'not json at all');
    expect(() => exchange.answer()).toThrow('the permission answer is not JSON');
    writeFileSync(join(bridgeDir, 'permission-answer'), JSON.stringify({ id: 'r1' }));
    expect(() => exchange.answer()).toThrow('the permission answer has the wrong fields');
  });

  it('removes an earlier answer when a new question is asked', () => {
    const exchange = bridgeExchange(bridgeDir);
    exchange.ask({ id: 'r1', kind: 'delete', description: '' });
    writeFileSync(join(bridgeDir, 'permission-answer'), JSON.stringify({ id: 'r1', allowed: true, reason: 'yes' }));

    exchange.ask({ id: 'r2', kind: 'delete', description: '' });

    expect(exchange.answer()).toBeNull();
  });
});

describe('PermissionDesk', () => {
  const RM = request('r1', 'Bash', { command: 'rm -r build', description: 'Remove the build folder' });
  let root: string;
  let bridgeDir: string;
  let coordinator: FakeCoordinator;
  let now: number;
  let inCall: boolean;
  let desk: PermissionDesk;

  const questionFile = (): string => join(bridgeDir, 'permission-question');

  function answerAs(id: string, allowed: boolean, reason: string): void {
    writeFileSync(join(bridgeDir, 'permission-answer'), JSON.stringify({ id, allowed, reason }), { mode: 0o600 });
  }

  function questionOnDisk(): { id: string; kind: string; description: string } {
    return JSON.parse(readFileSync(questionFile(), 'utf8'));
  }

  function newDesk(port: PermissionPort = coordinator): PermissionDesk {
    return new PermissionDesk({
      port,
      exchange: bridgeExchange(bridgeDir),
      inCall: () => inCall,
      now: () => now,
      waitMs: PERMISSION_WAIT_MS,
    });
  }

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-perm-desk-')));
    bridgeDir = join(root, 'bridge');
    coordinator = new FakeCoordinator();
    now = 0;
    inCall = true;
    desk = newDesk();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('asks about an irreversible action, and decides that request by the answer', () => {
    coordinator.open.push(RM);

    desk.tick();

    expect(questionOnDisk()).toEqual({ id: 'r1', kind: 'delete', description: 'Remove the build folder' });
    expect(readFileSync(questionFile(), 'utf8')).not.toContain('rm -r');
    expect(coordinator.decisions).toEqual([]);

    answerAs('r1', true, 'yes');
    desk.tick();

    expect(coordinator.decisions).toEqual([expect.objectContaining({ requestId: 'r1', allowed: true })]);
    expect(existsSync(questionFile())).toBe(false);
  });

  it('keeps one consent to one action: a repeated request is asked again and inherits nothing', () => {
    coordinator.open.push(RM);
    desk.tick();
    answerAs('r1', true, 'yes');
    desk.tick();

    coordinator.open.push(request('r2', 'Bash', { command: 'rm -r build', description: 'Remove the build folder' }));
    desk.tick();
    expect(questionOnDisk().id).toBe('r2');
    desk.tick();
    expect(coordinator.decisions.map((decision) => decision.requestId)).toEqual(['r1']);

    answerAs('r2', false, 'refused');
    desk.tick();
    expect(coordinator.decisions).toEqual([
      expect.objectContaining({ requestId: 'r1', allowed: true }),
      expect.objectContaining({ requestId: 'r2', allowed: false }),
    ]);
  });

  it('does not let an answer for another request decide the open one', () => {
    coordinator.open.push(RM);
    desk.tick();

    answerAs('r0', true, 'yes');
    desk.tick();

    expect(coordinator.decisions).toEqual([expect.objectContaining({ requestId: 'r1', allowed: false })]);
  });

  it('refuses an ordinary tool without putting a question to the owner', () => {
    coordinator.open.push(request('r3', 'Edit', { file_path: 'a.ts' }));
    coordinator.open.push(request('r4', 'Bash', { command: 'git status' }));

    desk.tick();

    expect(existsSync(questionFile())).toBe(false);
    expect(coordinator.decisions).toEqual([
      expect.objectContaining({ requestId: 'r3', allowed: false }),
      expect.objectContaining({ requestId: 'r4', allowed: false }),
    ]);
  });

  it('refuses a request with no tool name at once, as an ordinary tool', () => {
    coordinator.open.push(request('r5', '', {}));

    desk.tick();

    expect(existsSync(questionFile())).toBe(false);
    expect(coordinator.decisions).toEqual([expect.objectContaining({ requestId: 'r5', allowed: false })]);
  });

  it('refuses a request that arrives outside a call, at once and without a question', () => {
    inCall = false;
    coordinator.open.push(RM);

    desk.tick();

    expect(existsSync(questionFile())).toBe(false);
    expect(coordinator.decisions).toEqual([expect.objectContaining({ requestId: 'r1', allowed: false })]);
  });

  it('accepts an answer given at the 40th second after the question was written', () => {
    coordinator.open.push(RM);
    desk.tick();

    for (let second = 1; second <= 40; second++) {
      now = second * 1_000;
      if (second === 40) answerAs('r1', true, 'yes');
      desk.tick();
    }

    expect(coordinator.decisions).toEqual([expect.objectContaining({ requestId: 'r1', allowed: true })]);
  });

  it('waits past the 30 s of the voice process, and ends before the 590 s of the coordinator gate', () => {
    expect(PERMISSION_WAIT_MS).toBeGreaterThan(40_000);
    expect(PERMISSION_WAIT_MS).toBeLessThan(590_000);
  });

  it('refuses when the owner gives no answer by the end of the wait', () => {
    coordinator.open.push(RM);
    desk.tick();

    now = PERMISSION_WAIT_MS - 1;
    desk.tick();
    expect(coordinator.decisions).toEqual([]);

    now = PERMISSION_WAIT_MS;
    desk.tick();
    expect(coordinator.decisions).toEqual([expect.objectContaining({ requestId: 'r1', allowed: false })]);
    expect(existsSync(questionFile())).toBe(false);
  });

  it('refuses when the call ends while the question waits', () => {
    coordinator.open.push(RM);
    desk.tick();

    inCall = false;
    desk.tick();

    expect(coordinator.decisions).toEqual([expect.objectContaining({ requestId: 'r1', allowed: false })]);
  });

  it('refuses a question that is cut off without an answer', () => {
    coordinator.open.push(RM);
    desk.tick();

    rmSync(questionFile());
    desk.tick();

    expect(coordinator.decisions).toEqual([expect.objectContaining({ requestId: 'r1', allowed: false })]);
  });

  it('refuses an answer that cannot be read, or that names the wrong fields', () => {
    coordinator.open.push(RM);
    desk.tick();
    writeFileSync(join(bridgeDir, 'permission-answer'), 'garbage');
    desk.tick();

    expect(coordinator.decisions).toEqual([expect.objectContaining({ requestId: 'r1', allowed: false })]);
  });

  it.each(['refused', 'early', 'timeout', 'interrupted', 'hangup'])('refuses the answer reason "%s"', (reason) => {
    coordinator.open.push(RM);
    desk.tick();

    answerAs('r1', false, reason);
    desk.tick();

    expect(coordinator.decisions).toEqual([expect.objectContaining({ requestId: 'r1', allowed: false })]);
  });

  it('refuses an open question when the desk closes', () => {
    coordinator.open.push(RM);
    desk.tick();

    desk.close();

    expect(coordinator.decisions).toEqual([expect.objectContaining({ requestId: 'r1', allowed: false })]);
    expect(existsSync(questionFile())).toBe(false);
  });

  it('keeps running when the coordinator refuses a decision or cannot be read', () => {
    coordinator.refuseDecisions = true;
    coordinator.open.push(RM);
    desk.tick();
    answerAs('r1', true, 'yes');

    expect(() => desk.tick()).not.toThrow();

    const broken: PermissionPort = {
      list: () => {
        throw new Error('unreadable');
      },
      decide: () => undefined,
    };
    expect(() => newDesk(broken).tick()).not.toThrow();
  });

  it('closes the open question when the loop stops', async () => {
    coordinator.open.push(RM);
    desk.tick();
    const done = new AbortController();

    const loop = runPermissionDesk(desk, done.signal, 1);
    done.abort();
    await loop;

    expect(coordinator.decisions).toEqual([expect.objectContaining({ requestId: 'r1', allowed: false })]);
  });
});

describe('phoneSessionKey', () => {
  const ENV_KEYS = ['OMC_HOME', 'HOME', 'USERPROFILE'] as const;
  const saved: Record<string, string | undefined> = {};
  let root: string;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-perm-key-')));
    process.env.OMC_HOME = join(root, 'omc');
    process.env.HOME = root;
    process.env.USERPROFILE = root;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('is created once, kept 0600, and read back by the next call', () => {
    const key = phoneSessionKey();

    expect(phoneSessionKey()).toBe(key);
    expect(statSync(join(phonePaths().root, 'session-key')).mode & 0o777).toBe(0o600);
  });

  it('gives a trial a key of its own, in a file of its own, apart from the call key', () => {
    const call = phoneSessionKey('call');
    const trial = phoneSessionKey('try');

    expect(trial).not.toBe(call);
    expect(phoneSessionKey('try')).toBe(trial);
    expect(phoneSessionKey('call')).toBe(call);
    expect(statSync(join(phonePaths().root, 'session-key-try')).mode & 0o777).toBe(0o600);
  });
});
