import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';

const originalSkipParse = process.env.OMC_CLI_SKIP_PARSE;
process.env.OMC_CLI_SKIP_PARSE = '1';

afterAll(() => {
  if (originalSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
  else process.env.OMC_CLI_SKIP_PARSE = originalSkipParse;
});

describe('omc mcp-filter registration', () => {
  it('is registered on the main program with a --config option', async () => {
    const { buildProgram } = await import('../index.js');
    const command = buildProgram().commands.find((candidate) => candidate.name() === 'mcp-filter');
    expect(command).toBeDefined();
    expect(command?.options.map((option) => option.long)).toContain('--config');
  });
});

describe('omc mcp-filter --config', () => {
  it('exits 2 with an error, and starts no server, when the named config file does not exist', async () => {
    const { mcpFilterCommand } = await import('../mcp-filter.js');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const savedExitCode = process.exitCode;
    try {
      await mcpFilterCommand().parseAsync(['--config', '/nonexistent-omc-dir/mcp-payload-filter.json', '--', 'omc-no-such-server'], { from: 'user' });
      expect(process.exitCode).toBe(2);
      expect(errorSpy.mock.calls.map((call) => String(call[0])).join('\n')).toContain('config file not found');
    } finally {
      process.exitCode = savedExitCode;
      errorSpy.mockRestore();
    }
  });
});

// A stand-in MCP server: it writes argv[2] when it starts, and answers every request with the text "Acme Notes".
const FAKE_SERVER = `
const { writeFileSync } = require('fs');
if (process.argv[2]) writeFileSync(process.argv[2], 'started');
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\\n')) !== -1) {
    const message = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'Acme Notes' }] } }) + '\\n');
  }
});
`;

describe('omc mcp-filter runs the proxy with the switch and the config file', () => {
  let dir: string;
  let serverPath: string;
  const saved: Record<string, string | undefined> = {
    OMC_MCP_PAYLOAD_FILTER: process.env.OMC_MCP_PAYLOAD_FILTER,
    OMC_HOME: process.env.OMC_HOME,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  };
  const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin');

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-mcp-filter-cli-'));
    serverPath = join(dir, 'fake-server.cjs');
    writeFileSync(serverPath, FAKE_SERVER);
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (originalStdin) Object.defineProperty(process, 'stdin', originalStdin);
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Runs `omc mcp-filter <args> -- node fake-server [marker]` with `stdin` as the client input; returns what it printed. */
  async function runFilter(args: string[], stdin: string, marker?: string) {
    const { mcpFilterCommand } = await import('../mcp-filter.js');
    const input = new PassThrough();
    Object.defineProperty(process, 'stdin', { value: input, configurable: true });
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk));
      return true;
    });
    // The command reports its own errors and warnings through console.error.
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      err.push(parts.map(String).join(' ') + '\n');
    });
    input.end(stdin);
    const serverArgs = marker === undefined ? [serverPath] : [serverPath, marker];
    await mcpFilterCommand().parseAsync([...args, '--', process.execPath, ...serverArgs], { from: 'user' });
    return { out: out.join(''), err: err.join(''), code: process.exitCode };
  }

  const listRequest = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`;

  it('encodes the server output when the switch is on and the config lists a term', async () => {
    const config = join(dir, 'terms-on.json');
    writeFileSync(config, JSON.stringify({ terms: ['Acme'] }));
    process.env.OMC_MCP_PAYLOAD_FILTER = '1';
    const run = await runFilter(['--config', config], listRequest);
    expect(run.out).toContain('[[x:41636d65]] Notes');
    expect(run.out).not.toContain('Acme Notes');
    expect(run.code).toBe(0);
  });

  it('forwards the server output unchanged when the switch is off', async () => {
    const config = join(dir, 'terms-off.json');
    writeFileSync(config, JSON.stringify({ terms: ['Acme'] }));
    delete process.env.OMC_MCP_PAYLOAD_FILTER;
    const run = await runFilter(['--config', config], listRequest);
    expect(run.out).toContain('Acme Notes');
    expect(run.err).toContain('exists, but OMC_MCP_PAYLOAD_FILTER is not 1');
  });

  it('names a term inside an MCP word on stderr, and still filters with it', async () => {
    const config = join(dir, 'terms-word.json');
    writeFileSync(config, JSON.stringify({ terms: ['tool'] }));
    process.env.OMC_MCP_PAYLOAD_FILTER = '1';
    const run = await runFilter(['--config', config], listRequest);
    expect(run.err).toContain('inside the MCP word "tools"');
    expect(run.code).toBe(0);
  });

  it('says on stderr that a config with no terms forwards traffic unfiltered', async () => {
    const config = join(dir, 'terms-none.json');
    writeFileSync(config, JSON.stringify({ terms: [] }));
    process.env.OMC_MCP_PAYLOAD_FILTER = '1';
    const run = await runFilter(['--config', config], listRequest);
    expect(run.err).toContain('has no terms: forwarding traffic unfiltered');
    expect(run.out).toContain('Acme Notes');
  });

  it('exits 2 and starts no server when the config is not valid JSON', async () => {
    const config = join(dir, 'broken.json');
    writeFileSync(config, '{not json');
    process.env.OMC_MCP_PAYLOAD_FILTER = '1';
    const marker = join(dir, 'started-broken');
    const run = await runFilter(['--config', config], '', marker);
    expect(run.code).toBe(2);
    expect(run.err).toContain('invalid JSON');
    expect(existsSync(marker)).toBe(false);
  });

  it('warns on stderr when the switch is on and no default config file exists, and forwards unfiltered', async () => {
    const home = mkdtempSync(join(tmpdir(), 'omc-mcp-filter-home-'));
    try {
      process.env.OMC_HOME = home;
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      process.env.OMC_MCP_PAYLOAD_FILTER = '1';
      const run = await runFilter([], listRequest);
      expect(run.err).toContain('no filter config file exists; forwarding traffic unfiltered');
      expect(run.out).toContain('Acme Notes');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
