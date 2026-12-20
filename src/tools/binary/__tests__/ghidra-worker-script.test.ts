import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ghidraWorkerScriptPath } from '../worker.js';

// The real worker script, run with stub pyghidra and ghidra.* modules (fixtures/ghidra-stub): no JVM and no Ghidra
// install. It checks the protocol, the transactions and the return type mapping of the script, which CI never runs
// against Ghidra.
const STUB = join(import.meta.dirname, 'fixtures', 'ghidra-stub');
const LIST_LIMIT = 2000; // LIST_LIMIT of scripts/binary/ghidra_worker.py

interface Reply {
  id: number | null;
  ok: boolean;
  value?: unknown;
  error?: string;
}

interface Run {
  replies: Reply[];
  stdout: string;
  stderr: string;
  events: Array<Record<string, unknown>>;
}

let dir = '';
let runs = 0;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-ghidra-script-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(requests: string[], options: { functions?: number; withGhidra?: boolean } = {}): Run {
  const log = join(dir, `log-${++runs}.jsonl`);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    PYTHONPATH: STUB,
    OMC_STUB_LOG: log,
    OMC_STUB_FUNCTIONS: String(options.functions ?? 0),
  };
  if (options.withGhidra !== false) env.GHIDRA_INSTALL_DIR = dir;
  const result = spawnSync('python3', [ghidraWorkerScriptPath()], {
    input: `${requests.join('\n')}\n`,
    encoding: 'utf8',
    env,
  });
  const lines = result.stdout.split('\n').filter((line) => line !== '');
  return {
    replies: lines.map((line) => JSON.parse(line) as Reply),
    stdout: result.stdout,
    stderr: result.stderr,
    events: existsSync(log)
      ? readFileSync(log, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Record<string, unknown>)
      : [],
  };
}

const request = (id: number, op: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ id, op, binary: join(dir, 'sample.bin'), projectLocation: dir, projectName: 'sample-test', ...extra });

const RETURN_TYPE_CLASSES: Array<[string, string]> = [
  ['void', 'VoidDataType'],
  ['char', 'CharDataType'],
  ['uchar', 'UnsignedCharDataType'],
  ['byte', 'ByteDataType'],
  ['short', 'ShortDataType'],
  ['ushort', 'UnsignedShortDataType'],
  ['int', 'IntegerDataType'],
  ['uint', 'UnsignedIntegerDataType'],
  ['long', 'LongDataType'],
  ['ulong', 'UnsignedLongDataType'],
];

describe('ghidra worker script, run with stub Ghidra modules', () => {
  it('keeps stray writes to file descriptor 1 off the reply channel', () => {
    const r = run([request(1, 'list', { kind: 'functions' })]);

    expect(r.stderr).toContain('stray output on fd 1');
    expect(r.stdout).not.toContain('stray');
    expect(r.replies).toEqual([{ id: 1, ok: true, value: ['4096 add', '4112 main'] }]);
  });

  it('replies with an error for a line that is not JSON and for an unknown op, then keeps serving', () => {
    const r = run(['not json', JSON.stringify({ id: 2, op: 'nope' }), request(3, 'list', { kind: 'functions' })]);

    expect(r.replies).toEqual([
      { id: null, ok: false, error: 'request is not JSON' },
      { id: 2, ok: false, error: 'ValueError: unknown op nope' },
      { id: 3, ok: true, value: ['4096 add', '4112 main'] },
    ]);
  });

  it('starts the analysis only for open; the other ops open the analyzed project', () => {
    const r = run([request(1, 'open'), request(2, 'list', { kind: 'functions' })]);

    expect(r.replies[0]).toEqual({ id: 1, ok: true, value: { program: 'sample', functions: 2 } });
    expect(r.events.filter((event) => event.event === 'open').map((event) => event.analyze)).toEqual([true, false]);
  });

  it('rolls back a script that raises: nothing is saved and the error is replied', () => {
    const r = run([request(1, 'script', { code: 'raise RuntimeError("boom")' })]);

    expect(r.replies).toEqual([{ id: 1, ok: false, error: 'RuntimeError: boom' }]);
    expect(r.events.filter((event) => event.event !== 'open')).toEqual([
      { event: 'start', description: 'omc script' },
      { event: 'end', committed: false },
    ]);
  });

  it('commits and saves a script that completes, and replies with what it printed', () => {
    const r = run([request(1, 'script', { code: 'print("hello")' })]);

    expect(r.replies).toEqual([{ id: 1, ok: true, value: 'hello\n' }]);
    expect(r.events.filter((event) => event.event !== 'open')).toEqual([
      { event: 'start', description: 'omc script' },
      { event: 'end', committed: true },
      { event: 'save', description: 'omc script' },
    ]);
  });

  it('maps each return type name to its Ghidra built-in data type, in one committed transaction each', () => {
    const requests = RETURN_TYPE_CLASSES.map(([name], index) =>
      request(index + 1, 'edit', { action: 'retype', name: 'main', value: name }),
    );
    const r = run(requests);

    expect(r.replies.every((reply) => reply.ok && reply.value === 'retyped')).toBe(true);
    expect(r.events.filter((event) => event.event === 'setReturnType').map((event) => event.type)).toEqual(
      RETURN_TYPE_CLASSES.map(([, className]) => className),
    );
    expect(r.events.filter((event) => event.event === 'end' && event.committed === true)).toHaveLength(RETURN_TYPE_CLASSES.length);
  });

  it('refuses a return type name that is not in the mapping, and changes nothing', () => {
    const r = run([request(1, 'edit', { action: 'retype', name: 'main', value: 'float' })]);

    expect(r.replies).toEqual([{ id: 1, ok: false, error: 'ValueError: no built-in return type named float' }]);
    expect(r.events.some((event) => event.event === 'setReturnType' || event.event === 'save')).toBe(false);
  });

  it('replies with at most LIST_LIMIT rows of a list', () => {
    const r = run([request(1, 'list', { kind: 'functions' })], { functions: LIST_LIMIT + 100 });

    expect((r.replies[0].value as string[]).length).toBe(LIST_LIMIT);
  });

  it('replies with an error when GHIDRA_INSTALL_DIR is not set', () => {
    const r = run([request(1, 'list', { kind: 'functions' })], { withGhidra: false });

    expect(r.replies).toEqual([
      { id: 1, ok: false, error: 'RuntimeError: Ghidra not found: GHIDRA_INSTALL_DIR is not set' },
    ]);
  });
});
