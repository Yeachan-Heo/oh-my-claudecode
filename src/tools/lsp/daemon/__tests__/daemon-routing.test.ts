import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { LspToolResult } from '../protocol.js';
import { callLspDaemon } from '../ensure.js';
import {
  CALLER,
  REPO_ROOT,
  registerDaemonTestHooks,
  scratch,
  type CallLspDaemon,
} from './daemon-harness.js';

registerDaemonTestHooks();

describe('LSP daemon call switch', () => {
  it('callLspDaemon refuses to run while OMC_LSP_DAEMON is not 1, and starts nothing', async () => {
    delete process.env.OMC_LSP_DAEMON;

    await expect(callLspDaemon('lsp_hover', { file: 'a.ts' }, CALLER)).rejects.toThrow('OMC_LSP_DAEMON is not 1');
  });
});

describe('LSP tools switch', () => {
  it('with the switch unset, lspTools is the same table as the local tools', async () => {
    delete process.env.OMC_LSP_DAEMON;
    vi.resetModules();

    const lsp = await import('../../../lsp-tools.js');

    expect(lsp.lspTools).toBe(lsp.lspLocalTools);
  });

  it('with the switch on and the daemon unavailable, the local handler answers and one stderr line is written', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    vi.resetModules();
    const { LspDaemonUnavailableError: Unavailable } = await import('../client.js');
    vi.doMock('../ensure.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../ensure.js')>()),
      callLspDaemon: async () => {
        throw new Unavailable('bundle missing');
      },
    }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const lsp = await import('../../../lsp-tools.js');
    type Handled = { name: string; handler: (args: Record<string, unknown>) => Promise<LspToolResult> };
    const wrapped = (lsp.lspTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_servers');
    const local = (lsp.lspLocalTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_servers');
    expect(wrapped).toBeDefined();
    expect(local).toBeDefined();

    const viaWrapper = await wrapped!.handler({});
    const viaLocal = await local!.handler({});
    await wrapped!.handler({});

    expect(viaWrapper).toEqual(viaLocal);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain('LSP daemon unavailable');
    errorSpy.mockRestore();
    delete process.env.OMC_LSP_DAEMON;
  });
});

describe('LSP tools routed through the daemon', () => {
  type Handled = { name: string; handler: (args: Record<string, unknown>) => Promise<LspToolResult> };

  afterEach(() => {
    vi.doUnmock('../ensure.js');
  });

  async function routedHover(daemonCall: CallLspDaemon): Promise<Handled> {
    vi.doMock('../ensure.js', () => ({ callLspDaemon: daemonCall }));
    const lsp = await import('../../../lsp-tools.js');
    const hover = (lsp.lspTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_hover');
    expect(hover).toBeDefined();
    return hover as Handled;
  }

  it('a tool call goes to the daemon with its name, arguments, output settings and timeout, and the daemon result is returned', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    process.env.OMC_LSP_TIMEOUT_MS = '600000';
    delete process.env.OMC_GROUPED_OUTPUT;
    vi.resetModules();
    const daemonResult: LspToolResult = { content: [{ type: 'text', text: 'from the daemon' }] };
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => daemonResult);
    const hover = await routedHover(callLspDaemon);
    const args = { file: 'a.ts', line: 1, character: 0 };

    await expect(hover.handler(args)).resolves.toBe(daemonResult);

    expect(callLspDaemon).toHaveBeenCalledTimes(1);
    const [name, sentArgs, context, timeoutMs] = callLspDaemon.mock.calls[0];
    expect(name).toBe('lsp_hover');
    expect(sentArgs).toEqual(args);
    expect(context).toEqual({ cwd: process.cwd(), groupedOutput: false });
    // A daemon call may wait for a server start (the longest initialize timeout, 5 min for Kotlin) and then for one request.
    expect(timeoutMs).toBeGreaterThanOrEqual(2 * 600_000);
  });

  it('a routed call sends this session OMC_GROUPED_OUTPUT with the call', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    process.env.OMC_GROUPED_OUTPUT = '1';
    vi.resetModules();
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => ({ content: [] }));
    const hover = await routedHover(callLspDaemon);

    await hover.handler({ file: 'a.ts', line: 1, character: 0 });

    expect(callLspDaemon.mock.calls[0][2]).toEqual({ cwd: process.cwd(), groupedOutput: true });
  });

  it('the daemon call timeout is capped at the longest timer the runtime accepts', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    process.env.OMC_LSP_TIMEOUT_MS = '2147483647';
    vi.resetModules();
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => ({ content: [] }));
    const hover = await routedHover(callLspDaemon);

    await hover.handler({ file: 'a.ts', line: 1, character: 0 });

    expect(callLspDaemon.mock.calls[0][3]).toBe(2_147_483_647);
  });

  it('an error raised by the daemon tool propagates, and the local tool does not run again', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    vi.resetModules();
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => {
      throw new Error('tool failed in the daemon');
    });
    const hover = await routedHover(callLspDaemon);

    // A local fallback would answer here; a rejection shows the error came from the daemon and was not retried locally.
    await expect(hover.handler({ file: 'a.ts', line: 1, character: 0 })).rejects.toThrow('tool failed in the daemon');
  });

  it('does not fall back to the local write tool when the daemon connection is lost after dispatch', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    process.env.OMC_LSP_APPLY = '1';
    vi.resetModules();
    const { LspDaemonUnavailableError: Unavailable } = await import('../client.js');
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => {
      throw new Unavailable('LSP daemon connection closed', true);
    });
    vi.doMock('../ensure.js', () => ({ callLspDaemon }));
    const lsp = await import('../../../lsp-tools.js');
    const replace = (lsp.lspTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_replace_symbol');
    expect(replace).toBeDefined();

    await expect(replace!.handler({ file: 'a.ts', symbol: 'add', new_body: 'function add() {}' })).rejects.toThrow(
      'LSP daemon connection closed',
    );
    expect(callLspDaemon).toHaveBeenCalledTimes(1);
  });

  it('gives lsp_diagnostics_directory its own whole-scan timeout', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    vi.resetModules();
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => ({ content: [] }));
    vi.doMock('../ensure.js', () => ({ callLspDaemon }));
    const lsp = await import('../../../lsp-tools.js');
    const directory = (lsp.lspTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_diagnostics_directory');
    expect(directory).toBeDefined();

    await directory!.handler({ directory: '/work' });

    expect(callLspDaemon).toHaveBeenCalledTimes(1);
    expect(callLspDaemon.mock.calls[0][3]).toBe(30 * 60 * 1000);
  });

  it('gives lsp_diagnostics a budget that includes opening the document and its full push-diagnostics wait', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    delete process.env.OMC_LSP_TIMEOUT_MS;
    vi.resetModules();
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => ({ content: [] }));
    vi.doMock('../ensure.js', () => ({ callLspDaemon }));
    const lsp = await import('../../../lsp-tools.js');
    const diagnostics = (lsp.lspTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_diagnostics');
    expect(diagnostics).toBeDefined();

    await diagnostics!.handler({ file: 'a.ts' });

    const { DEFAULT_LSP_REQUEST_TIMEOUT_MS, LSP_DOCUMENT_OPEN_SETTLE_MS, LSP_SERVERS } = await import('../../../lsp/index.js');
    const longestStart = Math.max(
      DEFAULT_LSP_REQUEST_TIMEOUT_MS,
      ...Object.values(LSP_SERVERS).map((server) => server.initializeTimeoutMs ?? 0),
    );
    const waitAfterStart = Math.max(DEFAULT_LSP_REQUEST_TIMEOUT_MS, lsp.LSP_DIAGNOSTICS_WAIT_MS);
    expect(longestStart).toBeGreaterThanOrEqual(5 * 60 * 1000);
    expect(callLspDaemon).toHaveBeenCalledTimes(1);
    expect(callLspDaemon.mock.calls[0][3]).toBe(longestStart + LSP_DOCUMENT_OPEN_SETTLE_MS + waitAfterStart);
    expect(callLspDaemon.mock.calls[0][3]).toBeGreaterThan(longestStart + DEFAULT_LSP_REQUEST_TIMEOUT_MS);
  });

  it('gives lsp_replace_symbol a budget covering its outline request, document opens and post-write diagnostics wait', async () => {
    process.env.OMC_LSP_DAEMON = '1';
    process.env.OMC_LSP_APPLY = '1';
    delete process.env.OMC_LSP_TIMEOUT_MS;
    vi.resetModules();
    const callLspDaemon = vi.fn<CallLspDaemon>(async () => ({ content: [] }));
    vi.doMock('../ensure.js', () => ({ callLspDaemon }));
    const lsp = await import('../../../lsp-tools.js');
    const replace = (lsp.lspTools as unknown as Handled[]).find((tool) => tool.name === 'lsp_replace_symbol');
    expect(replace).toBeDefined();

    await replace!.handler({ file: 'a.ts', symbol: 'add', new_body: 'function add() {}' });

    const { DEFAULT_LSP_REQUEST_TIMEOUT_MS, LSP_DOCUMENT_OPEN_SETTLE_MS, LSP_SERVERS } = await import('../../../lsp/index.js');
    const longestStart = Math.max(
      DEFAULT_LSP_REQUEST_TIMEOUT_MS,
      ...Object.values(LSP_SERVERS).map((server) => server.initializeTimeoutMs ?? 0),
    );
    const diagnosticsWait = Math.max(DEFAULT_LSP_REQUEST_TIMEOUT_MS, lsp.LSP_DIAGNOSTICS_WAIT_MS);
    expect(callLspDaemon).toHaveBeenCalledTimes(1);
    expect(callLspDaemon.mock.calls[0][3]).toBe(
      longestStart + 2 * LSP_DOCUMENT_OPEN_SETTLE_MS + DEFAULT_LSP_REQUEST_TIMEOUT_MS + diagnosticsWait,
    );
  });
});

describe('LSP daemon bundle', () => {
  it('the bundle from the build script starts, and --status reports the daemon as not reachable', () => {
    const bundle = path.join(REPO_ROOT, 'node_modules', '.cache', 'lsp-daemon-test', 'lsp-daemon.cjs');
    // A stale bundle from an earlier build must not pass the check.
    fs.rmSync(bundle, { force: true });
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-lsp-daemon.mjs'), bundle], {
      cwd: REPO_ROOT,
      stdio: 'ignore',
    });
    expect(fs.existsSync(bundle)).toBe(true);

    const output = execFileSync(process.execPath, [bundle, '--status'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, XDG_RUNTIME_DIR: scratch },
    });

    expect(JSON.parse(output)).toMatchObject({ reachable: false, pid: null, pidAlive: false });
  }, 120_000);
});
