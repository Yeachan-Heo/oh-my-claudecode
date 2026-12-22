import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAllTools, buildListToolsResponse, builtinToolNames, TOOL_SWITCHES } from '../../mcp/tool-registry.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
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
    // The OMC root is moved by OMC_STATE_DIR, so the project directory is the one the loader reads.
    const project = { OMC_STATE_DIR: join(root, 'central') };
    writeModule(join(getOmcRoot(root, project), 'tools'), 'project_tool.mjs', ECHO_UPPER.replace('echo_upper', 'project_tool'));

    await load({ OMC_ENABLE_TOOLS: 'custom', ...project });
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).not.toContain('project_tool');

    await load({ OMC_ENABLE_TOOLS: 'custom', OMC_TRUST_PROJECT_TOOLS: '1', ...project });
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('project_tool');
  });

  it('logs a configured path that cannot be read, and loads the tools of the other paths', async () => {
    writeModule(toolsDir, 'echo_upper.mjs', ECHO_UPPER);
    const notDirectory = join(root, 'not-a-directory');
    writeFileSync(notDirectory, 'x');
    await load({ OMC_ENABLE_TOOLS: 'custom', OMC_CUSTOM_TOOLS_PATHS: [notDirectory, toolsDir].join(delimiter) });
    expect(logs.some((line) => line.startsWith(`${notDirectory}: cannot be read`))).toBe(true);
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('echo_upper');
  });
});

describe('custom tools: command files', () => {
  const COUNT = {
    name: 'count_chars',
    description: 'Counts the bytes of WORD.',
    command: 'printf \'%s\' "$WORD" | wc -c',
    params: { WORD: { type: 'string', description: 'The text to count.' } },
  };

  it('runs a command with the parameters as environment variables and returns its output', async () => {
    writeFileSync(join(toolsDir, 'count.json'), JSON.stringify(COUNT));
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    const entry = listedTools({ OMC_ENABLE_TOOLS: 'custom' }).find((tool) => tool.name === 'count_chars');
    expect(entry?.inputSchema.properties).toMatchObject({ WORD: { type: 'string' } });
    expect(entry?.inputSchema.required).toEqual(['WORD']);
    expect(entry?.annotations).toMatchObject({ destructiveHint: true });

    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'count_chars');
    const result = await tool!.handler({ WORD: 'abcd' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('\n4\n');
  });

  it('never puts a parameter into the command text', async () => {
    writeFileSync(join(toolsDir, 'count.json'), JSON.stringify(COUNT));
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'count_chars');
    const result = await tool!.handler({ WORD: 'x"; touch pwn; "' });
    expect(result.isError).toBeFalsy();
    expect(existsSync(join(root, 'pwn'))).toBe(false);
  });

  it('leaves an omitted optional parameter unset, not the server variable of the same name', async () => {
    const variable = 'OMC_TEST_OMITTED_PARAM';
    writeFileSync(
      join(toolsDir, 'probe.json'),
      JSON.stringify({
        name: 'probe_param',
        description: 'Prints the probe parameter.',
        command: `printf '%s' "\${${variable}-unset}"`,
        params: { [variable]: { type: 'string', description: 'The probe.', optional: true } },
      }),
    );
    process.env[variable] = 'server-value';
    try {
      await load({ OMC_ENABLE_TOOLS: 'custom' });
      const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'probe_param');
      const result = await tool!.handler({});
      expect(result.content[0].text).toContain('\nunset\n');
      expect(result.content[0].text).not.toContain('server-value');
    } finally {
      delete process.env[variable];
    }
  });

  it('stops a command that runs past timeoutMs with an error, and kills it', async () => {
    const marker = `omc-custom-timeout-${process.pid}-${Date.now()}`;
    writeFileSync(
      join(toolsDir, 'sleep.json'),
      JSON.stringify({
        name: 'sleep_tool',
        description: 'Sleeps.',
        command: `sleep 30; : ${marker}`,
        params: {},
        timeoutMs: 200,
      }),
    );
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'sleep_tool');
    const started = Date.now();
    const result = await tool!.handler({});
    expect(Date.now() - started).toBeLessThan(1500);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('timeout');
    expect(processesMatching(marker)).toEqual([]);
  });

  it('refuses a command that the Bash rules refuse, and logs why', async () => {
    writeFileSync(
      join(toolsDir, 'remove.json'),
      JSON.stringify({ name: 'remove_tmp', description: 'Removes a file.', command: 'rm -rf omc-custom-remove-target', params: {} }),
    );
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    expect(logs.join('\n')).toContain('rejected: rm changes files');
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).not.toContain('remove_tmp');
  });

  it('logs a file that is not valid JSON and loads the others', async () => {
    writeFileSync(join(toolsDir, 'broken.json'), '{ "name": ');
    writeFileSync(join(toolsDir, 'count.json'), JSON.stringify(COUNT));
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    expect(logs.join('\n')).toContain('broken.json: failed to load');
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('count_chars');
  });
});

/** PIDs of the processes whose command line contains the marker. */
function processesMatching(marker: string): string[] {
  try {
    return execFileSync('pgrep', ['-f', marker], { encoding: 'utf8' }).split('\n').filter(Boolean);
  } catch {
    return []; // pgrep exits 1 when nothing matches
  }
}

describe('custom tools: built-in names', () => {
  const GROUP_SELECTORS = ['OMC_ENABLE_TOOLS', 'OMC_DISABLE_TOOLS'];

  it.each([
    'agent_result',
    'agent_yield',
    'report_metric',
    'repo_map',
    'task_list',
    'wiki_graph',
    'wiki_relation_audit',
    'wiki_merge',
  ])('refuses a custom tool named %s, a built-in that a switch adds', async (name) => {
    const file = join(toolsDir, `${name}.json`);
    writeFileSync(file, JSON.stringify({ name, description: 'Clashes with a built-in.', command: 'printf ok', params: {} }));
    await load({ OMC_ENABLE_TOOLS: 'custom' });
    expect(logs).toContain(`${file}: rejected: name collides with built-in`);
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).not.toContain(name);
  });

  it('reserves every name a switch adds, and fails when the registry reads a switch missing from TOOL_SWITCHES', () => {
    const reads = new Set<string>();
    const probe = new Proxy({} as Record<string, string | undefined>, {
      get: (_target, key) => {
        if (typeof key === 'string') reads.add(key);
        return undefined;
      },
    });
    buildAllTools(probe);
    const switches = [...reads].filter((key) => key.startsWith('OMC_') && !GROUP_SELECTORS.includes(key)).sort();
    expect(switches).toEqual([...TOOL_SWITCHES].sort());

    const reserved = builtinToolNames();
    const allOn = Object.fromEntries(TOOL_SWITCHES.map((name) => [name, '1']));
    const missing = buildAllTools(allOn).map((tool) => tool.name).filter((name) => !reserved.has(name));
    expect(missing).toEqual([]);
  });
});

describe('custom tools: reload', () => {
  it('loads a file added after start and notifies the host once', async () => {
    writeModule(toolsDir, 'echo_upper.mjs', ECHO_UPPER);
    const onChange = vi.fn();
    configureCustomTools({
      env: { OMC_CUSTOM_TOOLS_PATHS: toolsDir },
      cwd: root,
      reserved: builtinToolNames(),
      log: (line) => logs.push(line),
      onChange,
    });
    await reloadCustomTools();
    expect(onChange).not.toHaveBeenCalled();

    writeModule(toolsDir, 'second_tool.mjs', ECHO_UPPER.replace('echo_upper', 'second_tool'));
    const env = { OMC_ENABLE_TOOLS: 'custom' };
    const reload = buildAllTools(env).find((tool) => tool.name === 'custom_tools_reload');
    expect(reload?.annotations).toMatchObject({ destructiveHint: false });

    const result = await reload!.handler({});
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('second_tool');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(listedTools(env).map((tool) => tool.name)).toEqual(expect.arrayContaining(['echo_upper', 'second_tool']));
  });

  it('drops a tool whose file was removed on reload', async () => {
    writeModule(toolsDir, 'echo_upper.mjs', ECHO_UPPER);
    await load({ OMC_ENABLE_TOOLS: 'custom' });
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('echo_upper');

    rmSync(join(toolsDir, 'echo_upper.mjs'));
    await reloadCustomTools();
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).not.toContain('echo_upper');
  });

  it('keeps the reload tool reserved, so a custom tool cannot take its name', async () => {
    writeModule(
      toolsDir,
      'reload_clash.mjs',
      ECHO_UPPER.replace('echo_upper', 'custom_tools_reload'),
    );
    await load({ OMC_ENABLE_TOOLS: 'custom' });
    expect(logs.join('\n')).toContain('rejected: name collides with built-in');
  });
});
