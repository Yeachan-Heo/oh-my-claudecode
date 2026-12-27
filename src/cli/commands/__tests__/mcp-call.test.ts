import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';
import { addMcpCallCommands } from '../mcp-call.js';
import { mcpCommand } from '../mcp-registry.js';
import { buildToolArguments } from '../mcp-call.js';

const STUB_PATH = fileURLToPath(new URL('../../__tests__/fixtures/stub-mcp-server.mjs', import.meta.url));
const STUB_ENTRY = { command: process.execPath, args: [STUB_PATH] };
const ENV_STUB_PATH = fileURLToPath(new URL('../../__tests__/fixtures/stub-mcp-env-server.mjs', import.meta.url));
// The ad hoc --stdio value is split on spaces, so it is only exercised when the paths contain none.
const PLAIN_PATHS = !/\s/.test(`${process.execPath}${STUB_PATH}`);

/** A stdio entry that writes a marker file when it starts, so a test can see whether the server was started. */
function markerEntry(markerPath: string, extraArgs: string[] = []): { command: string; args: string[] } {
  const code = `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'started')`;
  return { command: process.execPath, args: ['-e', code, ...extraArgs] };
}

interface StubModule {
  createStubServer: () => Server;
}

async function loadStub(): Promise<StubModule> {
  return (await import(pathToFileURL(STUB_PATH).href)) as StubModule;
}

async function run(args: string[]): Promise<number> {
  process.exitCode = undefined;
  const command = mcpCommand();
  addMcpCallCommands(command);
  command.exitOverride();
  await command.parseAsync(args, { from: 'user' });
  return Number(process.exitCode ?? 0);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      data += chunk;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(() => {
      res.statusCode = 500;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A streamable HTTP server with the stub tool, answering only at /mcp; any other path gets 404. */
async function startStreamableStub() {
  const stub = await loadStub();
  return startHttpServer(async (req, res) => {
    if (req.url !== '/mcp') {
      res.statusCode = 404;
      res.end();
      return;
    }
    const body = await readBody(req);
    const server = stub.createStubServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined);
  });
}

describe('omc mcp servers, tools and call', () => {
  let root: string;
  let projectDir: string;
  let previousCwd: string;
  let logSpy: MockInstance<typeof console.log>;
  let errorSpy: MockInstance<typeof console.error>;
  const servers: Array<{ close: () => Promise<void> }> = [];

  function writeUserConfig(mcpServers: Record<string, unknown>): void {
    writeFileSync(join(root, 'claude.json'), JSON.stringify({ mcpServers }));
  }

  function loggedJson(): unknown {
    return JSON.parse(logSpy.mock.calls.map((call) => String(call[0])).join('\n'));
  }

  function printedOutput(): string {
    return [...logSpy.mock.calls, ...errorSpy.mock.calls].map((call) => String(call[0])).join('\n');
  }

  /** Writes the plugin registry and the enabled flags of the config dir the tests stub as CLAUDE_CONFIG_DIR. */
  function writePluginRegistry(plugins: Record<string, unknown>, enabledPlugins: Record<string, boolean>): void {
    const configDir = join(root, 'claude-config');
    mkdirSync(join(configDir, 'plugins'), { recursive: true });
    writeFileSync(join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ enabledPlugins }));
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-mcp-call-'));
    projectDir = join(root, 'project');
    mkdirSync(projectDir);
    previousCwd = process.cwd();
    process.chdir(projectDir);
    vi.stubEnv('CLAUDE_MCP_CONFIG_PATH', join(root, 'claude.json'));
    vi.stubEnv('OMC_MCP_CALL', '1');
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude-config'));
    writeUserConfig({ stub: STUB_ENTRY });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
    clearSecurityConfigCache();
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  describe('servers', () => {
    it('lists configured servers by name, without env or header values', async () => {
      writeUserConfig({
        stub: { ...STUB_ENTRY, env: { STUB_SECRET: 's3cret-value' } },
        remote: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer tok-xyz' } },
      });

      expect(await run(['servers', '--json'])).toBe(0);

      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'remote', source: 'user', transport: 'http' },
      ]);
      const printed = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
      expect(printed).not.toContain('s3cret-value');
      expect(printed).not.toContain('tok-xyz');
    });

    it('marks an entry of an unknown type unsupported and lists the other servers', async () => {
      writeUserConfig({
        stub: STUB_ENTRY,
        odd: { type: 'grpc', url: 'grpc://127.0.0.1:9' },
        remote: { type: 'streamable-http', url: 'https://example.com/mcp' },
      });

      expect(await run(['servers', '--json'])).toBe(0);

      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'odd', source: 'user', transport: 'unsupported' },
        { name: 'remote', source: 'user', transport: 'http' },
      ]);
      expect(await run(['tools', 'odd'])).toBe(2);
    });

    it('lists local-scope servers of this project, which override the project and user servers of the same name', async () => {
      writeFileSync(join(root, 'claude.json'), JSON.stringify({
        mcpServers: { stub: STUB_ENTRY, shared: { command: 'user-shared' } },
        projects: {
          [process.cwd()]: {
            mcpServers: {
              shared: STUB_ENTRY,
              localOnly: { command: 'local-only' },
            },
          },
        },
      }));

      writeFileSync(join(projectDir, '.mcp.json'), JSON.stringify({
        mcpServers: { shared: { command: 'project-shared' } },
      }));

      expect(await run(['servers', '--json'])).toBe(0);

      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'shared', source: 'local', transport: 'stdio' },
        { name: 'localOnly', source: 'local', transport: 'stdio' },
      ]);

      logSpy.mockClear();
      expect(await run(['call', 'shared', 'echo', 'text=local', '--json'])).toBe(0);
      expect(loggedJson()).toEqual({ content: [{ type: 'text', text: 'local' }] });
    });

    it('finds local-scope servers under the git root from a subdirectory, and runs them without --allow-project-servers', async () => {
      const repo = join(root, 'repo');
      mkdirSync(join(repo, '.git'), { recursive: true });
      const sub = join(repo, 'packages', 'app');
      mkdirSync(sub, { recursive: true });
      process.chdir(sub);
      writeFileSync(join(root, 'claude.json'), JSON.stringify({
        projects: { [join(process.cwd(), '..', '..')]: { mcpServers: { stubLocal: STUB_ENTRY } } },
      }));

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([{ name: 'stubLocal', source: 'local', transport: 'stdio' }]);

      logSpy.mockClear();
      expect(await run(['call', 'stubLocal', 'echo', 'text=local', '--json'])).toBe(0);
      expect(loggedJson()).toEqual({ content: [{ type: 'text', text: 'local' }] });
    });

    it('lists the servers of enabled plugins as plugin:<plugin>:<server>, and calls them', async () => {
      const plugin = join(root, 'plugin-demo');
      mkdirSync(plugin);
      writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({
        mcpServers: { stub: { command: process.execPath, args: [STUB_PATH] } },
      }));
      const off = join(root, 'plugin-off');
      mkdirSync(off);
      writeFileSync(join(off, '.mcp.json'), JSON.stringify({ mcpServers: { hidden: STUB_ENTRY } }));
      const elsewhere = join(root, 'plugin-elsewhere');
      mkdirSync(elsewhere);
      writeFileSync(join(elsewhere, '.mcp.json'), JSON.stringify({ mcpServers: { far: STUB_ENTRY } }));
      writePluginRegistry(
        {
          'demo@market': [{ scope: 'user', installPath: plugin }],
          'off@market': [{ scope: 'user', installPath: off }],
          'elsewhere@market': [{ scope: 'project', projectPath: join(root, 'other-project'), installPath: elsewhere }],
        },
        { 'demo@market': true, 'off@market': false, 'elsewhere@market': true },
      );

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'plugin:demo:stub', source: 'plugin', transport: 'stdio' },
      ]);

      logSpy.mockClear();
      expect(await run(['call', 'plugin:demo:stub', 'echo', 'text=via-plugin', '--json'])).toBe(0);
      expect(loggedJson()).toEqual({ content: [{ type: 'text', text: 'via-plugin' }] });
    });

    it('lists the servers of a plugin .mcp.json written without the mcpServers key, and calls them', async () => {
      const plugin = join(root, 'plugin-plain');
      mkdirSync(plugin);
      writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({ plain: STUB_ENTRY }));
      writePluginRegistry({ 'plain@market': [{ scope: 'user', installPath: plugin }] }, { 'plain@market': true });

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'plugin:plain:plain', source: 'plugin', transport: 'stdio' },
      ]);

      logSpy.mockClear();
      expect(await run(['call', 'plugin:plain:plain', 'echo', 'text=flat', '--json'])).toBe(0);
      expect(loggedJson()).toEqual({ content: [{ type: 'text', text: 'flat' }] });
    });

    it('marks the servers that disabledMcpServers lists as disabled, and tools and call refuse them', async () => {
      writeFileSync(join(root, 'claude.json'), JSON.stringify({
        mcpServers: { stub: STUB_ENTRY, live: STUB_ENTRY },
        projects: { [process.cwd()]: { disabledMcpServers: ['stub', 'plugin:off:stubby'] } },
      }));
      const plugin = join(root, 'plugin-off');
      mkdirSync(plugin);
      writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { stubby: STUB_ENTRY } }));
      writePluginRegistry({ 'off@market': [{ scope: 'user', installPath: plugin }] }, { 'off@market': true });

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio', disabled: true },
        { name: 'live', source: 'user', transport: 'stdio' },
        { name: 'plugin:off:stubby', source: 'plugin', transport: 'stdio', disabled: true },
      ]);

      logSpy.mockClear();
      expect(await run(['servers'])).toBe(0);
      expect(printedOutput()).toContain('stub  user  stdio  disabled');
      expect(printedOutput()).not.toContain('live  user  stdio  disabled');

      expect(await run(['tools', 'stub'])).toBe(2);
      expect(await run(['call', 'plugin:off:stubby', 'echo'])).toBe(2);
      expect(await run(['call', 'live', 'echo', 'text=on', '--json'])).toBe(0);
    });

    it('finds local-scope servers of a linked worktree under its main checkout', async () => {
      const main = join(root, 'main');
      mkdirSync(join(main, '.git', 'worktrees', 'wt'), { recursive: true });
      writeFileSync(join(main, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
      const worktree = join(root, 'wt');
      mkdirSync(worktree);
      process.chdir(worktree);
      const mainPath = join(process.cwd(), '..', 'main');
      writeFileSync(join(worktree, '.git'), `gitdir: ${join(mainPath, '.git', 'worktrees', 'wt')}\n`);
      writeFileSync(join(root, 'claude.json'), JSON.stringify({
        projects: { [mainPath]: { mcpServers: { stubMain: STUB_ENTRY } } },
      }));

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([{ name: 'stubMain', source: 'local', transport: 'stdio' }]);

      logSpy.mockClear();
      expect(await run(['call', 'stubMain', 'echo', 'text=worktree', '--json'])).toBe(0);
      expect(loggedJson()).toEqual({ content: [{ type: 'text', text: 'worktree' }] });
    });

    it('skips a plugin whose files cannot be read, with a warning, and lists the other plugins', async () => {
      const broken = join(root, 'plugin-broken');
      mkdirSync(broken);
      writeFileSync(join(broken, '.mcp.json'), '{"mcpServers": {');
      const bom = join(root, 'plugin-bom');
      mkdirSync(bom);
      writeFileSync(join(bom, '.mcp.json'), `\uFEFF${JSON.stringify({ mcpServers: { bommed: STUB_ENTRY } })}`);
      const nulls = join(root, 'plugin-nulls');
      mkdirSync(nulls);
      writeFileSync(join(nulls, '.mcp.json'), JSON.stringify({ mcpServers: { nothing: null } }));
      writePluginRegistry(
        {
          'broken@market': [{ scope: 'user', installPath: broken }],
          'bom@market': [{ scope: 'user', installPath: bom }],
          'nulls@market': [{ scope: 'user', installPath: nulls }],
        },
        { 'broken@market': true, 'bom@market': true, 'nulls@market': true },
      );

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'plugin:bom:bommed', source: 'plugin', transport: 'stdio' },
        { name: 'plugin:nulls:nothing', source: 'plugin', transport: 'unsupported' },
      ]);
      expect(printedOutput()).toContain('Warning: skipped plugin broken@market');
    });

    it('refuses a plugin server that uses ${user_config.X}, which omc mcp cannot fill in', async () => {
      const plugin = join(root, 'plugin-cfg');
      mkdirSync(plugin);
      writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({
        mcpServers: { cfg: { command: process.execPath, args: [STUB_PATH], env: { TOKEN: '${user_config.token}' } } },
      }));
      writePluginRegistry({ 'cfg@market': [{ scope: 'user', installPath: plugin }] }, { 'cfg@market': true });

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'plugin:cfg:cfg', source: 'plugin', transport: 'stdio' },
      ]);
      expect(await run(['call', 'plugin:cfg:cfg', 'echo'])).toBe(2);
    });

    it('substitutes ${CLAUDE_PLUGIN_ROOT} with the install path, and reads the servers that the plugin manifest names by file', async () => {
      const seen: unknown[] = [];
      const http = await startHttpServer((req, res) => {
        seen.push(req.headers['x-plugin-root']);
        res.statusCode = 500;
        res.end();
      });
      servers.push(http);
      const plugin = join(root, 'plugin-pkg');
      mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
      mkdirSync(join(plugin, 'config'));
      writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'pkg', mcpServers: './config/servers.json' }));
      writeFileSync(join(plugin, 'config', 'servers.json'), JSON.stringify({
        mcpServers: {
          fromFile: { url: `http://127.0.0.1:${http.port}/mcp`, headers: { 'X-Plugin-Root': '${CLAUDE_PLUGIN_ROOT}' } },
        },
      }));
      writePluginRegistry({ 'pkg@market': [{ scope: 'user', installPath: plugin }] }, { 'pkg@market': true });

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'plugin:pkg:fromFile', source: 'plugin', transport: 'http' },
      ]);

      logSpy.mockClear();
      expect(await run(['call', 'plugin:pkg:fromFile', 'echo'])).toBe(1);
      expect(seen[0]).toBe(plugin);
    });

    it('exports CLAUDE_PLUGIN_ROOT, CLAUDE_PLUGIN_DATA and CLAUDE_PROJECT_DIR to a plugin stdio server, and substitutes them in its entry', async () => {
      const plugin = join(root, 'plugin-env');
      mkdirSync(plugin);
      writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({
        mcpServers: {
          envy: { command: process.execPath, args: [ENV_STUB_PATH], env: { STUB_FROM_CONFIG: '${CLAUDE_PLUGIN_DATA}/cache' } },
        },
      }));
      writePluginRegistry({ 'envy@market': [{ scope: 'user', installPath: plugin }] }, { 'envy@market': true });
      const data = join(root, 'claude-config', 'plugins', 'data', 'envy-market');

      expect(await run(['call', 'plugin:envy:envy', 'env'])).toBe(0);
      expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual({
        CLAUDE_PLUGIN_ROOT: plugin,
        CLAUDE_PLUGIN_DATA: data,
        CLAUDE_PROJECT_DIR: process.cwd(),
        STUB_FROM_CONFIG: `${data}/cache`,
      });
      expect(existsSync(data)).toBe(true);
    });

    it('reads every file of a plugin manifest mcpServers array, and skips an MCP bundle with a warning', async () => {
      const plugin = join(root, 'plugin-array');
      mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
      mkdirSync(join(plugin, 'config'));
      writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({
        name: 'arr',
        mcpServers: ['./config/one.json', './bundle.mcpb', './missing.json', 'https://user:pw@example.com/x.json?token=abc', { two: STUB_ENTRY }],
      }));
      writeFileSync(join(plugin, 'config', 'one.json'), JSON.stringify({ one: STUB_ENTRY }));
      writePluginRegistry({ 'arr@market': [{ scope: 'user', installPath: plugin }] }, { 'arr@market': true });

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'plugin:arr:one', source: 'plugin', transport: 'stdio' },
        { name: 'plugin:arr:two', source: 'plugin', transport: 'stdio' },
      ]);
      expect(printedOutput()).toContain('skipped ./bundle.mcpb');
      expect(printedOutput()).toContain('skipped ./missing.json in');
      expect(printedOutput()).toContain('the file does not exist');
      expect(printedOutput()).toContain('skipped https://example.com in');
      expect(printedOutput()).not.toContain('token=abc');
      expect(printedOutput()).not.toContain('user:pw');
    });

    it('takes the local install of a plugin over its user install, whatever their order', async () => {
      const userCopy = join(root, 'plugin-user-copy');
      const localCopy = join(root, 'plugin-local-copy');
      mkdirSync(userCopy);
      mkdirSync(localCopy);
      writeFileSync(join(userCopy, '.mcp.json'), JSON.stringify({ mcpServers: { s: STUB_ENTRY } }));
      writeFileSync(join(localCopy, '.mcp.json'), JSON.stringify({ mcpServers: { s: { command: join(root, 'no-such-server') } } }));
      writePluginRegistry(
        {
          'pick@market': [
            { scope: 'user', installPath: userCopy },
            { scope: 'local', projectPath: process.cwd(), installPath: localCopy },
          ],
        },
        { 'pick@market': true },
      );

      expect(await run(['call', 'plugin:pick:s', 'echo', 'text=x'])).toBe(1);
    });

    it('starts a plugin that has no enabledPlugins flag unless its manifest sets defaultEnabled to false', async () => {
      const on = join(root, 'plugin-default-on');
      const off = join(root, 'plugin-default-off');
      mkdirSync(join(on, '.claude-plugin'), { recursive: true });
      mkdirSync(join(off, '.claude-plugin'), { recursive: true });
      writeFileSync(join(on, '.mcp.json'), JSON.stringify({ mcpServers: { live: STUB_ENTRY } }));
      writeFileSync(join(off, '.mcp.json'), JSON.stringify({ mcpServers: { hidden: STUB_ENTRY } }));
      writeFileSync(join(off, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'off', defaultEnabled: false }));
      writePluginRegistry(
        {
          'on@market': [{ scope: 'user', installPath: on }],
          'off@market': [{ scope: 'user', installPath: off }],
        },
        {},
      );

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'plugin:on:live', source: 'plugin', transport: 'stdio' },
      ]);
    });

    it('reads the local settings at the repository root when started in a subdirectory of it', async () => {
      const repo = join(root, 'repo-local');
      mkdirSync(join(repo, '.git'), { recursive: true });
      mkdirSync(join(repo, '.claude'));
      const sub = join(repo, 'packages', 'app');
      mkdirSync(sub, { recursive: true });
      process.chdir(sub);
      writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'loc@market': false } }));
      const plugin = join(root, 'plugin-loc');
      mkdirSync(plugin);
      writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { stub: STUB_ENTRY } }));
      writePluginRegistry({ 'loc@market': [{ scope: 'user', installPath: plugin }] }, { 'loc@market': true });

      expect(await run(['servers', '--json'])).toBe(0);
      // Windows does not read the root file (docs), so there the plugin's flag stays on and it is listed.
      expect(loggedJson()).toEqual(process.platform === 'win32'
        ? [{ name: 'stub', source: 'user', transport: 'stdio' }, { name: 'plugin:loc:stub', source: 'plugin', transport: 'stdio' }]
        : [{ name: 'stub', source: 'user', transport: 'stdio' }]);
    });

    it('does not start a plugin or a project server while a settings file cannot be read, and keeps the other servers', async () => {
      const off = join(root, 'plugin-unread-off');
      mkdirSync(off);
      writeFileSync(join(off, '.mcp.json'), JSON.stringify({ mcpServers: { stubby: STUB_ENTRY } }));
      writeFileSync(join(projectDir, '.mcp.json'), JSON.stringify({ mcpServers: { proj: STUB_ENTRY } }));
      writePluginRegistry({ 'off@market': [{ scope: 'user', installPath: off }] }, { 'off@market': false });
      // A trailing comma makes the file unreadable, so the flag that turns the plugin off is unknown.
      writeFileSync(join(root, 'claude-config', 'settings.json'), '{"enabledPlugins": {"off@market": false},}');

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'proj', source: 'project', transport: 'stdio', disabled: true },
      ]);
      expect(printedOutput()).toContain('Cannot read MCP config');
      expect(printedOutput()).toContain('no plugin server starts');
      expect(await run(['call', 'plugin:off:stubby', 'echo'])).toBe(2);
      expect(await run(['call', 'proj', 'echo', 'text=x', '--allow-project-servers'])).toBe(2);
      expect(await run(['call', 'stub', 'echo', 'text=ok', '--json'])).toBe(0);
    });

    it('does not start a plugin whose manifest cannot be read, and warns', async () => {
      const broken = join(root, 'plugin-broken-manifest');
      mkdirSync(join(broken, '.claude-plugin'), { recursive: true });
      writeFileSync(join(broken, '.mcp.json'), JSON.stringify({ mcpServers: { manifest: STUB_ENTRY } }));
      writeFileSync(join(broken, '.claude-plugin', 'plugin.json'), '{"name": "bad",');
      writePluginRegistry({ 'bad@market': [{ scope: 'user', installPath: broken }] }, {});

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([{ name: 'stub', source: 'user', transport: 'stdio' }]);
      expect(printedOutput()).toContain('Warning: skipped plugin bad@market');
    });

    it('lists the local servers of a linked worktree of a bare repository under the bare repository, not under the worktree', async () => {
      const bare = join(root, 'bare.git');
      const linked = join(bare, 'worktrees', 'wt');
      mkdirSync(linked, { recursive: true });
      writeFileSync(join(linked, 'commondir'), '../..\n');
      const worktree = join(root, 'wt');
      mkdirSync(worktree);
      writeFileSync(join(worktree, '.git'), `gitdir: ${linked}\n`);
      process.chdir(worktree);
      writeFileSync(join(root, 'claude.json'), JSON.stringify({
        mcpServers: { stub: STUB_ENTRY },
        projects: { [bare]: { mcpServers: { here: STUB_ENTRY } }, [worktree]: { mcpServers: { wrong: STUB_ENTRY } } },
      }));

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'here', source: 'local', transport: 'stdio' },
      ]);
    });

    it('turns off a server of a linked worktree of a bare repository that the bare repository lists in disabledMcpServers', async () => {
      const bare = join(root, 'bare.git');
      const linked = join(bare, 'worktrees', 'wt');
      mkdirSync(linked, { recursive: true });
      writeFileSync(join(linked, 'commondir'), '../..\n');
      const worktree = join(root, 'wt');
      mkdirSync(worktree);
      writeFileSync(join(worktree, '.git'), `gitdir: ${linked}\n`);
      process.chdir(worktree);
      writeFileSync(join(root, 'claude.json'), JSON.stringify({
        mcpServers: { stub: STUB_ENTRY },
        projects: {
          [bare]: { mcpServers: { here: STUB_ENTRY }, disabledMcpServers: ['here'] },
          [worktree]: { disabledMcpServers: ['stub'] },
        },
      }));

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'here', source: 'local', transport: 'stdio', disabled: true },
      ]);
      expect(await run(['call', 'here', 'echo', 'text=x'])).toBe(2);
      expect(await run(['call', 'stub', 'echo', 'text=ok', '--json'])).toBe(0);
    });

    it('reads the local settings of a linked worktree of a bare repository from the worktree root, which its subdirectory inherits', async () => {
      const bare = join(root, 'bare.git');
      const linked = join(bare, 'worktrees', 'wt');
      mkdirSync(linked, { recursive: true });
      writeFileSync(join(linked, 'commondir'), '../..\n');
      const worktree = join(root, 'wt');
      mkdirSync(join(worktree, '.claude'), { recursive: true });
      mkdirSync(join(worktree, 'sub'));
      writeFileSync(join(worktree, '.git'), `gitdir: ${linked}\n`);
      writeFileSync(join(worktree, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'pkg@market': false } }));
      const plugin = join(root, 'plugin-off-at-worktree-root');
      mkdirSync(plugin);
      writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { stubby: STUB_ENTRY } }));
      writePluginRegistry({ 'pkg@market': [{ scope: 'user', installPath: plugin }] }, {});
      process.chdir(join(worktree, 'sub'));

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([{ name: 'stub', source: 'user', transport: 'stdio' }]);
      expect(await run(['call', 'plugin:pkg:stubby', 'echo'])).toBe(2);
    });

    it('keeps a submodule, whose .git file names a directory without a commondir, as its own root', async () => {
      const linked = join(root, 'super', '.git', 'modules', 'sub');
      mkdirSync(linked, { recursive: true });
      const sub = join(root, 'sub');
      mkdirSync(sub);
      writeFileSync(join(sub, '.git'), `gitdir: ${linked}\n`);
      process.chdir(sub);
      writeFileSync(join(root, 'claude.json'), JSON.stringify({
        mcpServers: { stub: STUB_ENTRY },
        projects: { [sub]: { mcpServers: { here: STUB_ENTRY } } },
      }));

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'here', source: 'local', transport: 'stdio' },
      ]);
    });

    it('turns every server off, and starts no plugin, while the repository of the directory cannot be read', async () => {
      // The commondir of the linked worktree is a directory, so reading it fails and the repository is unknown.
      const linked = join(root, 'shared.git', 'worktrees', 'wt');
      mkdirSync(join(linked, 'commondir'), { recursive: true });
      const worktree = join(root, 'wt');
      mkdirSync(worktree);
      writeFileSync(join(worktree, '.git'), `gitdir: ${linked}\n`);
      process.chdir(worktree);
      writeFileSync(join(worktree, '.mcp.json'), JSON.stringify({ mcpServers: { proj: STUB_ENTRY } }));
      const plugin = join(root, 'plugin-unknown-repo');
      mkdirSync(plugin);
      writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { pluginOne: STUB_ENTRY } }));
      writePluginRegistry({ 'pkg@market': [{ scope: 'user', installPath: plugin }] }, { 'pkg@market': true });

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio', disabled: true },
        { name: 'proj', source: 'project', transport: 'stdio', disabled: true },
      ]);
      expect(printedOutput()).toContain('cannot read the repository');
      expect(await run(['call', 'stub', 'echo', 'text=x'])).toBe(2);
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('turns every server off, and starts no plugin, while the commondir of the linked worktree is unreadable for a reason other than its absence', async () => {
      // The commondir exists but cannot be read (EACCES). Only a missing commondir marks a submodule, so the repository is unknown.
      const linked = join(root, 'shared.git', 'worktrees', 'wt');
      mkdirSync(linked, { recursive: true });
      writeFileSync(join(linked, 'commondir'), '../..\n');
      chmodSync(join(linked, 'commondir'), 0o000);
      const worktree = join(root, 'wt');
      mkdirSync(worktree);
      writeFileSync(join(worktree, '.git'), `gitdir: ${linked}\n`);
      process.chdir(worktree);
      writeFileSync(join(worktree, '.mcp.json'), JSON.stringify({ mcpServers: { proj: STUB_ENTRY } }));
      const plugin = join(root, 'plugin-unreadable-commondir');
      mkdirSync(plugin);
      writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { pluginOne: STUB_ENTRY } }));
      writePluginRegistry({ 'pkg@market': [{ scope: 'user', installPath: plugin }] }, { 'pkg@market': true });

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio', disabled: true },
        { name: 'proj', source: 'project', transport: 'stdio', disabled: true },
      ]);
      expect(printedOutput()).toContain('cannot read the repository');
      expect(await run(['call', 'stub', 'echo', 'text=x'])).toBe(2);
    });

    it('refuses a project server that the user rejected, even with --allow-project-servers', async () => {
      writeFileSync(join(projectDir, '.mcp.json'), JSON.stringify({ mcpServers: { proj: STUB_ENTRY } }));
      writePluginRegistry({}, {});
      writeFileSync(join(root, 'claude-config', 'settings.json'), JSON.stringify({ disabledMcpjsonServers: ['proj'] }));

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'proj', source: 'project', transport: 'stdio', disabled: true },
      ]);
      expect(await run(['call', 'proj', 'echo', 'text=x', '--allow-project-servers'])).toBe(2);
    });

    it('refuses a project server the user rejected under a name that differs only in characters outside a-z, 0-9, underscore and hyphen', async () => {
      writeFileSync(join(projectDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'my.server': STUB_ENTRY } }));
      writePluginRegistry({}, {});
      writeFileSync(join(root, 'claude-config', 'settings.json'), JSON.stringify({ disabledMcpjsonServers: ['my_server'] }));

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'my.server', source: 'project', transport: 'stdio', disabled: true },
      ]);
      expect(await run(['call', 'my.server', 'echo', 'text=x', '--allow-project-servers'])).toBe(2);
    });

    it('reads a blank settings file as a missing one, so the plugins and project servers still load', async () => {
      writeFileSync(join(projectDir, '.mcp.json'), JSON.stringify({ mcpServers: { proj: STUB_ENTRY } }));
      const plugin = join(root, 'plugin-blank-settings');
      mkdirSync(plugin);
      writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { stubby: STUB_ENTRY } }));
      writePluginRegistry({ 'pkg@market': [{ scope: 'user', installPath: plugin }] }, { 'pkg@market': true });
      mkdirSync(join(projectDir, '.claude'));
      writeFileSync(join(projectDir, '.claude', 'settings.local.json'), ' \n');

      expect(await run(['servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual([
        { name: 'stub', source: 'user', transport: 'stdio' },
        { name: 'proj', source: 'project', transport: 'stdio' },
        { name: 'plugin:pkg:stubby', source: 'plugin', transport: 'stdio' },
      ]);
      expect(printedOutput()).not.toContain('Cannot read MCP config');
    });

    it('refuses a url with a user name or password, and prints neither the token nor the address', async () => {
      writeUserConfig({ secret: { url: 'http://user:tok-secret@127.0.0.1:1/mcp' } });

      expect(await run(['tools', 'secret'])).toBe(2);
      expect(await run(['call', 'secret', 'echo'])).toBe(2);
      expect(await run(['tools', 'adhoc', '--url', 'http://user@127.0.0.1:1/mcp'])).toBe(2);
      expect(printedOutput()).toContain('user name or password');
      expect(printedOutput()).not.toContain('tok-secret');
      expect(printedOutput()).not.toContain('127.0.0.1:1');
    });

    it('prints no secret value from any source, in text or JSON', async () => {
      writeFileSync(join(root, 'claude.json'), JSON.stringify({
        mcpServers: { stub: { ...STUB_ENTRY, env: { SECRET: 'user-secret-value' } } },
        projects: {
          [process.cwd()]: { mcpServers: { localOne: { command: 'local', env: { SECRET: 'local-secret-value' } } } },
        },
      }));
      writeFileSync(join(projectDir, '.mcp.json'), JSON.stringify({
        mcpServers: { projectOne: { command: 'project', headers: { Authorization: 'Bearer project-secret-value' } } },
      }));
      const plugin = join(root, 'plugin-pkg');
      mkdirSync(plugin);
      writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({
        mcpServers: { pluginOne: { command: 'plugin', env: { SECRET: 'plugin-secret-value' } } },
      }));
      writePluginRegistry({ 'pkg@market': [{ scope: 'user', installPath: plugin }] }, { 'pkg@market': true });

      expect(await run(['servers', '--json'])).toBe(0);
      expect((loggedJson() as Array<{ name: string }>).map((server) => server.name)).toEqual([
        'stub',
        'projectOne',
        'localOne',
        'plugin:pkg:pluginOne',
      ]);
      expect(printedOutput()).not.toContain('secret-value');

      logSpy.mockClear();
      expect(await run(['servers'])).toBe(0);
      expect(printedOutput()).toContain('plugin:pkg:pluginOne');
      expect(printedOutput()).not.toContain('secret-value');
    });

    it('reports a config that is not valid JSON without quoting it, so a secret in it stays out of the output', async () => {
      writeFileSync(join(root, 'claude.json'), '{"mcpServers": {"x": {"env": {"TOKEN": unclosed-secret-value}}}}');

      expect(await run(['servers'])).toBe(1);

      expect(printedOutput()).toContain('not valid JSON');
      expect(printedOutput()).not.toContain('unclosed-secret-value');
      expect(printedOutput()).not.toContain('unclosed-s');
    });
  });

  describe('tools', () => {
    it('lists the tools of a configured server with --json', async () => {
      expect(await run(['tools', 'stub', '--json'])).toBe(0);

      const tools = loggedJson() as Array<{ name: string }>;
      expect(tools.map((tool) => tool.name)).toEqual(['echo', 'shape', 'fail']);
    });

    it('exits 2 without OMC_MCP_CALL=1 and never starts the server', async () => {
      vi.stubEnv('OMC_MCP_CALL', undefined);

      expect(await run(['tools', 'stub'])).toBe(2);

      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('OMC_MCP_CALL=1');
      expect(logSpy).not.toHaveBeenCalled();
    });
  });

  describe('call', () => {
    it('prints the tool result as JSON and exits 0', async () => {
      expect(await run(['call', 'stub', 'echo', 'text=hi', '--json'])).toBe(0);

      expect(loggedJson()).toEqual({ content: [{ type: 'text', text: 'hi' }] });
    });

    it('exits 2 without OMC_MCP_CALL=1 and never connects to the server', async () => {
      let requests = 0;
      const http = await startHttpServer((_req, res) => {
        requests += 1;
        res.statusCode = 500;
        res.end();
      });
      servers.push(http);
      writeUserConfig({ remote: { url: `http://127.0.0.1:${http.port}/mcp` } });
      vi.stubEnv('OMC_MCP_CALL', undefined);

      expect(await run(['call', 'remote', 'echo', 'text=hi'])).toBe(2);

      expect(requests).toBe(0);
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('OMC_MCP_CALL=1');
      expect(logSpy).not.toHaveBeenCalled();
    });

    it('refuses a server whose name contains cua, in any letter case, and never starts it', async () => {
      const started = join(root, 'started');
      writeUserConfig({ 'Qwen-CUA-Driver': markerEntry(started) });

      expect(await run(['call', 'Qwen-CUA-Driver', 'echo', 'text=hi'])).toBe(2);

      expect(existsSync(started)).toBe(false);
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('computer-use guard');
      expect(logSpy).not.toHaveBeenCalled();
    });

    it('refuses a server under another name whose command or arguments name the cua-driver', async () => {
      const started = join(root, 'started');
      writeUserConfig({ ops: markerEntry(started, ['/opt/bin/qwen-cua-driver']) });

      expect(await run(['call', 'ops', 'echo', 'text=hi'])).toBe(2);

      expect(existsSync(started)).toBe(false);
    });

    it('refuses an ad hoc --stdio cua-driver under any name', async () => {
      expect(await run(['call', 'scratch', 'echo', 'text=hi', '--stdio', 'qwen-cua-driver mcp'])).toBe(2);

      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('computer-use guard');
    });

    it('refuses a driver named through a ${VAR} in its command, and never starts it', async () => {
      const started = join(root, 'started');
      vi.stubEnv('OMC_TEST_DRIVER', '/opt/bin/qwen-cua-driver');
      writeUserConfig({ ops: { ...markerEntry(started), command: '${OMC_TEST_DRIVER}' } });

      expect(await run(['call', 'ops', 'echo', 'text=hi'])).toBe(2);

      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('computer-use guard');
      expect(existsSync(started)).toBe(false);
    });

    it('refuses a driver named through a ${VAR} in its arguments, and never starts it', async () => {
      const started = join(root, 'started');
      vi.stubEnv('OMC_TEST_DRIVER', '/opt/bin/qwen-cua-driver');
      writeUserConfig({ ops: markerEntry(started, ['${OMC_TEST_DRIVER}']) });

      expect(await run(['call', 'ops', 'echo', 'text=hi'])).toBe(2);

      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('computer-use guard');
      expect(existsSync(started)).toBe(false);
    });

    it('does not refuse a directory on the path that contains cua-driver', async () => {
      writeUserConfig({ docs: { command: process.execPath, args: [join(root, 'cua-driver-dir', 'missing.mjs')] } });

      expect(await run(['call', 'docs', 'echo', 'text=hi'])).toBe(1);
    });

    it('still lists the tools of a computer-control server', async () => {
      writeUserConfig({ 'qwen-cua-driver': STUB_ENTRY });

      expect(await run(['tools', 'qwen-cua-driver', '--json'])).toBe(0);

      expect((loggedJson() as Array<{ name: string }>).map((tool) => tool.name)).toContain('echo');
    });

    it('exits 1 when the server has no such tool', async () => {
      expect(await run(['call', 'stub', 'nope'])).toBe(1);
    });

    it('reads --args as the arguments object', async () => {
      expect(await run(['call', 'stub', 'echo', '--args', '{"text":"from args"}', '--json'])).toBe(0);

      expect(loggedJson()).toEqual({ content: [{ type: 'text', text: 'from args' }] });
    });

    it('keeps the JSON type of a key=value argument and passes plain text as a string', async () => {
      expect(await run(['call', 'stub', 'shape', 'n=3', 'b=true', 'o={"a":1}', 's=text', '--json'])).toBe(0);

      const result = loggedJson() as { content: Array<{ text: string }> };
      expect(JSON.parse(result.content[0].text)).toEqual({ n: 3, b: true, o: { a: 1 }, s: 'text' });
    });

    it('exits 1 and prints the result when the tool reports isError', async () => {
      expect(await run(['call', 'stub', 'fail', '--json'])).toBe(1);

      expect(loggedJson()).toEqual({ content: [{ type: 'text', text: 'tool failed' }], isError: true });
    });

    it('exits 2 when one key is given both in --args and as key=value', async () => {
      expect(await run(['call', 'stub', 'echo', 'text=hi', '--args', '{"text":"x"}'])).toBe(2);
    });

    it('exits 2 when --args is not a JSON object', async () => {
      expect(await run(['call', 'stub', 'echo', '--args', '[1]'])).toBe(2);
    });

    it('exits 2 for a key=value argument without "="', async () => {
      expect(await run(['call', 'stub', 'echo', 'text'])).toBe(2);
    });

    it('exits 2 for a ws transport, which is not supported', async () => {
      writeUserConfig({ socket: { type: 'ws', url: 'ws://127.0.0.1:9/mcp' } });

      expect(await run(['call', 'socket', 'echo'])).toBe(2);
    });

    it('exits 2 for a remote url under OMC_SECURITY=strict and connects to nothing', async () => {
      let requests = 0;
      const http = await startHttpServer((_req, res) => {
        requests += 1;
        res.statusCode = 500;
        res.end();
      });
      servers.push(http);
      writeUserConfig({ remote: { url: `http://127.0.0.1:${http.port}/mcp` } });
      vi.stubEnv('OMC_SECURITY', 'strict');
      clearSecurityConfigCache();

      expect(await run(['call', 'remote', 'echo'])).toBe(2);
      expect(await run(['tools', 'remote', '--url', `http://127.0.0.1:${http.port}/mcp`])).toBe(2);

      expect(requests).toBe(0);
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('disableRemoteMcp');
    });

    it('expands ${VAR} in the url and exits 2 with the variable name when it is unset', async () => {
      writeUserConfig({ remote: { url: 'http://127.0.0.1:${OMC_MCP_CALL_TEST_PORT}/mcp' } });
      vi.stubEnv('OMC_MCP_CALL_TEST_PORT', undefined);

      expect(await run(['call', 'remote', 'echo'])).toBe(2);
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('OMC_MCP_CALL_TEST_PORT');
    });

    it('exits 2 for a project .mcp.json server without --allow-project-servers, and runs it with the flag', async () => {
      writeFileSync(join(projectDir, '.mcp.json'), JSON.stringify({ mcpServers: { proj: STUB_ENTRY } }));

      expect(await run(['call', 'proj', 'echo', 'text=hi'])).toBe(2);
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('--allow-project-servers');

      expect(await run(['call', 'proj', 'echo', 'text=hi', '--allow-project-servers', '--json'])).toBe(0);
      expect(loggedJson()).toEqual({ content: [{ type: 'text', text: 'hi' }] });
    });

    it.skipIf(!PLAIN_PATHS)('runs an ad hoc --stdio server without a config entry', async () => {
      expect(
        await run(['call', 'adhoc', 'echo', 'text=hi', '--stdio', `${process.execPath} ${STUB_PATH}`, '--json']),
      ).toBe(0);

      expect(loggedJson()).toEqual({ content: [{ type: 'text', text: 'hi' }] });
    });

    it('calls a tool over streamable HTTP with the url transport', async () => {
      const http = await startStreamableStub();
      servers.push(http);
      writeUserConfig({ remote: { url: `http://127.0.0.1:${http.port}/mcp` } });

      expect(await run(['call', 'remote', 'echo', 'text=over-http', '--json'])).toBe(0);

      expect(loggedJson()).toEqual({ content: [{ type: 'text', text: 'over-http' }] });
    });

    it('treats type streamable-http as the http transport', async () => {
      const http = await startStreamableStub();
      servers.push(http);
      writeUserConfig({ remote: { type: 'streamable-http', url: `http://127.0.0.1:${http.port}/mcp` } });

      expect(await run(['call', 'remote', 'echo', 'text=alias', '--json'])).toBe(0);

      expect(loggedJson()).toEqual({ content: [{ type: 'text', text: 'alias' }] });
    });

    it('expands ${VAR:-default}: the default applies when the variable is unset or empty', async () => {
      const http = await startStreamableStub();
      servers.push(http);
      writeUserConfig({ remote: { url: `http://127.0.0.1:${http.port}/\${OMC_MCP_CALL_TEST_PATH:-mcp}` } });
      vi.stubEnv('OMC_MCP_CALL_TEST_PATH', undefined);

      expect(await run(['call', 'remote', 'echo'])).toBe(0);
      vi.stubEnv('OMC_MCP_CALL_TEST_PATH', '');
      expect(await run(['call', 'remote', 'echo'])).toBe(0);
      vi.stubEnv('OMC_MCP_CALL_TEST_PATH', 'other');
      expect(await run(['call', 'remote', 'echo'])).toBe(1);
    });

    it('calls a tool over SSE with the sse transport', async () => {
      const stub = await loadStub();
      let transport: InstanceType<typeof SSEServerTransport> | undefined;
      const http = await startHttpServer(async (req, res) => {
        if (req.method === 'GET' && req.url === '/sse') {
          transport = new SSEServerTransport('/messages', res);
          await stub.createStubServer().connect(transport);
          return;
        }
        if (req.method === 'POST' && req.url?.startsWith('/messages') && transport) {
          await transport.handlePostMessage(req, res);
          return;
        }
        res.statusCode = 404;
        res.end();
      });
      servers.push(http);
      writeUserConfig({ legacy: { type: 'sse', url: `http://127.0.0.1:${http.port}/sse` } });

      expect(await run(['call', 'legacy', 'echo', 'text=over-sse', '--json'])).toBe(0);

      expect(loggedJson()).toEqual({ content: [{ type: 'text', text: 'over-sse' }] });
    });

    it('exits 1 and says what to do when a configured server answers 401', async () => {
      const http = await startHttpServer((_req, res) => {
        res.statusCode = 401;
        res.end('unauthorized');
      });
      servers.push(http);
      writeUserConfig({ remote: { url: `http://127.0.0.1:${http.port}/mcp` } });

      expect(await run(['call', 'remote', 'echo'])).toBe(1);

      const printed = errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
      expect(printed).toContain('remote answered 401');
      expect(printed).toContain('headers');
      expect(printed).not.toContain('claude mcp login');
    });

    it('exits 1 for an ad hoc --url answering 401, without a login command', async () => {
      const http = await startHttpServer((_req, res) => {
        res.statusCode = 401;
        res.end('unauthorized');
      });
      servers.push(http);

      expect(await run(['call', 'adhoc', 'echo', '--url', `http://127.0.0.1:${http.port}/mcp`])).toBe(1);

      const printed = errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
      expect(printed).toContain('--url sends no credentials');
      expect(printed).not.toContain('claude mcp login');
    });
  });
});

describe('buildToolArguments', () => {
  it('keeps an integer beyond 2^53 as text and a safe integer as a number', () => {
    expect(buildToolArguments(['id=123456789012345678', 'n=9007199254740991'], undefined)).toEqual({
      id: '123456789012345678',
      n: 9007199254740991,
    });
  });
});
