/**
 * `omc tools call` and `omc tools serve`: the local call runs the same policy as the HTTP endpoint and prints its
 * envelope; serve refuses to start without a token of at least 24 characters. Temporary directories only.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolDef } from '../../../mcp/tool-registry.js';
import { disconnectAll } from '../../../tools/lsp/client.js';
import { toolsCommand } from '../tools-serve.js';

// The call closes the language servers a tool may have started. The mock records that call and starts nothing.
vi.mock('../../../tools/lsp/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../tools/lsp/client.js')>()),
  disconnectAll: vi.fn(async () => undefined),
}));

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
  dir = mkdtempSync(join(tmpdir(), 'omc-tools-cli-'));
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
