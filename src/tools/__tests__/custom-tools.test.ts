import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAllTools, buildListToolsResponse, builtinToolNames } from '../../mcp/tool-registry.js';
import { configureCustomTools, getCustomTools, reloadCustomTools } from '../custom/state.js';

let root: string;
let toolsDir: string;
let logs: string[];
let savedOmcHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-custom-tools-'));
  // The project's tools directory is the OMC state directory of the git worktree that holds the working directory.
  execFileSync('git', ['init', '-q'], { cwd: root });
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

/** Files that order two loads: the test creates `hold` before the first load, and the factory writes `started` and waits for `release`. */
function holdMarkers(): { hold: string; started: string; release: string } {
  return { hold: join(root, 'hold'), started: join(root, 'started'), release: join(root, 'release') };
}

/** A module whose factory, when `markers.hold` exists as the factory starts, writes `markers.started` and waits for `markers.release`. */
function holdingModule(markers: { hold: string; started: string; release: string }, name: string, description: string): string {
  return `import { existsSync, writeFileSync } from 'node:fs';
export default async ({ z }) => {
  if (existsSync(${JSON.stringify(markers.hold)})) {
    writeFileSync(${JSON.stringify(markers.started)}, '');
    while (!existsSync(${JSON.stringify(markers.release)})) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { name: ${JSON.stringify(name)}, description: ${JSON.stringify(description)}, schema: { text: z.string() }, handler: ({ text }) => text };
};
`;
}

/** Waits until the file exists. The wait follows the file system, not the clock. */
async function waitForFile(path: string): Promise<void> {
  while (!existsSync(path)) await new Promise((resolve) => setTimeout(resolve, 10));
}

/** Loads the custom tools with the given environment; the project directory is the temporary root. */
async function load(env: Record<string, string>, cwd = root): Promise<void> {
  configureCustomTools({
    env: { OMC_CUSTOM_TOOLS_PATHS: toolsDir, ...env },
    cwd,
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

  it('loads the worktree .omc/tools when the working directory is a subdirectory of the worktree', async () => {
    writeModule(join(root, '.omc', 'tools'), 'project_tool.mjs', ECHO_UPPER.replace('echo_upper', 'project_tool'));
    const subdirectory = join(root, 'packages', 'app');
    mkdirSync(subdirectory, { recursive: true });

    await load({ OMC_ENABLE_TOOLS: 'custom', OMC_TRUST_PROJECT_TOOLS: '1' }, subdirectory);
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('project_tool');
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

    // Nine bytes. Pasted into the command text, the substitution would run and the count would be 1.
    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'count_chars');
    const result = await tool!.handler({ WORD: '$(echo X)' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('\n9\n');
    expect(result.content[0].text).not.toContain('\n1\n');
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
    expect(reload?.annotations).toMatchObject({ destructiveHint: true });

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

  it('reserves the agent-result and shared-memory tools whatever their switches say', async () => {
    writeModule(toolsDir, 'agent_clash.mjs', ECHO_UPPER.replace('echo_upper', 'agent_result'));
    writeModule(toolsDir, 'memory_clash.mjs', ECHO_UPPER.replace('echo_upper', 'shared_memory_read'));
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    const rejected = logs.filter((line) => line.includes('rejected: name collides with built-in'));
    expect(rejected).toHaveLength(2);
    const names = listedTools({ OMC_ENABLE_TOOLS: 'custom', OMC_AGENT_RESULT: '1' }).map((tool) => tool.name);
    expect(names.filter((name) => name === 'agent_result')).toHaveLength(1);
  });

  it('loads the other directories when one of them is a file', async () => {
    const notADirectory = join(root, 'not-a-directory.mjs');
    writeFileSync(notADirectory, ECHO_UPPER);
    writeModule(toolsDir, 'echo_upper.mjs', ECHO_UPPER);
    configureCustomTools({
      env: { OMC_CUSTOM_TOOLS_PATHS: `${notADirectory}${delimiter}${toolsDir}` },
      cwd: root,
      reserved: builtinToolNames(),
      log: (line) => logs.push(line),
    });
    await reloadCustomTools();

    expect(logs.join('\n')).toContain('cannot be read');
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('echo_upper');
  });

  it('runs a reload that reads an edited module again', async () => {
    writeModule(toolsDir, 'echo_upper.mjs', ECHO_UPPER);
    await load({ OMC_ENABLE_TOOLS: 'custom' });
    writeModule(toolsDir, 'echo_upper.mjs', ECHO_UPPER.replace('Upper-cases the text.', 'Edited description.'));
    await reloadCustomTools();

    const entry = listedTools({ OMC_ENABLE_TOOLS: 'custom' }).find((tool) => tool.name === 'echo_upper');
    expect(entry?.description).toBe('Edited description.');
  });

  it('keeps the tools of the newer reload when an older, slower load finishes last', async () => {
    const markers = holdMarkers();
    writeFileSync(markers.hold, '');
    writeModule(toolsDir, 'slow.mjs', holdingModule(markers, 'slow_tool', 'Slow factory.'));
    configureCustomTools({
      env: { OMC_CUSTOM_TOOLS_PATHS: toolsDir },
      cwd: root,
      reserved: builtinToolNames(),
      log: (line) => logs.push(line),
    });
    const older = reloadCustomTools();
    await waitForFile(markers.started);
    rmSync(markers.hold);
    writeModule(
      toolsDir,
      'slow.mjs',
      `export default ({ z }) => ({ name: 'fast_tool', description: 'Replacement.', schema: { text: z.string() }, handler: ({ text }) => text });
`,
    );
    expect(await reloadCustomTools()).toEqual(['fast_tool']);
    writeFileSync(markers.release, '');
    await older;
    expect(getCustomTools().map((tool) => tool.name)).toEqual(['fast_tool']);
  }, 20_000);

  it('loads an edited module after a reconfigure, and a load from before it does not replace the newer tools', async () => {
    const markers = holdMarkers();
    writeFileSync(markers.hold, '');
    writeModule(toolsDir, 'slow.mjs', holdingModule(markers, 'slow_tool', 'Old factory.'));
    const config = {
      env: { OMC_CUSTOM_TOOLS_PATHS: toolsDir },
      cwd: root,
      reserved: builtinToolNames(),
      log: (line: string) => logs.push(line),
    };
    configureCustomTools(config);
    const older = reloadCustomTools();
    await waitForFile(markers.started);
    configureCustomTools(config);
    rmSync(markers.hold);
    writeModule(toolsDir, 'slow.mjs', holdingModule(markers, 'slow_tool', 'New factory.'));
    expect(await reloadCustomTools()).toEqual(['slow_tool']);
    expect(getCustomTools().map((tool) => tool.description)).toEqual(['New factory.']);
    writeFileSync(markers.release, '');
    await older;
    expect(getCustomTools().map((tool) => tool.description)).toEqual(['New factory.']);
  }, 20_000);
});

describe('custom tools: error results', () => {
  const MODE_TOOL = `export default ({ z }) => ({
  name: 'mode_tool',
  description: 'Picks a mode.',
  schema: { mode: z.enum(['fast', 'slow', 'wide']) },
  handler: ({ mode }) => { if (mode === 'fast') throw new Error('C'.repeat(200000)); if (mode === 'wide') throw new Error('\u3042'.repeat(70000)); return mode; },
});
`;

  async function callModeTool(mode: string) {
    writeModule(toolsDir, 'mode_tool.mjs', MODE_TOOL);
    await load({ OMC_ENABLE_TOOLS: 'custom' });
    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'mode_tool');
    return tool!.handler({ mode });
  }

  it('caps and frames a validation message that embeds a long argument', async () => {
    const result = await callModeTool('A'.repeat(80000));
    expect(result.isError).toBe(true);
    expect(Buffer.byteLength(result.content[0].text)).toBeLessThanOrEqual(64 * 1024);
    expect(result.content[0].text).toContain('UNTRUSTED CLI RESPONSE (mode_tool:custom)');
  });

  it('caps and frames the message of an error that a handler throws', async () => {
    const result = await callModeTool('fast');
    expect(result.isError).toBe(true);
    expect(Buffer.byteLength(result.content[0].text)).toBeLessThanOrEqual(64 * 1024);
    expect(result.content[0].text).toContain('UNTRUSTED CLI RESPONSE (mode_tool:custom)');
    expect(result.content[0].text).toContain('Error: CCCC');
  });

  it('caps a multi-byte error message by its bytes, and keeps the beginning of the message', async () => {
    const result = await callModeTool('wide');
    expect(result.isError).toBe(true);
    expect(Buffer.byteLength(result.content[0].text)).toBeLessThanOrEqual(64 * 1024);
    expect(result.content[0].text).toContain('UNTRUSTED CLI RESPONSE (mode_tool:custom)');
    expect(result.content[0].text).toContain('Error: \u3042\u3042\u3042');
  });
});

describe('custom tools: the documented global directory', () => {
  it('names the directory the loader reads on Linux, which is under XDG_CONFIG_HOME', () => {
    const docs = readFileSync(join(import.meta.dirname, '../../../docs/TOOLS.md'), 'utf8');
    expect(docs).toContain('${XDG_CONFIG_HOME:-~/.config}/omc/tools');
  });

  it.runIf(process.platform === 'linux')('loads the global tools from ${XDG_CONFIG_HOME:-~/.config}/omc/tools when OMC_HOME is not set', async () => {
    const xdg = join(root, 'xdg');
    writeModule(join(xdg, 'omc', 'tools'), 'xdg_tool.mjs', ECHO_UPPER.replace('echo_upper', 'xdg_tool'));
    const savedXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdg;
    delete process.env.OMC_HOME;
    try {
      await load({ OMC_ENABLE_TOOLS: 'custom' });
      expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('xdg_tool');
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
    }
  });
});

describe('custom tools: the surfaces that list the group', () => {
  it('reserves the names of the built-in tools that sit behind their own switch', () => {
    const names = builtinToolNames();
    for (const name of ['acp_run', 'desktop_observe', 'desktop_act', 'repo_map', 'agent_yield', 'ext_search', 'ext_enable', 'ext_disable', 'output_search', 'output_fetch']) {
      expect(names.has(name), name).toBe(true);
    }
  });

  it('leaves the group out of the in-process server and the SDK aggregate, and keeps it in the standalone registry', async () => {
    vi.resetModules();
    vi.stubEnv('OMC_ENABLE_TOOLS', 'custom');
    try {
      const registry = await import('../../mcp/tool-registry.js');
      expect(registry.allTools.map((tool) => tool.name)).toContain('custom_tools_reload');

      const inProcess = await import('../../mcp/omc-tools-server.js');
      expect(inProcess.getOmcToolNames()).not.toContain('mcp__t__custom_tools_reload');

      const aggregate = await import('../index.js');
      expect(aggregate.allCustomTools.map((tool) => tool.name)).not.toContain('custom_tools_reload');
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  }, 60_000);
});
