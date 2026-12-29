import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { adapterPid, freshPath, isAlive, projectWithAlias, runAcp, useAcpEnv } from './support.js';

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
