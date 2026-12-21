import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildAllTools } from '../../../mcp/tool-registry.js';
import { createBinaryTools, BINARY_OUTPUT_MAX } from '../tools.js';
import { binaryStateDir, currentProject } from '../project.js';
import { GhidraWorker } from '../worker.js';

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-ghidra-worker.py');

type Result = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type Tool = { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }; handler: (args: unknown) => Promise<Result> };

let root = '';
let binary = '';
let ghidraDir = '';
let savedStateDir: string | undefined;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-binary-tools-'));
  ghidraDir = join(root, 'ghidra');
  mkdirSync(ghidraDir);
  binary = join(root, 'sample.bin');
  writeFileSync(binary, 'ELF');
  // The current binary is kept in the OMC state directory: keep it in the temporary directory.
  savedStateDir = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = join(root, 'state');
});

afterAll(() => {
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(binaryStateDir(), { recursive: true, force: true });
});

function toolsWith(env: Record<string, string>): Map<string, Tool> {
  const worker = new GhidraWorker({ script: FAKE, env: { PATH: process.env.PATH ?? '', ...env } });
  return new Map((createBinaryTools(worker) as unknown as Tool[]).map((tool) => [tool.name, tool]));
}

const tools = () => toolsWith({ GHIDRA_INSTALL_DIR: ghidraDir });

function call(name: string, args: Record<string, unknown>, table = tools()): Promise<Result> {
  const tool = table.get(name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.handler(args);
}

const textOf = (result: Result): string => result.content.map((part) => part.text).join('\n');

describe('binary tools registration', () => {
  it('has the five tools of the group, with the hints of their kind', () => {
    const table = tools();
    expect([...table.keys()]).toEqual(['binary_open', 'binary_list', 'binary_get', 'binary_edit', 'binary_script']);
    expect(table.get('binary_list')?.annotations?.readOnlyHint).toBe(true);
    expect(table.get('binary_script')?.annotations?.destructiveHint).toBe(true);
    expect(table.get('binary_edit')?.annotations?.destructiveHint).not.toBe(true);
  });

  it('is registered only when OMC_ENABLE_TOOLS names the binary group', () => {
    expect(buildAllTools({}).map((tool) => tool.name)).not.toContain('binary_open');
    expect(buildAllTools({ OMC_ENABLE_TOOLS: 'binary' }).filter((tool) => tool.category === 'binary').map((tool) => tool.name)).toEqual([
      'binary_open',
      'binary_list',
      'binary_get',
      'binary_edit',
      'binary_script',
    ]);
    expect(buildAllTools({ OMC_ENABLE_TOOLS: 'binary', OMC_DISABLE_TOOLS: 'binary' }).map((tool) => tool.name)).not.toContain('binary_open');
  });
});

describe('binary_open and the current binary', () => {
  it('refuses a list before any binary is open', async () => {
    const result = await call('binary_list', { kind: 'functions' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('No binary is open');
  });

  it('opens a binary and lists its functions, framed as untrusted data', async () => {
    const opened = await call('binary_open', { path: binary });
    expect(opened.isError).toBeFalsy();
    expect(textOf(opened)).toContain('sample.bin');
    const listed = await call('binary_list', { kind: 'functions' });
    expect(textOf(listed)).toContain('add');
    expect(textOf(listed)).toContain('UNTRUSTED CLI RESPONSE');
  });

  it('keeps the project of an unchanged binary, and starts a new project when the binary is rebuilt', async () => {
    await call('binary_open', { path: binary });
    const first = await currentProject();
    expect(existsSync(join(first!.projectLocation, `${first!.id}.fake.json`))).toBe(true);

    await call('binary_open', { path: binary });
    expect((await currentProject())!.id).toBe(first!.id);
    expect(existsSync(join(first!.projectLocation, `${first!.id}.fake.json`))).toBe(true);

    writeFileSync(binary, 'ELF rebuilt');
    try {
      expect((await call('binary_open', { path: binary })).isError).toBeFalsy();
    } finally {
      writeFileSync(binary, 'ELF');
    }
    const second = await currentProject();
    expect(second!.id).not.toBe(first!.id);
    expect(existsSync(join(second!.projectLocation, `${second!.id}.fake.json`))).toBe(true);
    expect(existsSync(join(first!.projectLocation, `${first!.id}.fake.json`))).toBe(false);
  });

  it('refuses a binary that does not exist', async () => {
    const result = await call('binary_open', { path: join(root, 'missing.bin') });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Binary not found');
  });

  it('reports the missing Ghidra install when opening a binary', async () => {
    const result = await call('binary_open', { path: binary }, toolsWith({}));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Ghidra not found');
  });
});

describe('binary_list, binary_get and binary_edit', () => {
  beforeEach(async () => {
    await call('binary_open', { path: binary });
  });

  it('lists strings and imports', async () => {
    expect(textOf(await call('binary_list', { kind: 'strings' }))).toContain('hello world');
    expect(textOf(await call('binary_list', { kind: 'imports' }))).toContain('printf');
  });

  it('shows the decompiled code of a function by name', async () => {
    const result = await call('binary_get', { name: 'add', view: 'decompile' });
    expect(textOf(result)).toContain('return a + b');
  });

  it('shows the disassembly from an address', async () => {
    const result = await call('binary_get', { addr: '00101000', view: 'disasm' });
    expect(textOf(result)).toContain('PUSH RBP');
  });

  it('refuses a get with neither an address nor a name, or with both', async () => {
    expect((await call('binary_get', { view: 'decompile' })).isError).toBe(true);
    expect((await call('binary_get', { addr: '00101000', name: 'add', view: 'decompile' })).isError).toBe(true);
  });

  it('caps a long answer to the output budget and says how much was cut', async () => {
    const result = await call('binary_get', { name: 'big', view: 'decompile' });
    const text = textOf(result);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(BINARY_OUTPUT_MAX);
    expect(text).toContain('bytes cut');
  });

  it('renames a function, and the next list shows the new name', async () => {
    const edited = await call('binary_edit', { name: 'add', rename: 'sum' });
    expect(edited.isError).toBeFalsy();
    const listed = textOf(await call('binary_list', { kind: 'functions' }));
    expect(listed).toContain('sum');
    expect(listed).not.toContain(' add');
  });

  it('comments an address and retypes the return type of a function', async () => {
    expect((await call('binary_edit', { addr: '00101000', comment: 'entry' })).isError).toBeFalsy();
    expect((await call('binary_edit', { name: 'add', retype: 'int' })).isError).toBeFalsy();
  });

  it('refuses an edit with two actions, with none, with a bad name or an unknown type', async () => {
    expect((await call('binary_edit', { name: 'add', rename: 'sum', comment: 'x' })).isError).toBe(true);
    expect((await call('binary_edit', { name: 'add' })).isError).toBe(true);
    expect((await call('binary_edit', { name: 'add', rename: '1bad' })).isError).toBe(true);
    expect((await call('binary_edit', { name: 'add', retype: 'banana' })).isError).toBe(true);
  });
});

describe('binary_script', () => {
  beforeEach(async () => {
    await call('binary_open', { path: binary });
  });

  it('runs the code and returns its output', async () => {
    const result = await call('binary_script', { code: 'print(1)' });
    expect(textOf(result)).toContain('script ran');
  });

  it('reports a worker that exits while the code runs, and the next call starts a new worker', async () => {
    const failed = await call('binary_script', { code: 'crash' });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain('exited with code 3');
    expect(textOf(await call('binary_list', { kind: 'functions' }))).toContain('add');
  });
});
