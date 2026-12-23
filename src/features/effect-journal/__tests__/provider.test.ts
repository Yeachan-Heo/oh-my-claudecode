import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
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

/** A shell command that writes a first chunk (JSON padded to `firstLength`) and a delayed second chunk. */
function writeChunks(payload: string, firstLength: number, secondCode: string): string {
  const code = `const p = ${JSON.stringify(payload)}; process.stdout.write(p + ' '.repeat(${firstLength} - p.length), () => setTimeout(() => process.stdout.write(${secondCode}), 50))`;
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

  it.skipIf(process.platform === 'win32')('ends the whole command on timeout, not only its shell', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'provider-tree-'));
    try {
      const beat = join(dir, 'beat');
      // A compound command: the shell waits for node, so the node process is a grandchild of the command.
      const code = `setInterval(() => require('fs').appendFileSync(${JSON.stringify(beat)}, '.'), 20)`;
      const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)} && true`;

      await expect(callProvider(command, { op: 'accept' }, 1_000)).resolves.toEqual({ ok: false, failure: 'timeout' });
      expect(existsSync(beat)).toBe(true);
      // Let a signal that reached the tree land, then check that the beats stopped.
      await new Promise((resolve) => setTimeout(resolve, 300));
      const settled = readFileSync(beat, 'utf8').length;
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(readFileSync(beat, 'utf8').length).toBe(settled);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('kills a SIGTERM-ignoring process tree after the grace period', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'provider-term-ignore-'));
    try {
      const beat = join(dir, 'beat');
      const code = `process.on('SIGTERM', () => {}); setInterval(() => require('fs').appendFileSync(${JSON.stringify(beat)}, '.'), 20)`;
      const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)} && true`;

      await expect(callProvider(command, { op: 'accept' }, 1_000)).resolves.toEqual({ ok: false, failure: 'timeout' });
      const beforeGrace = readFileSync(beat, 'utf8').length;
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(readFileSync(beat, 'utf8').length).toBeGreaterThan(beforeGrace);
      await new Promise((resolve) => setTimeout(resolve, 2_200));
      const settled = readFileSync(beat, 'utf8').length;
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(readFileSync(beat, 'utf8').length).toBe(settled);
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

  it('reports spawn_failed when the child emits an asynchronous error', async () => {
    const stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined });
    const stdin = Object.assign(new EventEmitter(), { end: () => undefined });
    const child = Object.assign(new EventEmitter(), { stdout, stdin });
    vi.mocked(spawn).mockImplementationOnce(() => {
      setTimeout(() => child.emit('error', new Error('spawn EAGAIN')), 0);
      return child as unknown as ChildProcess;
    });
    await expect(callProvider('printf x', { op: 'accept' }, 5_000)).resolves.toEqual({ ok: false, failure: 'spawn_failed' });
  });

  it('returns the child failure when stdin emits EPIPE before close', async () => {
    const stdout = new EventEmitter();
    const stdin = Object.assign(new EventEmitter(), { end: () => undefined });
    const child = Object.assign(new EventEmitter(), { stdout, stdin });
    vi.mocked(spawn).mockImplementationOnce(() => {
      setTimeout(() => {
        stdin.emit('error', new Error('EPIPE'));
        child.emit('close', 1);
      }, 0);
      return child as unknown as ChildProcess;
    });
    await expect(callProvider('exit 1', { op: 'accept' }, 5_000)).resolves.toEqual({ ok: false, failure: 'exit_code' });
  });

  it('accepts an answer just under the output cap and refuses one over it as invalid_output', async () => {
    await expect(callProvider(printJsonString(1_000), { op: 'accept' }, 10_000)).resolves.toMatchObject({ ok: true });
    await expect(callProvider(printJsonString(70_000), { op: 'accept' }, 10_000)).resolves.toEqual({
      ok: false,
      failure: 'invalid_output',
    });
  });

  it('refuses a later chunk after a complete answer at the output cap instead of parsing the prefix', async () => {
    const command = writeChunks('{"ok":true}', 64 * 1024, JSON.stringify('NOT JSON'));
    await expect(callProvider(command, { op: 'accept' }, 10_000)).resolves.toEqual({
      ok: false,
      failure: 'invalid_output',
    });
  });

  it('refuses a chunk that crosses the output cap instead of keeping it whole', async () => {
    const command = writeChunks('{"ok":true}', 50_000, `' '.repeat(20_000)`);
    await expect(callProvider(command, { op: 'accept' }, 10_000)).resolves.toEqual({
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

  it.each(['object', 'array'] as const)(
    'refuses a %s projection nested deeper than a receipt can be serialized',
    (container) => {
      let projection: unknown = { leaf: 1 };
      for (let i = 0; i < 5_000; i += 1) projection = container === 'object' ? { next: projection } : [projection];
      expect(
        readProviderDecision({
          decision: 'accepted',
          receipt_id: 'r1',
          projection: container === 'object' ? projection : { items: projection },
        }),
      ).toBeUndefined();
    },
  );

  it('refuses a projection containing a non-finite number', () => {
    const value = JSON.parse('{"decision":"accepted","receipt_id":"r1","projection":{"amount":1e400}}') as unknown;
    expect(readProviderDecision(value)).toBeUndefined();
  });

  it('refuses provider output containing invalid UTF-8', async () => {
    const code = `process.stdout.write(Buffer.concat([Buffer.from('{"receipt_id":"bad'), Buffer.from([0xff]), Buffer.from('"}')]))`;
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)}`;
    await expect(callProvider(command, { op: 'accept' }, 5_000)).resolves.toEqual({
      ok: false,
      failure: 'invalid_output',
    });
  });

  it('refuses truncated UTF-8 at EOF', async () => {
    const code = `process.stdout.write(Buffer.concat([Buffer.from('{"receipt_id":"r1"}'), Buffer.from([0xe2])]))`;
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)}`;
    await expect(callProvider(command, { op: 'accept' }, 5_000)).resolves.toEqual({
      ok: false,
      failure: 'invalid_output',
    });
  });

  it('accepts a valid multibyte character split across stdout chunks', async () => {
    const code = `const b = Buffer.from('{"decision":"accepted","receipt_id":"€","projection":{}}'); const i = b.indexOf(0xe2) + 1; process.stdout.write(b.subarray(0, i), () => setTimeout(() => process.stdout.write(b.subarray(i)), 50));`;
    const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)}`;
    const result = await callProvider(command, { op: 'accept' }, 5_000);
    expect(result).toEqual({
      ok: true,
      value: { decision: 'accepted', receipt_id: '€', projection: {} },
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
