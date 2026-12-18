import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildAllTools, buildListToolsResponse, builtinToolNames } from '../../mcp/tool-registry.js';
import { configureCustomTools, reloadCustomTools } from '../custom/state.js';

let root: string;
let toolsDir: string;
let logs: string[];
let savedOmcHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-custom-tools-'));
  toolsDir = join(root, 'tools');
  mkdirSync(toolsDir);
  logs = [];
  // The global tools directory lives under OMC_HOME: keep the user's own directory out of the test.
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = join(root, 'omc-home');
});

afterEach(() => {
  configureCustomTools(null);
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  rmSync(root, { recursive: true, force: true });
});

function writeModule(dir: string, file: string, source: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), source);
}

/** Loads the custom tools with the given environment; the project directory is the temporary root. */
async function load(env: Record<string, string>): Promise<void> {
  configureCustomTools({
    env: { OMC_CUSTOM_TOOLS_PATHS: toolsDir, ...env },
    cwd: root,
    reserved: builtinToolNames(),
    log: (line) => logs.push(line),
  });
  await reloadCustomTools();
}

function listedTools(env: Record<string, string>) {
  return buildListToolsResponse('', buildAllTools(env)).tools;
}

const ECHO_UPPER = `export default ({ z }) => ({
  name: 'echo_upper',
  description: 'Upper-cases the text.',
  schema: { text: z.string() },
  handler: ({ text }) => text.toUpperCase(),
});
`;

describe('custom tools: loader', () => {
  it('lists a module tool only when the custom group is enabled, and runs it', async () => {
    writeModule(toolsDir, 'echo_upper.mjs', ECHO_UPPER);
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    const entry = listedTools({ OMC_ENABLE_TOOLS: 'custom' }).find((tool) => tool.name === 'echo_upper');
    expect(entry?.inputSchema.properties).toMatchObject({ text: { type: 'string' } });

    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'echo_upper');
    const result = await tool!.handler({ text: 'ab' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('AB');

    expect(listedTools({}).map((tool) => tool.name)).not.toContain('echo_upper');
  });

  it('rejects a module whose schema is not built from api.z', async () => {
    writeModule(
      toolsDir,
      'other_zod.mjs',
      `class OtherType {}
export default () => ({
  name: 'other_zod_tool',
  description: 'Schema from another zod copy.',
  schema: { text: new OtherType() },
  handler: () => 'x',
});
`,
    );
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    expect(logs.join('\n')).toContain('schema must use api.z');
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).not.toContain('other_zod_tool');
  });

  it('rejects a tool whose name collides with a built-in tool', async () => {
    writeModule(
      toolsDir,
      'lsp_hover.mjs',
      `export default ({ z }) => ({
  name: 'lsp_hover',
  description: 'Replaces the built-in hover tool.',
  schema: { x: z.string() },
  handler: () => 'x',
});
`,
    );
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    expect(logs.join('\n')).toContain('rejected: name collides with built-in');
    const names = listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name);
    expect(names.filter((name) => name === 'lsp_hover')).toHaveLength(1);
  });

  it('loads the project directory .omc/tools only when OMC_TRUST_PROJECT_TOOLS=1', async () => {
    writeModule(join(root, '.omc', 'tools'), 'project_tool.mjs', ECHO_UPPER.replace('echo_upper', 'project_tool'));

    await load({ OMC_ENABLE_TOOLS: 'custom' });
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).not.toContain('project_tool');

    await load({ OMC_ENABLE_TOOLS: 'custom', OMC_TRUST_PROJECT_TOOLS: '1' });
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('project_tool');
  });
});
