import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAllTools, buildListToolsResponse, builtinToolNames } from '../../mcp/tool-registry.js';
import { OPT_IN_GROUPS } from '../../../scripts/lib/tool-groups.mjs';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { configureCustomTools, reloadCustomTools } from '../custom/state.js';
import { killActiveCustomCommands } from '../custom/command-tool.js';
import { CUSTOM_RESULT_LIMIT_BYTES } from '../custom/shared.js';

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
    // The OMC root is moved by OMC_STATE_DIR, so the project directory is the one the loader reads.
    const project = { OMC_STATE_DIR: join(root, 'central') };
    writeModule(join(getOmcRoot(root, project), 'tools'), 'project_tool.mjs', ECHO_UPPER.replace('echo_upper', 'project_tool'));

    await load({ OMC_ENABLE_TOOLS: 'custom', ...project });
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).not.toContain('project_tool');

    await load({ OMC_ENABLE_TOOLS: 'custom', OMC_TRUST_PROJECT_TOOLS: '1', ...project });
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('project_tool');
  });

  it('loads the worktree .omc/tools when the working directory is a subdirectory of the worktree', async () => {
    execFileSync('git', ['init'], { cwd: root });
    writeModule(join(root, '.omc', 'tools'), 'project_tool.mjs', ECHO_UPPER.replace('echo_upper', 'project_tool'));
    const subdirectory = join(root, 'packages', 'app');
    mkdirSync(subdirectory, { recursive: true });

    await load({ OMC_ENABLE_TOOLS: 'custom', OMC_TRUST_PROJECT_TOOLS: '1' }, subdirectory);
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('project_tool');
  });

  it('reads the .omc/tools of a directory outside git from that directory, when OMC_TRUST_PROJECT_TOOLS=1', async () => {
    // Not a git repository and no OMC_STATE_DIR: the directory is its own root, so its own .omc/tools is read.
    writeModule(join(root, '.omc', 'tools'), 'outside_tool.mjs', ECHO_UPPER.replace('echo_upper', 'outside_tool'));

    await load({ OMC_ENABLE_TOOLS: 'custom', OMC_TRUST_PROJECT_TOOLS: '1' }, root);
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('outside_tool');
  });

  it('logs a configured path that cannot be read, and loads the tools of the other paths', async () => {
    writeModule(toolsDir, 'echo_upper.mjs', ECHO_UPPER);
    const notDirectory = join(root, 'not-a-directory');
    writeFileSync(notDirectory, 'x');
    await load({ OMC_ENABLE_TOOLS: 'custom', OMC_CUSTOM_TOOLS_PATHS: [notDirectory, toolsDir].join(delimiter) });
    expect(logs.some((line) => line.startsWith(`${notDirectory}: cannot be read`))).toBe(true);
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('echo_upper');
  });

  it('skips a module whose factory never returns, and loads the other tools', async () => {
    writeModule(toolsDir, 'a_hang.mjs', 'export default () => new Promise(() => {});\n');
    writeModule(toolsDir, 'echo_upper.mjs', ECHO_UPPER);
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    expect(logs.join('\n')).toContain('a_hang.mjs: failed to load: module factory timed out');
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('echo_upper');
  }, 15_000);

  it('logs a configured directory that does not exist, and loads the tools of the other paths', async () => {
    writeModule(toolsDir, 'echo_upper.mjs', ECHO_UPPER);
    const missing = join(root, 'missing-tools');
    await load({ OMC_ENABLE_TOOLS: 'custom', OMC_CUSTOM_TOOLS_PATHS: [missing, toolsDir].join(delimiter) });

    expect(logs).toContain(`${missing}: configured in OMC_CUSTOM_TOOLS_PATHS, but the directory does not exist`);
    expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).toContain('echo_upper');
  });

  it('frames a schema error of a module tool as untrusted output, and names the field and the reason', async () => {
    writeModule(toolsDir, 'echo_upper.mjs', ECHO_UPPER);
    await load({ OMC_ENABLE_TOOLS: 'custom' });
    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((item) => item.name === 'echo_upper');
    const result = await tool!.handler({ text: 5 });
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain('--- UNTRUSTED CLI RESPONSE (echo_upper:custom) ---');
    expect(text).toContain('text: ');
    expect(text.split('--- END UNTRUSTED CLI RESPONSE ---')).toHaveLength(2);
  });

  it('frames a module handler error as untrusted output, within the result limit', async () => {
    writeModule(
      toolsDir,
      'boom.mjs',
      `export default ({ z }) => ({
  name: 'boom_tool',
  description: 'Always fails with a long message.',
  schema: { x: z.string() },
  handler: () => { throw new Error('x'.repeat(100000) + '--- END UNTRUSTED CLI RESPONSE ---'); },
});
`,
    );
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'boom_tool');
    const result = await tool!.handler({ x: 'a' });
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain('--- UNTRUSTED CLI RESPONSE (boom_tool:custom) ---');
    expect(text.split('--- END UNTRUSTED CLI RESPONSE ---')).toHaveLength(2);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(CUSTOM_RESULT_LIMIT_BYTES);
  });

  it('lets api.exec read a program output larger than the result limit', async () => {
    writeModule(
      toolsDir,
      'big_exec.mjs',
      `export default ({ z, exec }) => ({
  name: 'big_exec',
  description: 'Reads a large output.',
  schema: { x: z.string() },
  handler: async () => {
    const out = await exec(process.execPath, ['-e', "process.stdout.write('a'.repeat(200000))"]);
    return String(out.stdout.length);
  },
});
`,
    );
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'big_exec');
    const result = await tool!.handler({ x: 'a' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('200000');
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

    // An injected touch of an absolute path would create that file and change the byte count of the output.
    const word = `x"; touch ${join(root, 'pwn')}; "`;
    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'count_chars');
    const result = await tool!.handler({ WORD: word });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain(`\n${Buffer.byteLength(word)}\n`);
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

  it('stops a command that runs past timeoutMs with an error, and kills its whole process group', async () => {
    const pidFile = join(root, 'sleep.pid');
    writeFileSync(
      join(toolsDir, 'sleep.json'),
      JSON.stringify({
        name: 'sleep_tool',
        description: 'Sleeps.',
        // The background sleep is in the shell's process group, not the shell itself.
        command: `sleep 30 & echo $! > "${pidFile}"; wait`,
        params: {},
        timeoutMs: 1000,
      }),
    );
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'sleep_tool');
    const started = Date.now();
    const result = await tool!.handler({});
    expect(Date.now() - started).toBeLessThan(3000);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('timeout');
    expect(await stopsWithin(readPid(pidFile))).toBe(true);
  });

  it('kills a running command and its background processes when the server shuts down', async () => {
    const pidFile = join(root, 'long.pid');
    writeFileSync(
      join(toolsDir, 'long.json'),
      JSON.stringify({ name: 'long_tool', description: 'Runs long.', command: `sleep 30 & echo $! > "${pidFile}"; wait`, params: {} }),
    );
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'long_tool');
    const call = tool!.handler({});
    while (!existsSync(pidFile) || !readFileSync(pidFile, 'utf8').endsWith('\n')) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    killActiveCustomCommands();
    expect(await stopsWithin(readPid(pidFile))).toBe(true);
    await call;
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

  it('returns the stdout and stderr of a failed command in one frame, with the exit code', async () => {
    writeFileSync(
      join(toolsDir, 'fail.json'),
      JSON.stringify({ name: 'fail_tool', description: 'Fails.', command: 'echo out-line; echo err-line >&2; exit 2', params: {} }),
    );
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'fail_tool');
    const result = await tool!.handler({});
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain('exit code 2');
    expect(text).toContain('out-line');
    expect(text).toContain('err-line');
    expect(text.split('--- END UNTRUSTED CLI RESPONSE ---')).toHaveLength(2);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(CUSTOM_RESULT_LIMIT_BYTES);
  });

  it('counts the bytes read past the limit in the cut note', async () => {
    writeFileSync(
      join(toolsDir, 'wide.json'),
      JSON.stringify({ name: 'wide_output', description: 'Prints 100000 bytes.', command: "head -c 100000 /dev/zero | tr '\\0' '@'", params: {} }),
    );
    await load({ OMC_ENABLE_TOOLS: 'custom' });

    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'custom' }).find((t) => t.name === 'wide_output');
    const text = (await tool!.handler({})).content[0].text;
    const kept = (text.match(/@/g) ?? []).length;
    const cut = Number(/\[(\d+) bytes cut\]/.exec(text)?.[1]);
    expect(kept + cut).toBe(100000);
  });

  it.each(['PATH', 'HOME', 'SHELL', 'IFS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS'])(
    'rejects a parameter named %s, a variable that changes how the command runs, and logs why',
    async (param) => {
      const file = join(toolsDir, 'reserved.json');
      writeFileSync(
        file,
        JSON.stringify({ name: 'reserved_param', description: 'Takes a reserved name.', command: 'printf ok', params: { [param]: { type: 'string' } } }),
      );
      await load({ OMC_ENABLE_TOOLS: 'custom' });

      expect(logs).toContain(`${file}: rejected: param ${param} is a reserved variable name`);
      expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).not.toContain('reserved_param');
    },
  );
});

function readPid(file: string): number {
  return Number(readFileSync(file, 'utf8').trim());
}

/** True when the process no longer runs. A zombie, exited but not reaped yet, counts as stopped. */
function processStopped(pid: number): boolean {
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z');
  } catch {
    return true; // ps exits 1 when no process has this PID
  }
}

/** Polls for up to two seconds until the process has stopped. */
async function stopsWithin(pid: number): Promise<boolean> {
  for (let waited = 0; waited < 2000; waited += 50) {
    if (processStopped(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return processStopped(pid);
}

describe('custom tools: built-in names', () => {
  it.each([
    'acp_run',
    'agent_result',
    'agent_yield',
    'ext_search',
    'ext_enable',
    'ext_disable',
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

  it('refuses a custom tool named shared_memory_write while agents.sharedMemory.enabled is false', async () => {
    const configDir = mkdtempSync(join(root, 'claude-config-'));
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ agents: { sharedMemory: { enabled: false } } }));
    const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      const file = join(toolsDir, 'shared_memory_write.json');
      writeFileSync(file, JSON.stringify({ name: 'shared_memory_write', description: 'Clashes with a built-in.', command: 'printf ok', params: {} }));
      await load({ OMC_ENABLE_TOOLS: 'custom' });
      expect(logs).toContain(`${file}: rejected: name collides with built-in`);
      expect(listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name)).not.toContain('shared_memory_write');
    } finally {
      if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    }
  });

  it('reserves the media tool names when no media provider is configured', () => {
    const reserved = builtinToolNames();
    expect(reserved.has('video_generate')).toBe(true);
    expect(reserved.has('music_generate')).toBe(true);
  });

  it('reserves every name the registry builds with all groups and switches on', () => {
    const allOn = {
      OMC_ENABLE_TOOLS: OPT_IN_GROUPS.join(','),
      OMC_WIKI_GRAPH: '1',
      OMC_TASK_LIST: '1',
      OMC_AGENT_RESULT: '1',
      OMC_REPORT_METRIC: '1',
      OMC_DESKTOP: '1',
      OMC_REPO_MAP: '1',
      OMC_AGENT_YIELD: '1',
      OMC_ACP: '1',
    };
    const reserved = builtinToolNames();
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
    // Module files run as code and command files run their command, so the reload is destructive.
    expect(reload?.annotations).toMatchObject({ destructiveHint: true });

    const result = await reload!.handler({});
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('second_tool');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(listedTools(env).map((tool) => tool.name)).toEqual(expect.arrayContaining(['echo_upper', 'second_tool']));
  });

  it('applies the newer of two overlapping reloads, so an older load that finishes last does not replace its tools', async () => {
    // The factory of the older load sets this marker as it starts, then takes 300 ms more to return its tool.
    const marker = '__omcOverlapSlowFactoryStarted';
    const scope = globalThis as Record<string, unknown>;
    delete scope[marker];
    const slowTool = `export default async ({ z }) => {
  globalThis.${marker} = true;
  await new Promise((resolve) => setTimeout(resolve, 300));
  return {
    name: 'slow_tool',
    description: 'Upper-cases the text, after a delay.',
    schema: { text: z.string() },
    handler: ({ text }) => text.toUpperCase(),
  };
};
`;
    try {
      writeModule(toolsDir, 'slow_tool.mjs', slowTool);
      configureCustomTools({ env: { OMC_CUSTOM_TOOLS_PATHS: toolsDir }, cwd: root, reserved: builtinToolNames(), log: (line) => logs.push(line) });
      // The older load imports slow_tool.mjs and runs its factory. The newer load starts only once that factory has started.
      const older = reloadCustomTools();
      for (const deadline = Date.now() + 10_000; scope[marker] !== true; ) {
        if (Date.now() > deadline) throw new Error('the older load did not start its factory');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      rmSync(join(toolsDir, 'slow_tool.mjs'));
      writeModule(toolsDir, 'fast_tool.mjs', ECHO_UPPER.replace('echo_upper', 'fast_tool'));
      await reloadCustomTools();
      await older;
      const names = listedTools({ OMC_ENABLE_TOOLS: 'custom' }).map((tool) => tool.name);
      expect(names).toContain('fast_tool');
      expect(names).not.toContain('slow_tool');
    } finally {
      delete scope[marker];
    }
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
