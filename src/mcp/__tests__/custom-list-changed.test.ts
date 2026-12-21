/**
 * The standalone server with the custom group: it declares listChanged, loads the custom tools once the host has initialized
 * the session and announces them with tools/list_changed, and a custom_tools_reload announces the edited module. A custom
 * directory that is a file does not stop the server or the built-in tools.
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
});
