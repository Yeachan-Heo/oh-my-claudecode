/**
 * `omc jq` (src/cli/commands/jq.ts): the filter runs in the tool worker, which is built from the current sources into a
 * temporary directory before the tests run. OMC_TOOL_WORKER_SCRIPT points the tool worker at it; the tracked
 * bridge/tool-worker.cjs is not rewritten. Exit codes are jq's: 3 for a filter that does not compile,
 * 124 for the time limit.
 */
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { jqCommand } from '../jq.js';

const REPO_ROOT = join(import.meta.dirname, '../../../..');

let TMP: string;

const stdin = (text: string) => async () => text;
const noStdin = async (): Promise<string> => {
  throw new Error('stdin must not be read');
};

let WORKER_DIR: string;

beforeAll(() => {
  // Built on every run into a directory of its own: a worker left by an earlier build must not answer for these tests.
  WORKER_DIR = mkdtempSync(join(tmpdir(), 'omc-jq-cli-worker-'));
  const script = join(WORKER_DIR, 'tool-worker.cjs');
  execFileSync(process.execPath, ['scripts/build-tool-worker.mjs', script], { cwd: REPO_ROOT, stdio: 'pipe', timeout: 60_000 });
  vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', script);
  TMP = mkdtempSync(join(tmpdir(), 'omc-jq-cli-'));
  writeFileSync(join(TMP, 'data.json'), '{"a":"from file"}');
}, 60_000);

afterAll(() => {
  vi.unstubAllEnvs();
  if (WORKER_DIR) rmSync(WORKER_DIR, { recursive: true, force: true });
  if (TMP) rmSync(TMP, { recursive: true, force: true });
});

describe('omc jq', () => {
  it('reads stdin and prints the result, with exit code 0', async () => {
    const result = await jqCommand(['-c', '.a'], { readStdin: stdin('{"a":1}') });
    expect(result).toEqual({ code: 0, stdout: '1\n', stderr: '' });
  }, 30_000);

  it('reads the file argument instead of stdin', async () => {
    const result = await jqCommand(['-r', '.a', 'data.json'], { cwd: TMP, readStdin: noStdin });
    expect(result).toEqual({ code: 0, stdout: 'from file\n', stderr: '' });
  }, 30_000);

  it('does not read stdin with -n, and passes --arg and --argjson to the filter', async () => {
    const result = await jqCommand(['-n', '-c', '--arg', 's', 'x', '--argjson', 'n', '7', '[$s, $n]'], {
      readStdin: noStdin,
    });
    expect(result).toEqual({ code: 0, stdout: '["x",7]\n', stderr: '' });
  }, 30_000);

  it('exits with jq\'s code 3 and prints jq\'s message for a filter that does not compile', async () => {
    const result = await jqCommand(['.['], { readStdin: stdin('{}') });
    expect(result.code).toBe(3);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/syntax error/);
  }, 30_000);

  it('exits with 124 when the filter runs past --timeout', async () => {
    const result = await jqCommand(['--timeout', '200', '[repeat(1)]'], { readStdin: stdin('1') });
    expect(result.code).toBe(124);
    expect(result.stderr).toMatch(/time limit/);
  }, 30_000);

  it('exits with 2 and the usage line when no filter is given', async () => {
    const result = await jqCommand([], { readStdin: noStdin });
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/Usage: omc jq/);
  });

  it('exits with 2 for an unknown option', async () => {
    const result = await jqCommand(['--nosuchoption', '.'], { readStdin: noStdin });
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/Unknown option/);
  });

  it('exits with jq\'s code 5 when the filter fails while it runs', async () => {
    const result = await jqCommand(['.a.b'], { readStdin: stdin('"x"') });
    expect(result.code).toBe(5);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/Cannot index/);
  }, 30_000);

  it('exits with 2 and names --timeout for a value outside 1 to 60000, not a whole number, or without a value', async () => {
    for (const timeout of ['0', '60001', 'abc', '1e3', ' 5']) {
      const result = await jqCommand(['--timeout', timeout, '.'], { readStdin: noStdin });
      expect(result.code, `--timeout ${JSON.stringify(timeout)}`).toBe(2);
      expect(result.stderr, `--timeout ${JSON.stringify(timeout)}`).toMatch(/--timeout needs/);
    }
    const missing = await jqCommand(['.', '--timeout'], { readStdin: noStdin });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toMatch(/--timeout needs/);
  });

  it('accepts the largest --timeout, 60000', async () => {
    const result = await jqCommand(['--timeout', '60000', '.'], { readStdin: stdin('1') });
    expect(result).toEqual({ code: 0, stdout: '1\n', stderr: '' });
  }, 30_000);

  it('slurps all the JSON documents of stdin into one array with -s', async () => {
    const result = await jqCommand(['-s', '-c', '.'], { readStdin: stdin('1 2') });
    expect(result).toEqual({ code: 0, stdout: '[1,2]\n', stderr: '' });
  }, 30_000);

  it('reads a filter that starts with a dash after --', async () => {
    const result = await jqCommand(['-c', '--', '-.a'], { readStdin: stdin('{"a":1}') });
    expect(result).toEqual({ code: 0, stdout: '-1\n', stderr: '' });
  }, 30_000);

  it('prints -r strings exactly, with their spaces and blank lines', async () => {
    expect(await jqCommand(['-r', '.name'], { readStdin: stdin('{"name":""}') })).toEqual({
      code: 0,
      stdout: '\n',
      stderr: '',
    });
    expect(await jqCommand(['-r', '.s'], { readStdin: stdin('{"s":"  a  "}') })).toEqual({
      code: 0,
      stdout: '  a  \n',
      stderr: '',
    });
    expect(await jqCommand(['-r', '.[]'], { readStdin: stdin('["a",""]') })).toEqual({
      code: 0,
      stdout: 'a\n\n',
      stderr: '',
    });
  }, 30_000);

  it('prints -r output of several input documents, one line per result', async () => {
    const result = await jqCommand(['-r', '.a'], { readStdin: stdin('{"a":"x"}\n{"a":"y"}') });
    expect(result).toEqual({ code: 0, stdout: 'x\ny\n', stderr: '' });
  }, 30_000);

  it('prints -r strings with newlines and quotes as their text', async () => {
    const result = await jqCommand(['-r', '.s'], { readStdin: stdin('{"s":"line 1\\nline \\"2\\""}') });
    expect(result).toEqual({ code: 0, stdout: 'line 1\nline "2"\n', stderr: '' });
  }, 30_000);

  it('prints -r of a string, a large number and an object as jq does', async () => {
    const result = await jqCommand(['-r', '.[]'], { readStdin: stdin('["napis", 1234567890123456, {"a":"b"}]') });
    expect(result).toEqual({
      code: 0,
      stdout: 'napis\n1234567890123456\n{\n  "a": "b"\n}\n',
      stderr: '',
    });
  }, 30_000);

  it('exits with 3 and jq\'s message about the user filter for an unbalanced filter with -r', async () => {
    const result = await jqCommand(['-r', '.a), (.b'], { readStdin: stdin('{"a":1,"b":2}') });
    expect(result.code).toBe(3);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/syntax error/);
    expect(result.stderr).toContain('.a), (.b');
  }, 30_000);

  it('runs through the CLI program: argv after jq reaches the command, with its stdout and exit code', async () => {
    // Importing the CLI entry parses process.argv (vitest's) unless OMC_CLI_SKIP_PARSE is set. Only that variable is put
    // back: vi.unstubAllEnvs() would also drop OMC_TOOL_WORKER_SCRIPT from beforeAll, and the run below would then execute
    // the tracked bridge/tool-worker.cjs, which has no jq task.
    const previousSkipParse = process.env.OMC_CLI_SKIP_PARSE;
    process.env.OMC_CLI_SKIP_PARSE = '1';
    vi.resetModules();
    const { buildProgram } = await import('../../index.js').finally(() => {
      if (previousSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
      else process.env.OMC_CLI_SKIP_PARSE = previousSkipParse;
    });
    const written: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      written.push(String(chunk));
      return true;
    });
    const previousExitCode = process.exitCode;
    try {
      await buildProgram().parseAsync(['node', 'omc', 'jq', '-c', '.a', join(TMP, 'data.json')], { from: 'node' });
      expect(written.join('')).toBe('"from file"\n');
      expect(process.exitCode).toBe(0);
    } finally {
      write.mockRestore();
      process.exitCode = previousExitCode;
    }
  }, 30_000);

  it('exits with 2 for --arg without a value', async () => {
    const result = await jqCommand(['--arg', 'x'], { readStdin: noStdin });
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/needs a name and a value/);
  });
});
