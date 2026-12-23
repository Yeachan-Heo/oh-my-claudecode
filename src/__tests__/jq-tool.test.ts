/**
 * jq_query (src/tools/jq-tools.ts): the built-in jq in the opt-in group `jq`. The filter runs in the tool worker, so the
 * worker is built from the current sources into a temporary directory before the tests run, and OMC_TOOL_WORKER_SCRIPT
 * points the tool worker at it. The tracked bridge/tool-worker.cjs is not rewritten.
 */
import { execFileSync, spawn } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildAllTools } from '../mcp/tool-registry.js';

const REPO_ROOT = join(import.meta.dirname, '../..');

let workerDir = '';
const sandbox = vi.hoisted(() => ({ root: '' }));

vi.mock('../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/worktree-paths.js')>('../lib/worktree-paths.js');
  return { ...actual, validateWorkingDirectory: vi.fn(() => sandbox.root) };
});

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const jqTool = (env: Record<string, string | undefined> = { OMC_ENABLE_TOOLS: 'jq' }) => {
  const tool = buildAllTools(env).find((t) => t.name === 'jq_query');
  if (!tool) throw new Error('jq_query is not registered');
  return tool;
};

const call = async (args: Record<string, unknown>): Promise<ToolResult> =>
  (await jqTool().handler(args)) as ToolResult;

beforeAll(() => {
  // Built on every run into a directory of its own: a worker left by an earlier build must not answer for these tests.
  workerDir = mkdtempSync(join(tmpdir(), 'omc-jq-worker-'));
  const script = join(workerDir, 'tool-worker.cjs');
  execFileSync(process.execPath, ['scripts/build-tool-worker.mjs', script], { cwd: REPO_ROOT, stdio: 'pipe', timeout: 60_000 });
  vi.stubEnv('OMC_TOOL_WORKER_SCRIPT', script);
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-jq-tool-')));
  sandbox.root = join(base, 'project');
  mkdirSync(sandbox.root);
  writeFileSync(join(sandbox.root, 'data.json'), '{"a":1}');
}, 60_000);

afterAll(() => {
  vi.unstubAllEnvs();
  if (workerDir) rmSync(workerDir, { recursive: true, force: true });
  if (sandbox.root) rmSync(join(sandbox.root, '..'), { recursive: true, force: true });
});

describe('jq_query', () => {
  it('filters JSON text and prints the result compact', async () => {
    const result = await call({ input: '{"a":[1,2,3]}', filter: '.a | map(. * 2)', compact: true });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe('[2,4,6]');
  }, 30_000);

  it('prints a string without quotes with raw', async () => {
    const result = await call({ input: '{"name":"x"}', filter: '.name', raw: true });
    expect(result.content[0].text).toBe('x');
  }, 30_000);

  it('passes a JSON variable with argjson', async () => {
    const result = await call({ filter: '$n', argjson: { n: 7 }, input: 'null' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe('7');
  }, 30_000);

  it('stops a filter that runs past timeoutMs, and the next call still works', async () => {
    const started = Date.now();
    const stopped = await call({ input: '1', filter: '[repeat(1)]', timeoutMs: 500 });
    expect(stopped.isError).toBe(true);
    expect(stopped.content[0].text).toMatch(/time limit/);
    expect(Date.now() - started).toBeLessThan(3000);
    const next = await call({ input: '{"a":1}', filter: '.a', compact: true });
    expect(next.content[0].text).toBe('1');
  }, 30_000);

  it('refuses a file outside the project', async () => {
    const result = await call({ file: '/etc/passwd', filter: '.' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/outside the project root/);
  }, 30_000);

  it('reads a file inside the project and frames its result as untrusted', async () => {
    const result = await call({ file: join(sandbox.root, 'data.json'), filter: '.a', compact: true });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe(
      '\n--- UNTRUSTED CLI RESPONSE (jq_query:file) ---\n1\n--- END UNTRUSTED CLI RESPONSE ---\n',
    );
  }, 30_000);

  it.skipIf(process.platform === 'win32')('refuses a named pipe in the project instead of waiting for a writer', async () => {
    const fifo = join(sandbox.root, 'pipe.json');
    execFileSync('mkfifo', [fifo]);
    // Without the check, the read below waits for this writer and then runs jq on its text.
    const writer = spawn('sh', ['-c', 'printf "{}" > "$1"', 'sh', fifo]);
    try {
      const result = await call({ file: fifo, filter: '.' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/not a regular file/);
    } finally {
      writer.kill();
    }
  }, 30_000);

  it('caps a file result of 100 KB inside the frame, and the frame counts in the cap', async () => {
    writeFileSync(join(sandbox.root, 'big.json'), JSON.stringify('x'.repeat(100_000)));
    const result = await call({ file: join(sandbox.root, 'big.json'), filter: '.', raw: true });
    const text = result.content[0].text;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(64 * 1024);
    expect(text).toContain('UNTRUSTED CLI RESPONSE (jq_query:file)');
    expect(text).toMatch(/\[\d+ bytes cut\]/);
  }, 30_000);

  it('frames a jq error on a file input as untrusted', async () => {
    const result = await call({ file: join(sandbox.root, 'data.json'), filter: '.[' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('UNTRUSTED CLI RESPONSE (jq_query:file)');
    expect(result.content[0].text).toMatch(/syntax error/);
  }, 30_000);

  it('needs exactly one of input and file', async () => {
    const neither = await call({ filter: '.' });
    expect(neither.isError).toBe(true);
    const both = await call({ input: '{}', file: join(sandbox.root, 'data.json'), filter: '.' });
    expect(both.isError).toBe(true);
  });

  it('returns jq\'s message as an error for a filter that does not compile', async () => {
    const result = await call({ input: '{}', filter: '.[' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/syntax error/);
  }, 30_000);

  it('caps a result of 100 KB at 64 KB and says how many bytes were cut', async () => {
    const result = await call({ input: JSON.stringify('x'.repeat(100_000)), filter: '.', raw: true });
    const text = result.content[0].text;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(64 * 1024);
    expect(text).toMatch(/\[\d+ bytes cut\]/);
  }, 30_000);
});

describe('jq group registration', () => {
  it('is absent from the registry by default', () => {
    expect(buildAllTools({}).map((t) => t.name)).not.toContain('jq_query');
  });

  it('is present with the category jq when OMC_ENABLE_TOOLS names jq', () => {
    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'jq' }).find((t) => t.name === 'jq_query');
    expect(tool?.category).toBe('jq');
  });

  it('is hidden again when OMC_DISABLE_TOOLS names jq', () => {
    expect(buildAllTools({ OMC_ENABLE_TOOLS: 'jq', OMC_DISABLE_TOOLS: 'jq' }).map((t) => t.name)).not.toContain('jq_query');
  });
});
