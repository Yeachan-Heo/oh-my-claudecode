import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { adapterPid, freshPath, isAlive, projectWithAlias, runAcp, useAcpEnv } from './support.js';
import { ACP_PERMISSION_PROMPT_UNAVAILABLE, CANCELLED_PERMISSION_RESULT, PermissionGate, type PermissionContext, type PermissionParams } from '../permissions.js';

describe('omc acp permission policy (end to end through the stub agent)', () => {
  useAcpEnv();

  it('approve-reads (default) refuses a write request and leaves the file unwritten', async () => {
    const out = freshPath('written.txt');
    const { cwd, log } = projectWithAlias(['--mode', 'write', '--kind', 'edit', '--out', out]);
    await runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping']);

    expect(existsSync(out)).toBe(false);
    expect(readFileSync(log, 'utf8')).toContain('permission {"outcome":"selected","optionId":"reject"}');
  });

  it('approve-reads approves a read request', async () => {
    const out = freshPath('written.txt');
    const { cwd } = projectWithAlias(['--mode', 'write', '--kind', 'read', '--out', out]);
    await runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping']);

    expect(readFileSync(out, 'utf8')).toBe('written');
  });

  it('approve-all approves a write request and the file is written', async () => {
    const out = freshPath('written.txt');
    const { cwd } = projectWithAlias(['--mode', 'write', '--kind', 'edit', '--out', out]);
    // approve-all is a user-config choice: a project file cannot set it (see config-trust.test.ts).
    const home = mkdtempSync(join(tmpdir(), 'omc-acp-home-'));
    writeFileSync(join(home, 'config.json'), JSON.stringify({ acp: { permissions: 'approve-all' } }));
    const previousHome = process.env.OMC_HOME;
    process.env.OMC_HOME = home;
    try {
      await runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping']);
    } finally {
      if (previousHome === undefined) delete process.env.OMC_HOME;
      else process.env.OMC_HOME = previousHome;
    }

    expect(readFileSync(out, 'utf8')).toBe('written');
  });

  it('deny refuses a read request', async () => {
    const out = freshPath('written.txt');
    const { cwd } = projectWithAlias(['--mode', 'write', '--kind', 'read', '--out', out], { permissions: 'deny' });
    await runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping']);

    expect(existsSync(out)).toBe(false);
  });

  it('ask in a non-interactive run fails the turn with PermissionPromptUnavailableError and stops the adapter', async () => {
    const out = freshPath('written.txt');
    const { cwd, log } = projectWithAlias(['--mode', 'write', '--kind', 'edit', '--out', out], { permissions: 'ask' });

    await expect(runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping'])).rejects.toThrow('PermissionPromptUnavailableError');
    expect(existsSync(out)).toBe(false);
    expect(isAlive(adapterPid(log))).toBe(false);
  });

  it('ask with nonInteractivePermissions deny refuses the request instead of failing the turn', async () => {
    const out = freshPath('written.txt');
    const { cwd } = projectWithAlias(['--mode', 'write', '--kind', 'edit', '--out', out], {
      permissions: 'ask',
      nonInteractivePermissions: 'deny',
    });
    await runAcp(['run', 'stub', '--cwd', cwd, '--task', 'ping']);

    expect(existsSync(out)).toBe(false);
  });
});

describe('PermissionGate under the ask policy (no end-to-end agent)', () => {
  const params: PermissionParams = {
    toolCall: { kind: 'edit', title: 'Write file' },
    options: [
      { optionId: 'allow-once', kind: 'allow_once' },
      { optionId: 'reject-once', kind: 'reject_once' },
    ],
  };
  const interactiveAsk = (ask?: PermissionContext['ask']): PermissionContext => ({
    policy: 'ask',
    nonInteractiveDeny: false,
    interactive: true,
    ask,
  });

  it('answers allow with the agent allow_once option', async () => {
    const ask = vi.fn(async () => 'allow' as const);
    const gate = new PermissionGate(interactiveAsk(ask), () => undefined);

    await expect(gate.answer(params)).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('answers refuse with the agent reject_once option', async () => {
    const gate = new PermissionGate(interactiveAsk(async () => 'refuse' as const), () => undefined);

    await expect(gate.answer(params)).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
  });

  it('releases a held question as cancelled when the turn is cancelled, and a late answer changes nothing', async () => {
    let answer!: (value: 'allow' | 'refuse') => void;
    const gate = new PermissionGate(
      interactiveAsk(
        () =>
          new Promise<'allow' | 'refuse'>((resolve) => {
            answer = resolve;
          }),
      ),
      () => undefined,
    );
    const pending = gate.answer(params);

    gate.cancelHeld();
    answer('allow');

    await expect(pending).resolves.toEqual(CANCELLED_PERMISSION_RESULT);
  });

  it('ends the turn with the error when the ask callback fails', async () => {
    const onFatal = vi.fn();
    const gate = new PermissionGate(
      interactiveAsk(async () => {
        throw new Error('no terminal');
      }),
      onFatal,
    );

    await expect(gate.answer(params)).resolves.toEqual(CANCELLED_PERMISSION_RESULT);
    expect(onFatal).toHaveBeenCalledWith(expect.objectContaining({ code: ACP_PERMISSION_PROMPT_UNAVAILABLE }));
  });

  it('without an ask callback a held question waits until the turn is cancelled', async () => {
    const gate = new PermissionGate(interactiveAsk(), () => undefined);
    let settled = false;
    const pending = gate.answer(params).then((result) => {
      settled = true;
      return result;
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    gate.cancelHeld();
    await expect(pending).resolves.toEqual(CANCELLED_PERMISSION_RESULT);
  });

  it('without an ask callback and a person to ask, the policy fails the turn', async () => {
    const onFatal = vi.fn();
    const gate = new PermissionGate({ policy: 'ask', nonInteractiveDeny: false, interactive: false }, onFatal);

    await expect(gate.answer(params)).rejects.toThrow('PermissionPromptUnavailableError');
    expect(onFatal).toHaveBeenCalledTimes(1);
  });
});
