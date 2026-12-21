import { spawn } from 'child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { callProvider, readProviderDecision } from '../provider.js';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

/** A shell command that writes `chars` characters of JSON string, then exits 0. */
function printJsonString(chars: number): string {
  const code = `process.stdout.write(JSON.stringify('x'.repeat(${chars})))`;
  return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)}`;
}

describe('callProvider', () => {
  it('returns the parsed answer of a provider that exits 0 with JSON', async () => {
    await expect(callProvider(`printf '%s' '{"ok":true}'`, { op: 'describe' }, 5_000)).resolves.toEqual({
      ok: true,
      value: { ok: true },
    });
  });

  it('reports a timeout when the provider does not answer in time', async () => {
    await expect(callProvider('sleep 5', { op: 'accept' }, 200)).resolves.toEqual({ ok: false, failure: 'timeout' });
  });

  it.runIf(process.platform !== 'win32')('kills the whole provider process tree on timeout before resolving', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-provider-timeout-'));
    const marker = join(dir, 'wrote');
    const code = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'done'), 250)`;
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)} & wait`;
    try {
      await expect(callProvider(command, { op: 'accept' }, 100)).resolves.toEqual({ ok: false, failure: 'timeout' });
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform !== 'win32')('escalates to SIGKILL when the provider tree ignores SIGTERM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-provider-timeout-'));
    const marker = join(dir, 'wrote');
    const code = `process.on('SIGTERM', () => {}); setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'done'), 1000)`;
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)} & wait`;
    try {
      await expect(callProvider(command, { op: 'accept' }, 100)).resolves.toEqual({ ok: false, failure: 'timeout' });
      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports spawn_failed when the process cannot be started', async () => {
    vi.mocked(spawn).mockImplementationOnce(() => {
      throw new Error('spawn EAGAIN');
    });
    await expect(callProvider('printf x', { op: 'accept' }, 5_000)).resolves.toEqual({ ok: false, failure: 'spawn_failed' });
  });

  it('accepts an answer just under the output cap and refuses one over it as invalid_output', async () => {
    await expect(callProvider(printJsonString(1_000), { op: 'accept' }, 10_000)).resolves.toMatchObject({ ok: true });
    await expect(callProvider(printJsonString(70_000), { op: 'accept' }, 10_000)).resolves.toEqual({
      ok: false,
      failure: 'invalid_output',
    });
  });
});

describe('readProviderDecision', () => {
  it('accepts a complete accepted, rejected or no_change answer, with a receipt of up to 200 characters', () => {
    expect(readProviderDecision({ decision: 'accepted', receipt_id: 'r1', projection: {} })).toEqual({
      decision: 'accepted',
      receipt_id: 'r1',
      projection: {},
    });
    expect(readProviderDecision({ decision: 'rejected', receipt_id: 'r'.repeat(200), projection: { a: 1 } })).toMatchObject({
      decision: 'rejected',
    });
    expect(readProviderDecision({ decision: 'no_change', receipt_id: 'r1', projection: {} })).toMatchObject({
      decision: 'no_change',
    });
  });

  it.each([
    ['an unknown decision', { decision: 'unknown', receipt_id: 'r1', projection: {} }],
    ['a missing receipt', { decision: 'accepted', projection: {} }],
    ['an empty receipt', { decision: 'accepted', receipt_id: '', projection: {} }],
    ['a receipt over 200 characters', { decision: 'accepted', receipt_id: 'r'.repeat(201), projection: {} }],
    ['a projection that is not an object', { decision: 'accepted', receipt_id: 'r1', projection: [] }],
    ['a missing projection', { decision: 'accepted', receipt_id: 'r1' }],
    ['an array answer', ['accepted']],
    ['a null answer', null],
  ])('refuses %s', (_name, value) => {
    expect(readProviderDecision(value)).toBeUndefined();
  });
});
