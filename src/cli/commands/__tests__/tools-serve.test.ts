/**
 * `omc tools call` and `omc tools serve`: the local call runs the same policy as the HTTP endpoint and prints its
 * envelope; serve refuses to start without a token of at least 24 characters. Temporary directories only.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolDef } from '../../../mcp/tool-registry.js';
import { startToolsHttpServer } from '../../../tools/http-invoke.js';
import { memorySaveTool } from '../../../tools/memory-save.js';
import { disconnectAll } from '../../../tools/lsp/client.js';
import { toolsCommand } from '../tools-serve.js';

// The call closes the language servers a tool may have started. The mock records that call and starts nothing.
vi.mock('../../../tools/lsp/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../tools/lsp/client.js')>()),
  disconnectAll: vi.fn(async () => undefined),
}));

// The serve command starts the endpoint. The real start is kept; a test that must see no start makes the mock fail.
vi.mock('../../../tools/http-invoke.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../tools/http-invoke.js')>();
  return { ...actual, startToolsHttpServer: vi.fn(actual.startToolsHttpServer) };
});

// A tool that is not read-only and has no category: only OMC_TOOLS_HTTP_ALLOW lets the policy run it, so a test that runs it
// proves that the CLI reads the allow list.
const writeTool: ToolDef = {
  name: 'fake_write',
  description: 'changes something',
  schema: {},
  annotations: { readOnlyHint: false },
  handler: async () => ({ content: [{ type: 'text', text: 'written' }] }),
};

// A read-only tool that ran and reported an error: the handler answers isError instead of throwing.
const failingTool: ToolDef = {
  name: 'fake_failing',
  description: 'answers an error result',
  schema: {},
  annotations: { readOnlyHint: true },
  handler: async () => ({ isError: true, content: [{ type: 'text', text: 'tool failed: bad input' }] }),
};

let dir: string;
let logs: string[];
let errors: string[];

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-tools-cli-')));
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe('omc tools call', () => {
  it('prints the envelope of a read-only tool and exits 0', async () => {
    await toolsCommand({ env: {} }).parseAsync(
      ['call', 'notepad_read', '--args', JSON.stringify({ workingDirectory: dir })],
      { from: 'user' },
    );
    const body = JSON.parse(logs.join('\n')) as { ok: boolean };
    expect(body.ok).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('exits 1 with the 404 envelope for a tool the policy does not allow, and does not run it', async () => {
    await toolsCommand({ env: {} }).parseAsync(
      ['call', 'state_clear', '--args', JSON.stringify({ mode: 'ralph', workingDirectory: dir })],
      { from: 'user' },
    );
    const body = JSON.parse(logs.join('\n')) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe('tool not found: state_clear');
    expect(process.exitCode).toBe(1);
  });

  it('exits 1 when the tool ran and answered an error result', async () => {
    await toolsCommand({ env: {}, tools: [failingTool] }).parseAsync(['call', 'fake_failing', '--args', '{}'], { from: 'user' });
    const body = JSON.parse(logs.join('\n')) as { ok: boolean; result: { isError?: boolean } };
    expect(body.ok).toBe(true);
    expect(body.result.isError).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it('refuses a tool that is not read-only when OMC_TOOLS_HTTP_ALLOW does not name it', async () => {
    await toolsCommand({ env: {}, tools: [writeTool] }).parseAsync(['call', 'fake_write', '--args', '{}'], { from: 'user' });
    const body = JSON.parse(logs.join('\n')) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe('tool not found: fake_write');
    expect(process.exitCode).toBe(1);
  });

  it('runs a tool named in OMC_TOOLS_HTTP_ALLOW and exits 0 for its success', async () => {
    await toolsCommand({ env: { OMC_TOOLS_HTTP_ALLOW: 'fake_write' }, tools: [writeTool] }).parseAsync(
      ['call', 'fake_write', '--args', '{}'],
      { from: 'user' },
    );
    const body = JSON.parse(logs.join('\n')) as { ok: boolean; result: { isError?: boolean } };
    expect(body.ok).toBe(true);
    expect(body.result.isError).not.toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('closes the language servers after the call, also when the policy refuses the tool', async () => {
    vi.mocked(disconnectAll).mockClear();
    await toolsCommand({ env: {} }).parseAsync(['call', 'state_clear', '--args', '{}'], { from: 'user' });
    expect(disconnectAll).toHaveBeenCalledTimes(1);
  });

  it('exits 1 with a message when --args is not JSON', async () => {
    await toolsCommand({ env: {} }).parseAsync(['call', 'notepad_read', '--args', '{'], { from: 'user' });
    expect(errors.join('\n')).toMatch(/--args/);
    expect(process.exitCode).toBe(1);
  });
});

describe('omc tools with OMC_ONLY_TOOLS', () => {
  const REPLY = { content: [{ type: 'text' as const, text: 'ok' }], isError: false };
  let base: string;
  let project: string;
  let work: string;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-tools-cli-only-')));
    project = join(base, 'project');
    work = join(base, 'work');
    mkdirSync(project);
    mkdirSync(work);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('lists only the memory group: a tool outside it is not found', async () => {
    await toolsCommand({ env: { OMC_ONLY_TOOLS: 'memory' } }).parseAsync(
      ['call', 'notepad_read', '--args', JSON.stringify({ workingDirectory: dir })],
      { from: 'user' },
    );
    const body = JSON.parse(logs.join('\n')) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe('tool not found: notepad_read');
    expect(process.exitCode).toBe(1);
  });

  it('writes to the project that OMC_MEMORY_PROJECT names, whatever workingDirectory the call gives', async () => {
    const save = vi.spyOn(memorySaveTool, 'handler').mockResolvedValue(REPLY);
    await toolsCommand({
      env: { OMC_ONLY_TOOLS: 'memory', OMC_MEMORY_PROJECT: project, OMC_TOOLS_HTTP_ALLOW: 'memory_save' },
    }).parseAsync(
      ['call', 'memory_save', '--args', JSON.stringify({ title: 'Cache', content: 'Use Redis.', workingDirectory: work })],
      { from: 'user' },
    );
    const body = JSON.parse(logs.join('\n')) as { ok: boolean };
    expect(body.ok).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toMatchObject({ workingDirectory: project });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('refuses a call of the group when OMC_MEMORY_PROJECT names no project, and runs nothing', async () => {
    const save = vi.spyOn(memorySaveTool, 'handler').mockResolvedValue(REPLY);
    await toolsCommand({
      env: { OMC_ONLY_TOOLS: 'memory', OMC_MEMORY_PROJECT: join(base, 'missing'), OMC_TOOLS_HTTP_ALLOW: 'memory_save' },
    }).parseAsync(['call', 'memory_save', '--args', JSON.stringify({ title: 'Cache', content: 'Use Redis.' })], {
      from: 'user',
    });
    const body = JSON.parse(logs.join('\n')) as { ok: boolean; result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(body.ok).toBe(true);
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/Memory refused/);
    expect(save).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('refuses an unknown group before it runs a tool, naming the group', async () => {
    await toolsCommand({ env: { OMC_ONLY_TOOLS: 'nosuchgroup' } }).parseAsync(['call', 'notepad_read', '--args', '{}'], {
      from: 'user',
    });
    expect(errors.join('\n')).toMatch(/nosuchgroup/);
    expect(logs).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it('refuses to start the endpoint with an unknown group, naming the group', async () => {
    const start = vi.mocked(startToolsHttpServer);
    start.mockRejectedValueOnce(new Error('the endpoint must not start'));
    try {
      await toolsCommand({ env: { OMC_TOOLS_HTTP_TOKEN: 'a'.repeat(24), OMC_ONLY_TOOLS: 'nosuchgroup' } }).parseAsync(
        ['serve', '--port', '0'],
        { from: 'user' },
      );
      expect(errors.join('\n')).toMatch(/nosuchgroup/);
      expect(start).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    } finally {
      start.mockReset();
    }
  });

  it('keeps the full registry without OMC_ONLY_TOOLS, and a blank value changes nothing', async () => {
    await toolsCommand({ env: { OMC_ONLY_TOOLS: ' ' } }).parseAsync(
      ['call', 'notepad_read', '--args', JSON.stringify({ workingDirectory: dir })],
      { from: 'user' },
    );
    const body = JSON.parse(logs.join('\n')) as { ok: boolean };
    expect(body.ok).toBe(true);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('does not list memory_save without OMC_ONLY_TOOLS and without OMC_MEMORY=1', async () => {
    await toolsCommand({ env: {} }).parseAsync(['call', 'memory_save', '--args', '{}'], { from: 'user' });
    expect(JSON.parse(logs.join('\n'))).toMatchObject({ ok: false, error: 'tool not found: memory_save' });
  });
});

describe('omc tools serve', () => {
  it('refuses to start with a token shorter than 24 characters', async () => {
    await toolsCommand({ env: { OMC_TOOLS_HTTP_TOKEN: 'short-token' } }).parseAsync(['serve', '--port', '0'], {
      from: 'user',
    });
    expect(errors.join('\n')).toMatch(/OMC_TOOLS_HTTP_TOKEN/);
    expect(process.exitCode).toBe(1);
  });

  it('refuses to start without a token', async () => {
    await toolsCommand({ env: {} }).parseAsync(['serve', '--port', '0'], { from: 'user' });
    expect(errors.join('\n')).toMatch(/OMC_TOOLS_HTTP_TOKEN/);
    expect(process.exitCode).toBe(1);
  });
});
