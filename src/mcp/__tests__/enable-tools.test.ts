/**
 * OMC_ENABLE_TOOLS: the opt-in tool groups, the injected environment of the registry, the per-group context budget,
 * the server instructions and the start-up warning for unknown group names.
 */
import { spawn, type ChildProcess } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAllTools, buildListToolsResponse, getEnabledTools, type ToolDef } from '../tool-registry.js';
import { optInInstructions, type OptInEnv } from '../../tools/opt-in-tools.js';
import { lintPromptText } from '../../lib/prompt-lint.js';
import { TOOL_CATEGORIES } from '../../constants/index.js';
import { OPT_IN_GROUPS } from '../../../scripts/lib/tool-groups.mjs';

const PROJECT_ROOT = join(import.meta.dirname, '../../..');
const ALL_GROUPS = OPT_IN_GROUPS.join(',');

// The environment of the budget and index tests: every opt-in group on, plus every gate switch the tree knows (OMC_ACP for acp,
// OMC_MEETINGS for meetings, OMC_VOICE_CALL for voice). A registration gated by a new OMC_* switch adds it to this object.
// A provider key (FAL_KEY) and a fal model per kind in the config file (written in beforeAll) register the media tools.
const ALL_GATES = { OMC_ENABLE_TOOLS: ALL_GROUPS, OMC_ACP: '1', OMC_MEETINGS: '1', OMC_VOICE_CALL: '1', FAL_KEY: 'test-key' };

// The server instructions with every group and the memory clauses on: the index (434 bytes), a newline and the five memory clauses (691 bytes), 1126 bytes in all.
// Raised from the 1000 bytes of the index alone, so the memory instruction fits in one budget.
const INSTRUCTIONS_WITH_MEMORY_BYTES = 1200;

/** A registered tool of the given category: the index reads only the name and the category. */
const tool = (name: string, category: string): ToolDef => ({ name, category }) as unknown as ToolDef;

// Registry names before OMC_ENABLE_TOOLS existed: the default surface must not change.
const BASELINE_REGISTRY_NAMES: string[] = [
  'lsp_hover',
  'lsp_goto_definition',
  'lsp_find_references',
  'lsp_document_symbols',
  'lsp_workspace_symbols',
  'lsp_diagnostics',
  'lsp_diagnostics_directory',
  'lsp_servers',
  'lsp_prepare_rename',
  'lsp_rename',
  'lsp_code_actions',
  'lsp_code_action_resolve',
  'ast_grep_search',
  'ast_grep_replace',
  'python_repl',
  'state_read',
  'state_write',
  'state_clear',
  'state_list_active',
  'state_get_status',
  'state_migrate_non_git',
  'notepad_read',
  'notepad_write_priority',
  'notepad_write_working',
  'notepad_write_manual',
  'notepad_prune',
  'notepad_stats',
  'project_memory_read',
  'project_memory_write',
  'project_memory_add_directive',
  'trace_timeline',
  'trace_summary',
  'session_search',
  'shared_memory_write',
  'shared_memory_read',
  'shared_memory_list',
  'shared_memory_delete',
  'shared_memory_cleanup',
  'deepinit_manifest',
  'wiki_ingest',
  'wiki_query',
  'wiki_lint',
  'wiki_add',
  'wiki_list',
  'wiki_read',
  'wiki_delete',
  'load_omc_skills_local',
  'load_omc_skills_global',
  'list_omc_skills',
];

// Per-group ListTools budget in bytes (the sum of the JSON entries of the group), from the limits of the C2 steps.
const BUDGET_BYTES: Record<string, number> = {
  sqlite: 1100,
  mermaid: 700,
  archive: 900,
  conflict: 1300,
  github: 2250,
  'github-write': 1800,
  // telegram_send_file with its `kind` parameter (file, auto, image, video, voice).
  telegram: 698,
  codegraph: 900,
  hindsight: 1200,
  research: 3100,
  ssh: 1900,
  'ssh-files': 3500,
  remote: 1900,
  image: 5000,
  path: 3000,
  geoip: 600,
  acp: 900,
  binary: 2500,
  edit: 2600,
  debug: 3800,
  patch: 1700,
  encoding: 2000,
  'memory-directives': 700,
  sandbox: 2000,
  effect: 1300,
  artifact: 1800,
  jq: 2400,
  offload: 900,
  info: 650,
  x: 3000,
  gitlab: 3400,
  homeassistant: 2400,
  voice: 2600,
  channels: 1500,
  // The group's built-in entries only (custom_tools_reload, 446 bytes with its destructive hint and its description): the user's
  // tools are read at start-up and are not part of the fixed budget.
  custom: 450,
  code: 4600,
  mem: 2400,
  'sandbox-run': 2400,
  compress: 1200,
  review: 3000,
  secrets: 1100,
  media: 2850, // video_generate and music_generate with FAL_KEY and the fal models written in beforeAll; measured 2798
  meetings: 1600,
  testreport: 1900,
  web: 900,
  vision: 650,
  tts: 1600,
  music: 2000,
  a2a: 1700,
};

let savedHome: string | undefined;
let savedOmcHome: string | undefined;
let savedXdgConfigHome: string | undefined;
let savedClaudeConfigDir: string | undefined;
let savedCwd: string;
let emptyHome: string;

beforeAll(() => {
  // The ssh budget is measured with an empty host registry. The user registry is read from OMC_HOME (or the XDG config
  // dir, or HOME) and the project registry from the working directory, so all three are pointed at an empty place.
  savedHome = process.env.HOME;
  savedOmcHome = process.env.OMC_HOME;
  savedXdgConfigHome = process.env.XDG_CONFIG_HOME;
  savedCwd = process.cwd();
  emptyHome = mkdtempSync(join(tmpdir(), 'omc-enable-tools-'));
  process.env.HOME = emptyHome;
  process.env.OMC_HOME = join(emptyHome, 'omc-home');
  delete process.env.XDG_CONFIG_HOME;
  // The media config is read from the Claude config dir: a fresh one that holds only the media models above, so a developer's settings do not change the budget.
  savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(emptyHome, 'claude-config');
  // The media tools register from the config file: a fal model for each kind (media-providers.mjs, readMediaConfig).
  mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  writeFileSync(
    join(process.env.CLAUDE_CONFIG_DIR, '.omc-config.json'),
    JSON.stringify({ media: { models: { video: { fal: 'fal-ai/video-test' }, music: { fal: 'fal-ai/music-test' } } } }),
  );
  process.chdir(emptyHome);
});

afterAll(() => {
  process.chdir(savedCwd);
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  if (savedXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdgConfigHome;
  if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir;
  rmSync(emptyHome, { recursive: true, force: true });
});

describe('default registry', () => {
  it('keeps the same tool names in the same order when no group is enabled, plus the default-on document_read', () => {
    const names = buildAllTools({}).map((tool) => tool.name);
    const baseline = new Set<string>(BASELINE_REGISTRY_NAMES);
    expect(names.filter((name) => baseline.has(name))).toEqual(BASELINE_REGISTRY_NAMES);
    expect(names.filter((name) => !baseline.has(name))).toEqual(['document_read']);
  });

  it('adds task_list from the injected environment, not from process.env', () => {
    expect(process.env.OMC_TASK_LIST).toBeUndefined();
    const names = buildAllTools({ OMC_TASK_LIST: '1' }).map((tool) => tool.name);
    expect(names).toContain('task_list');
  });

  it('registers the memory guard tools and wiki_claim only with their switches', () => {
    const off = buildAllTools({}).map((tool) => tool.name);
    expect(off).not.toContain('memory_conflicts');
    expect(off).not.toContain('memory_blacklist');
    expect(off).not.toContain('wiki_claim');
    expect(buildAllTools({ OMC_WIKI_CLAIMS: '1' }).map((tool) => tool.name)).not.toContain('memory_blacklist');
    const on = buildAllTools({ OMC_MEMORY_GUARD: '1', OMC_WIKI_CLAIMS: '1' }).map((tool) => tool.name);
    expect(on).toContain('memory_conflicts');
    expect(on).toContain('memory_blacklist');
    expect(on).toContain('wiki_claim');
  });

  it('keeps the default ListTools payload free of instructions', () => {
    expect(optInInstructions(buildAllTools({}))).toBeUndefined();
  });

  it('registers project_memory_remove_directive only when the memory-directives group is named', () => {
    expect(buildAllTools({}).map((tool) => tool.name)).not.toContain('project_memory_remove_directive');
    const enabled = buildAllTools({ OMC_ENABLE_TOOLS: 'memory-directives' });
    const removal = enabled.find((tool) => tool.name === 'project_memory_remove_directive');
    expect(removal?.category).toBe('memory-directives');
  });

  it('hides project_memory_remove_directive when OMC_DISABLE_TOOLS names the memory-directives group too', () => {
    const names = buildAllTools({ OMC_ENABLE_TOOLS: 'memory-directives', OMC_DISABLE_TOOLS: 'memory-directives' }).map((tool) => tool.name);
    expect(names).not.toContain('project_memory_remove_directive');
  });

  it('registers web_search only when OMC_ENABLE_TOOLS names web', () => {
    expect(buildAllTools({}).map((tool) => tool.name)).not.toContain('web_search');
    const enabled = buildAllTools({ OMC_ENABLE_TOOLS: 'web' });
    expect(enabled.filter((tool) => tool.category === 'web').map((tool) => tool.name)).toEqual(['web_search']);
  });

  it('registers no web tool when OMC_DISABLE_TOOLS names web too', () => {
    const disabled = buildAllTools({ OMC_ENABLE_TOOLS: 'web', OMC_DISABLE_TOOLS: 'web' });
    expect(disabled.filter((tool) => tool.category === 'web')).toEqual([]);
  });
});

describe('OMC_ENABLE_TOOLS budget', () => {
  it('has a budget entry for every opt-in group and no other', () => {
    expect(Object.keys(BUDGET_BYTES).sort()).toEqual([...OPT_IN_GROUPS].sort());
  });

  it('gives every opt-in group a category that the registry tags', () => {
    for (const group of OPT_IN_GROUPS) {
      expect(Object.values(TOOL_CATEGORIES)).toContain(group);
    }
  });

  // Every group must list at least one tool, so a row that stops registering its tools, or a tool that loses its category,
  // fails the budget test rather than passing on zero bytes.
  const toolsOfGroup = (group: string) =>
    buildAllTools(ALL_GATES).filter((tool) => tool.category === group);

  for (const group of OPT_IN_GROUPS) {
    it(`keeps the ListTools entries of group ${group} within ${BUDGET_BYTES[group]} bytes`, () => {
      const tools = toolsOfGroup(group);
      expect(tools.length, `group ${group} must register its tools`).toBeGreaterThan(0);
      const entries = buildListToolsResponse('', tools).tools;
      const bytes = entries.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0);
      expect(bytes).toBeLessThanOrEqual(BUDGET_BYTES[group]);
    });
  }

  it('gives every opt-in tool annotations and a description within 4096 characters', () => {
    const tools = buildAllTools(ALL_GATES).filter(
      (tool) => tool.category !== undefined && (OPT_IN_GROUPS as string[]).includes(tool.category),
    );
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toBeDefined();
      expect((tool.describe?.() ?? tool.description).length, tool.name).toBeLessThanOrEqual(4096);
    }
  });

  it('keeps the server instructions within 1000 bytes with every group enabled', () => {
    const instructions = optInInstructions(buildAllTools(ALL_GATES));
    expect(instructions).toBeDefined();
    expect(Buffer.byteLength(instructions as string)).toBeLessThanOrEqual(1000);
  });

  it('names every group that this tree registers behind a gate or by plain enablement, under every gate on', () => {
    expect(optInInstructions(buildAllTools(ALL_GATES))).toBe(
      'Opt-in tool groups on: sqlite, mermaid, archive, conflict, github, github-write, gitlab, telegram, codegraph, hindsight, research, ssh, ssh-files, remote, image, path, geoip, acp, binary, edit, debug, patch, encoding, memory-directives, sandbox, sandbox-run, effect, artifact, x, jq, homeassistant, voice, channels, custom, code, mem, compress, review, secrets, a2a, testreport, web, offload, vision, info, media, meetings, tts, music',
    );
  });

  it('names in the index exactly the opt-in groups with a registered tool, for every OMC_DISABLE_TOOLS setting', () => {
    const registry = buildAllTools(ALL_GATES);
    for (const disabled of [undefined, ...OPT_IN_GROUPS]) {
      const tools = getEnabledTools(disabled, registry);
      const instructions = optInInstructions(tools);
      const named = instructions === undefined ? [] : instructions.replace('Opt-in tool groups on: ', '').split(', ');
      const registered = OPT_IN_GROUPS.filter((group) => tools.some((tool) => tool.category === group));
      expect(named, `OMC_DISABLE_TOOLS=${disabled}`).toEqual(registered);
    }
  });

  it('adds one group name and a ", " per listed group, measured from OPT_IN_GROUPS', () => {
    const indexBytes = (groups: readonly string[]) =>
      Buffer.byteLength(optInInstructions(groups.map((group) => tool(`${group}_tool`, group))) ?? '');
    for (let i = 1; i < OPT_IN_GROUPS.length; i++) {
      const group = OPT_IN_GROUPS[i];
      expect(
        indexBytes(OPT_IN_GROUPS.slice(0, i + 1)) - indexBytes(OPT_IN_GROUPS.slice(0, i)),
        group,
      ).toBe(Buffer.byteLength(group) + 2);
    }
    expect(indexBytes(OPT_IN_GROUPS.slice(0, 1))).toBe(
      Buffer.byteLength('Opt-in tool groups on: ') + Buffer.byteLength(OPT_IN_GROUPS[0]),
    );
  });

  it('writes every listed group as one index line, in OPT_IN_GROUPS order', () => {
    const tools = [...OPT_IN_GROUPS].reverse().map((group) => tool(`${group}_tool`, group));
    expect(optInInstructions(tools)).toBe(`Opt-in tool groups on: ${OPT_IN_GROUPS.join(', ')}`);
  });

  it('lists a group only when the tool list holds one of its tools', () => {
    const tools = [tool('sqlite_read', 'sqlite'), tool('render_mermaid', 'mermaid')];
    expect(optInInstructions(tools)).toBe('Opt-in tool groups on: sqlite, mermaid');
  });

  it('leaves out a group with no registered tool', () => {
    const tools = OPT_IN_GROUPS.filter((group) => group !== 'ssh').map((group) => tool(`${group}_tool`, group));
    expect(optInInstructions(tools)).toBe(
      `Opt-in tool groups on: ${OPT_IN_GROUPS.filter((group) => group !== 'ssh').join(', ')}`,
    );
  });

  it('leaves out a group disabled in OMC_DISABLE_TOOLS, through the standalone filter', () => {
    const tools = [tool('sqlite_read', 'sqlite'), tool('render_mermaid', 'mermaid')];
    expect(optInInstructions(getEnabledTools('mermaid', tools))).toBe('Opt-in tool groups on: sqlite');
  });

  it('returns undefined when the tool list holds no opt-in group', () => {
    expect(optInInstructions([tool('lsp_hover', 'lsp')])).toBeUndefined();
    expect(optInInstructions([])).toBeUndefined();
  });

  it('throws a TypeError on the old environment argument, naming the new signature', () => {
    const stale = () => optInInstructions({ OMC_ENABLE_TOOLS: 'sqlite' } as unknown as ToolDef[]);
    expect(stale).toThrow(TypeError);
    expect(stale).toThrow('optInInstructions(tools)');
  });

  it('gives the acp instruction only together with the ACP switch, as it registers acp_run only then', () => {
    expect(optInInstructions(buildAllTools({ OMC_ENABLE_TOOLS: 'acp' }))).toBeUndefined();
    expect(optInInstructions(buildAllTools({ OMC_ENABLE_TOOLS: 'acp', OMC_ACP: '1' }))).toBe('Opt-in tool groups on: acp');
    expect(optInInstructions(buildAllTools({ OMC_ENABLE_TOOLS: 'acp', OMC_ACP: '1', OMC_DISABLE_TOOLS: 'acp' }))).toBeUndefined();
  });

  it('gives the meetings instruction only together with the OMC_MEETINGS switch', () => {
    expect(optInInstructions(buildAllTools({ OMC_ENABLE_TOOLS: 'meetings' }))).toBeUndefined();
    expect(optInInstructions(buildAllTools({ OMC_ENABLE_TOOLS: 'meetings', OMC_MEETINGS: '1' }))).toBe('Opt-in tool groups on: meetings');
    expect(optInInstructions(buildAllTools({ OMC_ENABLE_TOOLS: 'meetings', OMC_MEETINGS: '1', OMC_DISABLE_TOOLS: 'meetings' }))).toBeUndefined();
  });

  it('lists every registered gated group under ALL_GATES, so a forgotten switch fails here', () => {
    const index = optInInstructions(buildAllTools(ALL_GATES)) ?? '';
    for (const group of ['acp', 'binary', 'memory-directives', 'artifact', 'conflict', 'meetings']) {
      expect(index, group).toContain(group);
    }
  });
});

describe('hindsight group', () => {
  it('registers its three tools only when the group is enabled', () => {
    expect(buildAllTools({}).map((tool) => tool.name)).not.toContain('hindsight_recall');
    const names = buildAllTools({ OMC_ENABLE_TOOLS: 'hindsight' }).map((tool) => tool.name);
    expect(names.filter((name) => name.startsWith('hindsight_'))).toEqual(['hindsight_recall', 'hindsight_retain', 'hindsight_reflect']);
  });
});

describe('standalone server start with an unknown group name', () => {
  it('prints exactly one warning line on stderr', async () => {
    const stderr = await startStandaloneServer({ OMC_ENABLE_TOOLS: 'sqllite,sqlite' });
    const warnings = stderr.split('\n').filter((line) => line.includes('OMC_ENABLE_TOOLS'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('sqllite');
  }, 60_000);
});

describe('standalone server initialize reply', () => {
  it('sends the opt-in group index as instructions, and none on the default surface', async () => {
    expect((await initializeStandaloneServer({ OMC_ENABLE_TOOLS: 'sqlite' })).instructions).toBe('Opt-in tool groups on: sqlite');
    expect((await initializeStandaloneServer({})).instructions).toBeUndefined();
  }, 120_000);
});

describe('memory instruction', () => {
  const MEMORY_ON: OptInEnv = { OMC_MEMORY: '1' };
  // The server reads the instructions from the tools left after OMC_DISABLE_TOOLS, as standalone-server.ts does.
  const instructionOf = (env: OptInEnv) => optInInstructions(getEnabledTools(env.OMC_DISABLE_TOOLS, buildAllTools(env)), env);

  it('names every memory tool of the full server, one clause per line', () => {
    const text = instructionOf(MEMORY_ON) ?? '';
    expect(text.split('\n')).toHaveLength(5);
    for (const name of ['recall_search', 'memory_save', 'notepad_write_working', 'project_memory_add_directive']) {
      expect(text, name).toContain(name);
    }
    for (const result of lintPromptText(text)) expect(result.ok, result.rule).toBe(true);
  });

  it('names only the search tool when the save tools are disabled, so the program reads and does not save', () => {
    const text = instructionOf({ OMC_MEMORY: '1', OMC_DISABLE_TOOLS: 'memory' }) ?? '';
    expect(text.split('\n')).toHaveLength(1);
    expect(text).toContain('recall_search');
    for (const name of ['memory_save', 'notepad_write_working', 'project_memory_add_directive']) {
      expect(text, name).not.toContain(name);
    }
  });

  it('says nothing about memory when no memory tool is exposed', () => {
    expect(instructionOf({ OMC_MEMORY: '1', OMC_DISABLE_TOOLS: 'memory,recall' })).toBeUndefined();
  });

  it('says nothing about memory when the memory switch is off, even with recall search on', () => {
    expect(instructionOf({})).toBeUndefined();
    const recallOnly = { OMC_MEMORY: '0', OMC_RECALL_SEARCH: '1' };
    expect(buildAllTools(recallOnly).map((tool) => tool.name)).toContain('recall_search');
    expect(instructionOf(recallOnly)).toBeUndefined();
  });

  it('keeps the index and the memory clauses within the raised budget with every group on', () => {
    const text = instructionOf({ ...ALL_GATES, OMC_MEMORY: '1' }) ?? '';
    expect(text).toContain('Opt-in tool groups on: ');
    expect(text.split('\n')).toHaveLength(6);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(INSTRUCTIONS_WITH_MEMORY_BYTES);
  });
});

describe('memory instruction over both SDK paths', () => {
  it('sends the same memory clauses on SDK 1.x and SDK 2.x, and none with the memory switch off', async () => {
    const sdk1 = (await initializeStandaloneServer({ OMC_MEMORY: '1' })).instructions;
    const sdk2 = (await initializeStandaloneServer({ OMC_MEMORY: '1', OMC_MCP_SDK: '2' })).instructions;
    expect(sdk1).toContain('Save a decision, a conclusion, or something the user asks you to remember, with memory_save when it is made; do not ask first unless memory_save returns needs_choice.');
    expect(sdk2).toBe(sdk1);
    expect((await initializeStandaloneServer({ OMC_MCP_SDK: '2' })).instructions).toBeUndefined();
  }, 120_000);
});

/** Sends one initialize request to the standalone server over stdio and returns the result of its reply. */
function initializeStandaloneServer(env: Record<string, string>): Promise<{ instructions?: string }> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(
      process.execPath,
      ['--import', 'tsx', join(PROJECT_ROOT, 'src/mcp/standalone-server.ts')],
      { cwd: PROJECT_ROOT, env: { ...process.env, OMC_DISABLE_TOOLS: '', OMC_TASK_LIST: '', OMC_ENABLE_TOOLS: '', OMC_MEMORY: '', OMC_MCP_SDK: '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`no initialize reply; stdout: ${stdout}`));
    }, 50_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      // Only complete lines count: a reply may arrive split across chunks.
      const reply = stdout.split('\n').slice(0, -1).find((line) => line.includes('"id":1'));
      if (reply === undefined) return;
      clearTimeout(timer);
      child.kill();
      resolve((JSON.parse(reply) as { result: { instructions?: string } }).result);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdin?.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    })}\n`);
  });
}

/** Starts the standalone server from the sources and returns what it wrote to stderr before it reported it is running. */
function startStandaloneServer(env: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(
      process.execPath,
      ['--import', 'tsx', join(PROJECT_ROOT, 'src/mcp/standalone-server.ts')],
      { cwd: PROJECT_ROOT, env: { ...process.env, OMC_DISABLE_TOOLS: '', OMC_TASK_LIST: '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`server did not report readiness; stderr: ${stderr}`));
    }, 50_000);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.includes('running on stdio')) {
        clearTimeout(timer);
        child.kill();
        resolve(stderr);
      }
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe('OMC_ENABLE_TOOLS edit group', () => {
  const editNames = (env: Record<string, string>) =>
    buildAllTools(env).filter((tool) => tool.category === 'edit').map((tool) => tool.name);

  it('registers edit_file only when the edit group is named', () => {
    expect(buildAllTools({}).map((tool) => tool.name)).not.toContain('edit_file');
    expect(editNames({ OMC_ENABLE_TOOLS: 'edit' })).toEqual(['edit_file']);
  });

  it('removes edit_file when the edit group is also named in OMC_DISABLE_TOOLS', () => {
    expect(editNames({ OMC_ENABLE_TOOLS: 'edit', OMC_DISABLE_TOOLS: 'edit' })).toEqual([]);
  });

  it('names the edit group in the server instructions', () => {
    expect(optInInstructions(buildAllTools({ OMC_ENABLE_TOOLS: 'edit' }))).toBe('Opt-in tool groups on: edit');
  });
});
