import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { closeAllExtServers, configureExtManager } from '../ext-manager.js';
import { buildAllTools, type ToolDef } from '../tool-registry.js';

const EXT_ENV = { OMC_EXT_MANAGER: '1' };
const TOUCHED_VARIABLES = ['HOME', 'OMC_MCP_REGISTRY_PATH', 'EXT_TEST_NODE', 'EXT_TEST_KEY', 'EXT_TEST_TOKEN', 'EXT_TEST_MISSING'];

// Test double for a stdio MCP server, written into the temporary directory. argv[2] is JSON: failWithApiKey (refuse
// initialize with a message that repeats API_KEY). Argument 3 on are the arguments it was started with. Its tool `say`
// answers with those arguments, the API_KEY it got and EXT_TEST_KEY as it is in its environment.
const STUB_SOURCE = `import process from 'node:process';
import { createInterface } from 'node:readline';

const options = JSON.parse(process.argv[2] ?? '{}');
const extra = process.argv.slice(3);
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') {
    if (options.failWithApiKey) return send({ id, error: { code: -32000, message: 'refused key ' + process.env.API_KEY } });
    return send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'env', version: '1.0.0' } } });
  }
  if (method === 'tools/list') return send({ id, result: { tools: [{ name: 'say', inputSchema: { type: 'object', properties: {} } }] } });
  if (method === 'tools/call') {
    const seen = { extra, apiKey: process.env.API_KEY ?? null, fromShell: process.env.EXT_TEST_KEY ?? null };
    return send({ id, result: { content: [{ type: 'text', text: JSON.stringify(seen) }] } });
  }
  return send({ id, error: { code: -32601, message: 'method not found' } });
});
`;

function toolNamed(name: string): ToolDef {
  const found = buildAllTools(EXT_ENV).find((tool) => tool.name === name);
  if (!found) throw new Error(`tool ${name} is not registered`);
  return found;
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

describe('extension manager registry references', () => {
  let root: string;
  let stub: string;
  let onChange: Mock<() => void>;
  let saved: Record<string, string | undefined>;

  function writeRegistry(entries: Record<string, unknown>): void {
    writeFileSync(join(root, 'mcp-registry.json'), JSON.stringify(entries));
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-ext-env-'));
    stub = join(root, 'env-server.mjs');
    writeFileSync(stub, STUB_SOURCE);
    saved = Object.fromEntries(TOUCHED_VARIABLES.map((key) => [key, process.env[key]]));
    for (const key of TOUCHED_VARIABLES) delete process.env[key];
    process.env.HOME = root;
    process.env.OMC_MCP_REGISTRY_PATH = join(root, 'mcp-registry.json');
    process.env.EXT_TEST_NODE = process.execPath;
    onChange = vi.fn<() => void>();
    configureExtManager({ onChange, log: () => undefined });
  });

  afterEach(async () => {
    await closeAllExtServers();
    for (const key of TOUCHED_VARIABLES) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('expands ${VAR} and ${VAR:-default} in the command, the arguments and the env, and passes only those env values', async () => {
    process.env.EXT_TEST_TOKEN = 'tok-123';
    process.env.EXT_TEST_KEY = 'sk-live-abc';
    writeRegistry({
      envref: {
        command: '${EXT_TEST_NODE}',
        args: [stub, '{}', 'token=${EXT_TEST_TOKEN}', '${EXT_TEST_MISSING:-fallback}'],
        env: { API_KEY: '${EXT_TEST_KEY}' },
        dormant: true,
      },
    });

    const enabled = await toolNamed('ext_enable').handler({ name: 'envref' });
    expect(enabled.isError).toBeFalsy();
    expect(textOf(enabled)).toContain('Enabled envref: ext__envref__say');

    const said = await toolNamed('ext__envref__say').handler({});
    expect(said.isError).toBeFalsy();
    expect(textOf(said)).toContain('{"extra":["token=tok-123","fallback"],"apiKey":"sk-live-abc","fromShell":null}');
  }, 30_000);

  it('refuses to start a server whose variable is unset and has no default, and names only the variable', async () => {
    writeRegistry({
      unset: { command: process.execPath, args: [stub], env: { API_KEY: '${EXT_TEST_MISSING}' }, dormant: true },
    });

    const result = await toolNamed('ext_enable').handler({ name: 'unset' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('unset: environment variable EXT_TEST_MISSING is not set and has no default');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('does not show the value of a variable in the start error', async () => {
    process.env.EXT_TEST_KEY = 'sk-live-VALUE-9f2';
    writeRegistry({
      leak: {
        command: '${EXT_TEST_NODE}',
        args: [stub, '{"failWithApiKey":true}'],
        env: { API_KEY: '${EXT_TEST_KEY}' },
        dormant: true,
      },
    });

    const started = await toolNamed('ext_enable').handler({ name: 'leak' });
    expect(started.isError).toBe(true);
    const text = textOf(started);
    expect(text).toContain('leak did not start: the command of this server failed with error code -32000');
    for (const part of ['sk-live', 'VALUE-9f2']) expect(text).not.toContain(part);
    expect(onChange).not.toHaveBeenCalled();
  }, 30_000);
});
