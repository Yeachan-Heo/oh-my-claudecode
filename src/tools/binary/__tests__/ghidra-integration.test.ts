/**
 * The binary tools against a real Ghidra. Runs only where GHIDRA_INSTALL_DIR names an install and a C compiler is on PATH.
 * The CI runners have no Ghidra, so this file is skipped there; the protocol is tested with a fake worker in the other tests.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBinaryTools } from '../tools.js';
import { GhidraWorker } from '../worker.js';

const ghidraDir = process.env.GHIDRA_INSTALL_DIR ?? '';
const compiler = spawnSync('cc', ['--version'], { encoding: 'utf8' });
const runnable = ghidraDir !== '' && compiler.status === 0;

type Result = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type Tool = { name: string; handler: (args: unknown) => Promise<Result> };

describe.skipIf(!runnable)('Ghidra integration (skipped: needs GHIDRA_INSTALL_DIR and cc; CI has no Ghidra)', () => {
  let root = '';
  let tools: Map<string, Tool>;
  let worker: GhidraWorker | undefined;
  let savedStateDir: string | undefined;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-ghidra-it-'));
    const source = join(root, 'sample.c');
    writeFileSync(source, 'int add(int a, int b) { return a + b; }\nint main(void) { return add(1, 2); }\n');
    const built = spawnSync('cc', ['-g', '-O0', '-o', join(root, 'sample'), source], { encoding: 'utf8' });
    expect(built.status).toBe(0);
    savedStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(root, 'state');
    worker = new GhidraWorker({ env: { ...process.env, GHIDRA_INSTALL_DIR: ghidraDir } });
    tools = new Map((createBinaryTools(worker) as unknown as Tool[]).map((tool) => [tool.name, tool]));
  });

  afterAll(() => {
    worker?.stop();
    if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = savedStateDir;
    // The state directory is under root, so removing root removes the projects and current.json of this suite only.
    rmSync(root, { recursive: true, force: true });
  });

  const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.handler(args);
  const textOf = (result: Result) => result.content.map((part) => part.text).join('\n');

  it('lists, shows, renames and re-lists a function of a compiled binary', async () => {
    await call('binary_open', { path: join(root, 'sample') });
    expect(textOf(await call('binary_list', { kind: 'functions' }))).toContain('add');
    expect(textOf(await call('binary_get', { name: 'add', view: 'decompile' }))).toContain('return');
    expect((await call('binary_edit', { name: 'add', rename: 'sum' })).isError).toBeFalsy();
    expect(textOf(await call('binary_list', { kind: 'functions' }))).toContain('sum');
  }, 600_000);
});
