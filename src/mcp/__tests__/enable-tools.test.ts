/**
 * OMC_ENABLE_TOOLS: the opt-in tool groups, the injected environment of the registry, the per-group context budget,
 * the server instructions and the start-up warning for unknown group names.
 */
import { spawn, type ChildProcess } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAllTools, buildListToolsResponse } from '../tool-registry.js';
import { optInInstructions } from '../../tools/opt-in-tools.js';
import { TOOL_CATEGORIES } from '../../constants/index.js';
import { OPT_IN_GROUPS } from '../../../scripts/lib/tool-groups.mjs';

const PROJECT_ROOT = join(import.meta.dirname, '../../..');
const ALL_GROUPS = OPT_IN_GROUPS.join(',');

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
  'project_memory_add_note',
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
  github: 900,
  // 626 bytes is the telegram_send_file entry as recorded in 465f15058 (git log -S); the 26 bytes over the r3 base's 600 are unexplained.
  telegram: 626,
  codegraph: 900,
  hindsight: 1200,
  research: 3100,
  ssh: 1900,
  remote: 1900,
  image: 2600,
  path: 3000,
  geoip: 600,
  'memory-directives': 700,
  patch: 1700,
  encoding: 2000,
  acp: 900,
  binary: 2500,
  sandbox: 2000,
  effect: 1300,
  edit: 2600,
  debug: 3800,
  artifact: 1800,
  // The group's built-in entries only (custom_tools_reload, 446 bytes with its destructive hint and its description): the user's
  // tools are read at start-up and are not part of the fixed budget.
  custom: 450,
  document: 550,
  mem: 2400,
  'sandbox-run': 2400,
  review: 3000,
  secrets: 1100,
  tts: 1400,
};

let savedHome: string | undefined;
let savedOmcHome: string | undefined;
let savedXdgConfigHome: string | undefined;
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
  rmSync(emptyHome, { recursive: true, force: true });
});

describe('default registry', () => {
  it('keeps the same tool names in the same order when no group is enabled', () => {
    const names = buildAllTools({}).map((tool) => tool.name);
    expect(names).toEqual(BASELINE_REGISTRY_NAMES);
  });

  it('adds task_list from the injected environment, not from process.env', () => {
    expect(process.env.OMC_TASK_LIST).toBeUndefined();
    const names = buildAllTools({ OMC_TASK_LIST: '1' }).map((tool) => tool.name);
    expect(names).toContain('task_list');
  });

  it('keeps the default ListTools payload free of instructions', () => {
    expect(optInInstructions({})).toBeUndefined();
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

  // Groups whose tools are not in this tree yet. Their budget rows are checked only for being empty, so a tool that lands in one
  // of them fails here until the group leaves this list. Every other group must list at least one tool, so a row that stops
  // registering its tools, or a tool that loses its category, fails the budget test rather than passing on zero bytes.
  const GROUPS_WITHOUT_TOOLS = [
    'conflict',
  ];
  const toolsOfGroup = (group: string) =>
    buildAllTools({ OMC_ENABLE_TOOLS: ALL_GROUPS, OMC_ACP: '1' }).filter((tool) => tool.category === group);

  for (const group of OPT_IN_GROUPS) {
    it(`keeps the ListTools entries of group ${group} within ${BUDGET_BYTES[group]} bytes`, () => {
      const tools = toolsOfGroup(group);
      if (GROUPS_WITHOUT_TOOLS.includes(group)) {
        expect(tools, `group ${group} has no tools in this tree`).toHaveLength(0);
        return;
      }
      expect(tools.length, `group ${group} must register its tools`).toBeGreaterThan(0);
      const entries = buildListToolsResponse('', tools).tools;
      const bytes = entries.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0);
      expect(bytes).toBeLessThanOrEqual(BUDGET_BYTES[group]);
    });
  }

  it('gives every opt-in tool annotations and a description within 4096 characters', () => {
    const tools = buildAllTools({ OMC_ENABLE_TOOLS: ALL_GROUPS, OMC_ACP: '1' }).filter(
      (tool) => tool.category !== undefined && (OPT_IN_GROUPS as string[]).includes(tool.category),
    );
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toBeDefined();
      expect((tool.describe?.() ?? tool.description).length, tool.name).toBeLessThanOrEqual(4096);
    }
  });

  it('keeps the server instructions within 1000 bytes with every group enabled', () => {
    const instructions = optInInstructions({ OMC_ENABLE_TOOLS: ALL_GROUPS, OMC_ACP: '1' });
    expect(instructions).toBeDefined();
    expect(Buffer.byteLength(instructions ?? '')).toBeLessThanOrEqual(1000);
  });

  it('gives one instruction line per enabled group', () => {
    const lines = (optInInstructions({ OMC_ENABLE_TOOLS: 'sqlite,mermaid' }) ?? '').split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('sqlite');
    expect(lines[1]).toContain('mermaid');
  });

  it('names the research tools in the research instruction line', () => {
    const line = optInInstructions({ OMC_ENABLE_TOOLS: 'research' }) ?? '';
    for (const name of ['research_start', 'research_exec', 'research_complete', 'research_ledger']) {
      expect(line, name).toContain(name);
    }
  });

  it('leaves a group that is disabled out of the instructions', () => {
    expect(optInInstructions({ OMC_ENABLE_TOOLS: 'sqlite', OMC_DISABLE_TOOLS: 'sqlite' })).toBeUndefined();
  });

  it('gives the acp instruction only together with the ACP switch, as it registers acp_run only then', () => {
    expect(optInInstructions({ OMC_ENABLE_TOOLS: 'acp' })).toBeUndefined();
    expect(optInInstructions({ OMC_ENABLE_TOOLS: 'acp', OMC_ACP: '1' })).toContain('acp_run');
    expect(optInInstructions({ OMC_ENABLE_TOOLS: 'acp', OMC_ACP: '1', OMC_DISABLE_TOOLS: 'acp' })).toBeUndefined();
  });
});

describe('hindsight group', () => {
  it('registers its three tools only when the group is enabled', () => {
    expect(buildAllTools({}).map((tool) => tool.name)).not.toContain('hindsight_recall');
    const names = buildAllTools({ OMC_ENABLE_TOOLS: 'hindsight' }).map((tool) => tool.name);
    expect(names.slice(-3)).toEqual(['hindsight_recall', 'hindsight_retain', 'hindsight_reflect']);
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

  it('gives the edit group one server instruction line', () => {
    const lines = (optInInstructions({ OMC_ENABLE_TOOLS: 'edit' }) ?? '').split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^edit:/);
  });
});
