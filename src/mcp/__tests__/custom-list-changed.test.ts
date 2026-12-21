/**
 * The standalone server with the custom group: it declares listChanged, loads the custom tools after the handshake (SDK 1.x)
 * or at start (SDK 2.x) and announces them with tools/list_changed, and a custom_tools_reload announces the edited module
 * on both paths. A custom directory that is a file does not stop the server or the built-in tools.
 */
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ServerClient } from '../../__tests__/helpers/standalone-client.js';

const echoModule = (description: string): string => `export default ({ z }) => ({
  name: 'echo_upper',
  description: '${description}',
  schema: { text: z.string() },
  handler: ({ text }) => text.toUpperCase(),
});
`;

describe('standalone server with the custom group', () => {
  let root: string;
  let toolsDir: string;
  let client: ServerClient | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-custom-list-changed-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    toolsDir = join(root, 'tools');
    mkdirSync(toolsDir);
    writeFileSync(join(toolsDir, 'echo_upper.mjs'), echoModule('Upper-cases the text.'));
  });

  afterEach(() => {
    client?.close();
    client = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it('announces the loaded tools, and announces a reload that reads an edited module', async () => {
    const server = new ServerClient({ OMC_ENABLE_TOOLS: 'custom', OMC_CUSTOM_TOOLS_PATHS: toolsDir, OMC_HOME: join(root, 'omc-home'), HOME: root }, root);
    client = server;
    const initialized = await server.initialize();
    expect(initialized.result?.capabilities?.tools).toEqual({ listChanged: true });

    // The start-up load runs after the handshake and ends with the notification.
    await server.waitFor((message) => message.method === 'notifications/tools/list_changed');
    const listed = await server.listTools(2);
    expect(listed.map((tool) => tool.name)).toEqual(expect.arrayContaining(['custom_tools_reload', 'echo_upper']));

    writeFileSync(join(toolsDir, 'echo_upper.mjs'), echoModule('Edited description.'));
    const notificationsBefore = server.count('notifications/tools/list_changed');
    server.send({ id: 3, method: 'tools/call', params: { name: 'custom_tools_reload', arguments: {} } });
    const reply = await server.waitFor((message) => message.id === 3);
    expect(JSON.stringify(reply)).toContain('echo_upper');
    await server.waitFor(() => server.count('notifications/tools/list_changed') > notificationsBefore);

    const after = await server.listTools(4);
    expect(after.find((tool) => tool.name === 'echo_upper')?.description).toBe('Edited description.');
  }, 150_000);

  it('answers the handshake and lists the built-in tools while a custom module never settles', async () => {
    writeFileSync(join(toolsDir, 'hang.mjs'), 'await new Promise(() => {});\nexport default () => ({ name: "hang_tool", description: "Never loads.", schema: {}, handler: () => "x" });\n');
    const server = new ServerClient({ OMC_ENABLE_TOOLS: 'custom', OMC_CUSTOM_TOOLS_PATHS: toolsDir, OMC_HOME: join(root, 'omc-home'), HOME: root }, root);
    client = server;
    const initialized = await server.initialize();
    expect(initialized.result?.capabilities?.tools).toEqual({ listChanged: true });
    // The load waits on the module's top-level await; the handshake and the listing must not wait for it.
    const listed = await server.listTools(2);
    expect(listed.map((tool) => tool.name)).toContain('custom_tools_reload');
  }, 150_000);

  it('starts and lists the built-in tools when a custom directory is a file', async () => {
    const notADirectory = join(root, 'not-a-directory');
    writeFileSync(notADirectory, 'not a directory');
    const server = new ServerClient({ OMC_ENABLE_TOOLS: 'custom', OMC_CUSTOM_TOOLS_PATHS: notADirectory, OMC_HOME: join(root, 'omc-home'), HOME: root }, root);
    client = server;
    const initialized = await server.initialize();
    expect(initialized.result?.capabilities?.tools).toEqual({ listChanged: true });
    const listed = await server.listTools(2);
    expect(listed.map((tool) => tool.name)).toContain('custom_tools_reload');
  }, 150_000);

  it('loads the custom tools on the SDK 2.x path (OMC_MCP_SDK=2) without the SDK 1.x initialized hook', async () => {
    const server = new ServerClient({ OMC_MCP_SDK: '2', OMC_ENABLE_TOOLS: 'custom', OMC_CUSTOM_TOOLS_PATHS: toolsDir, OMC_HOME: join(root, 'omc-home'), HOME: root }, root);
    client = server;
    const initialized = await server.initialize('2025-11-25');
    expect(initialized.result?.capabilities?.tools).toEqual({ listChanged: true });

    // The start-up load does not wait for the host, so the list is asked for until the custom tool shows up.
    let names: string[] = [];
    for (let id = 2; id < 200 && !names.includes('echo_upper'); id++) {
      names = (await server.listTools(id)).map((tool) => tool.name);
      if (!names.includes('echo_upper')) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(names).toEqual(expect.arrayContaining(['custom_tools_reload', 'echo_upper']));

    // A reload announces the edited module on this path too. The count is taken once the tool is listed, so the
    // start-up notification (which may come before the host is ready) is not what this step waits for.
    writeFileSync(join(toolsDir, 'echo_upper.mjs'), echoModule('Edited description.'));
    const notificationsBefore = server.count('notifications/tools/list_changed');
    server.send({ id: 1000, method: 'tools/call', params: { name: 'custom_tools_reload', arguments: {} } });
    await server.waitFor((message) => message.id === 1000);
    await server.waitFor(() => server.count('notifications/tools/list_changed') > notificationsBefore);
    const after = await server.listTools(1001);
    expect(after.find((tool) => tool.name === 'echo_upper')?.description).toBe('Edited description.');
  }, 150_000);
});
