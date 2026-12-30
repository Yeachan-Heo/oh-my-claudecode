/* global process */
/**
 * Tests for scripts/lib/toolprune.mjs: the proposal of tools a project never uses, the deny rules written to
 * .claude/settings.local.json, the quiet window before SessionStart writes them, and the refusals.
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'fs';
import { execFileSync, spawn } from 'child_process';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath, URL } from 'url';
import { once } from 'events';

import {
  TOOLPRUNE_CANDIDATES,
  TOOLPRUNE_MCP_PREFIX,
  TOOLPRUNE_NEVER_PRUNED,
  applyTools,
  proposeTools,
  quietCheck,
  applyToolPruneAtSessionStart,
  restoreTools,
  toolPruneMode,
  toolPruneRecordPath,
  toolPruneProjectKey,
  toolPruneRestoreDirs,
  toolPruneThresholds,
} from '../../scripts/lib/toolprune.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { buildAllTools } from '../mcp/tool-registry.js';

const LSP_CODE_ACTIONS = `${TOOLPRUNE_MCP_PREFIX}lsp_code_actions`;
const LSP_RENAME = `${TOOLPRUNE_MCP_PREFIX}lsp_rename`;
const NOW = 1_800_000_000;
const POST_TOOL_VERIFIER = fileURLToPath(new URL('../../scripts/post-tool-verifier.mjs', import.meta.url));

// A git repository with a subdirectory, both under a real path (the tmp directory may be a link).
function repoWithSubdirectory() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'toolprune-root-')));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'sub'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  return { root, repo: realpathSync(repo), sub: join(realpathSync(repo), 'sub') };
}

describe('tool pruning: one project key, the rules in the session directory', () => {
  const APPLY = { OMC_TOOLPRUNE: 'apply' };

  it('SessionStart in a subdirectory reads the sessions of the repository and writes the rules to that subdirectory', () => {
    const { root, repo, sub } = repoWithSubdirectory();
    try {
      const statsFile = join(root, 'stats.json');
      // Six quiet sessions of the repository (updated more than the quiet window ago), none of which used NotebookEdit.
      const sessions = [1, 2, 3, 4, 5, 6].map((n) => session(repo, usageExcept(['NotebookEdit', LSP_CODE_ACTIONS]), 7200 + n));
      writeFileSync(statsFile, JSON.stringify(statsOf(sessions)));

      const notice = applyToolPruneAtSessionStart(sub, { env: APPLY, statsFile, nowSec: NOW });

      expect(notice).not.toBeNull();
      expect(existsSync(toolPruneRecordPath(sub))).toBe(true);
      expect(existsSync(join(repo, '.claude'))).toBe(false);
      expect(JSON.parse(readFileSync(join(sub, '.claude', 'settings.local.json'), 'utf8')).permissions.deny).toContain('NotebookEdit');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('restore finds the rules in the session directory and in the project root that earlier versions wrote to', () => {
    const { root, repo, sub } = repoWithSubdirectory();
    try {
      expect(applyTools(sub, ['NotebookEdit']).ok).toBe(true);
      expect(applyTools(repo, [LSP_CODE_ACTIONS]).ok).toBe(true);

      expect(restoreTools(toolPruneRestoreDirs(sub, {}))).toEqual({ ok: true, removed: ['NotebookEdit', LSP_CODE_ACTIONS], unrecorded: [], legacy: [] });
      expect(JSON.parse(readFileSync(join(sub, '.claude', 'settings.local.json'), 'utf8')).permissions.deny).toEqual([]);
      expect(JSON.parse(readFileSync(join(repo, '.claude', 'settings.local.json'), 'utf8')).permissions.deny).toEqual([]);
      expect(existsSync(toolPruneRecordPath(sub))).toBe(false);
      expect(existsSync(toolPruneRecordPath(repo))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes the rules to the repository the session runs in, not to a workspace root above it', () => {
    withTempDir((dir) => {
      const workspace = realpathSync(dir);
      writeFileSync(join(workspace, '.omc-workspace'), '');
      const repo = join(workspace, 'repo');
      mkdirSync(repo);
      const statsFile = join(workspace, 'stats.json');
      // The statistics are keyed by the workspace root, as the PostToolUse verifier keys them.
      writeFileSync(statsFile, JSON.stringify(statsOf([1, 2, 3, 4, 5, 6].map((n) => session(workspace, usageExcept(['NotebookEdit', LSP_CODE_ACTIONS]), n * 100 + 3600)))));

      const notice = applyToolPruneAtSessionStart(repo, { env: { ...APPLY, CLAUDE_PROJECT_DIR: repo }, statsFile, nowSec: NOW });

      expect(notice).not.toBeNull();
      expect(JSON.parse(readFileSync(join(repo, '.claude', 'settings.local.json'), 'utf8')).permissions.deny).toEqual(['NotebookEdit', LSP_CODE_ACTIONS]);
      expect(existsSync(join(workspace, '.claude'))).toBe(false);
      expect(existsSync(toolPruneRecordPath(repo))).toBe(true);
    });
  });

  it('the PostToolUse verifier records the repository root as the project of a session run from a subdirectory', () => {
    const { root, repo, sub } = repoWithSubdirectory();
    try {
      const configDir = join(root, 'claude');
      mkdirSync(configDir, { recursive: true });
      execFileSync(process.execPath, [POST_TOOL_VERIFIER], {
        input: JSON.stringify({
          hook_event_name: 'PostToolUse',
          cwd: sub,
          session_id: 'project-key-session',
          tool_name: 'Read',
          tool_input: { file_path: join(sub, 'notes.txt') },
          tool_response: {},
        }),
        env: {
          ...process.env,
          HOME: root,
          CLAUDE_CONFIG_DIR: configDir,
          OMC_TOOLPRUNE: 'propose',
          OMC_QUIET: '1',
          OMC_STATE_DIR: '',
          CLAUDE_PLUGIN_ROOT: '',
          CLAUDE_PROJECT_DIR: '',
          CLAUDE_PID: '',
          DISABLE_OMC: '',
          OMC_SKIP_HOOKS: '',
        },
        encoding: 'utf8',
      });
      const stats = JSON.parse(readFileSync(join(configDir, '.session-stats.json'), 'utf8'));
      expect(stats.sessions['project-key-session'].project).toBe(repo);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('outside a git repository the state stays in the project directory', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'toolprune-plain-')));
    try {
      const statsFile = join(dir, 'stats.json');
      const project = join(dir, 'project');
      mkdirSync(project, { recursive: true });
      const sessions = [1, 2, 3, 4, 5, 6].map((n) => session(project, usageExcept(['NotebookEdit', LSP_CODE_ACTIONS]), 7200 + n));
      writeFileSync(statsFile, JSON.stringify(statsOf(sessions)));

      expect(applyToolPruneAtSessionStart(project, { env: APPLY, statsFile, nowSec: NOW })).not.toBeNull();
      expect(existsSync(toolPruneRecordPath(project))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function withTempDir(fn) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'toolprune-test-')));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A session of `project` with the given tool counts; `updatedAgo` seconds before NOW.
function session(project, counts, updatedAgo = 3600) {
  const tool_counts = { ...counts };
  return {
    project,
    tool_counts,
    last_tool: Object.keys(tool_counts)[0] ?? '',
    total_calls: Object.values(tool_counts).reduce((sum, n) => sum + n, 0),
    started_at: NOW - updatedAgo,
    updated_at: NOW - updatedAgo,
  };
}

// Every candidate except the two named ones is used, so only the named ones are unused.
function usageExcept(excluded) {
  const counts = { Read: 20 };
  for (const tool of TOOLPRUNE_CANDIDATES) {
    if (!excluded.includes(tool)) counts[tool] = 1;
  }
  return counts;
}

function statsOf(sessionList) {
  return { sessions: Object.fromEntries(sessionList.map((s, i) => [`s${i}`, s])) };
}

describe('toolPruneMode and thresholds', () => {
  it('is off unless OMC_TOOLPRUNE names propose or apply', () => {
    expect(toolPruneMode({})).toBe('off');
    expect(toolPruneMode({ OMC_TOOLPRUNE: 'propose' })).toBe('propose');
    expect(toolPruneMode({ OMC_TOOLPRUNE: 'apply' })).toBe('apply');
    expect(toolPruneMode({ OMC_TOOLPRUNE: 'yes' })).toBe('off');
  });

  it('uses the source defaults and falls back to them for values that are not positive integers', () => {
    expect(toolPruneThresholds({})).toEqual({ sessions: 5, minCalls: 20, quietMinutes: 60 });
    expect(
      toolPruneThresholds({ OMC_TOOLPRUNE_SESSIONS: '3', OMC_TOOLPRUNE_MIN_CALLS: '10', OMC_TOOLPRUNE_QUIET_MINUTES: '5' }),
    ).toEqual({ sessions: 3, minCalls: 10, quietMinutes: 5 });
    expect(toolPruneThresholds({ OMC_TOOLPRUNE_SESSIONS: '0', OMC_TOOLPRUNE_MIN_CALLS: 'many' })).toEqual({
      sessions: 5,
      minCalls: 20,
      quietMinutes: 60,
    });
  });
});

describe('candidates', () => {
  it('are NotebookEdit and the MCP tools of the registry that are not never-pruned; the registry tools are split between the two lists', () => {
    const registryMcp = buildAllTools({ OMC_TASK_LIST: '1' })
      .map((tool) => tool.name)
      .filter((name) => name !== 'task_list')
      .map((name) => `${TOOLPRUNE_MCP_PREFIX}${name}`)
      .sort();
    const mcpCandidates = TOOLPRUNE_CANDIDATES.filter((name) => name.startsWith(TOOLPRUNE_MCP_PREFIX));
    const mcpNeverPruned = TOOLPRUNE_NEVER_PRUNED.filter(
      (name) => name.startsWith(TOOLPRUNE_MCP_PREFIX) && name !== `${TOOLPRUNE_MCP_PREFIX}task_list`,
    );
    expect([...mcpCandidates, ...mcpNeverPruned].sort()).toEqual(registryMcp);
    expect(TOOLPRUNE_CANDIDATES.filter((name) => !name.startsWith(TOOLPRUNE_MCP_PREFIX))).toEqual(['NotebookEdit']);
  });

  it('never include the tools that are never pruned', () => {
    for (const name of ['Read', 'Edit', 'Write', 'Bash', 'Grep', 'Glob', 'Agent', 'Task', 'AskUserQuestion', 'TodoWrite']) {
      expect(TOOLPRUNE_CANDIDATES).not.toContain(name);
    }
    expect(TOOLPRUNE_CANDIDATES).not.toContain(`${TOOLPRUNE_MCP_PREFIX}task_list`);
  });
});

describe('proposeTools', () => {
  it('proposes the candidates unused in the last five sessions of the project that have at least twenty calls each', () => {
    const project = '/work/p';
    const counts = usageExcept(['NotebookEdit', LSP_CODE_ACTIONS]);
    const stats = statsOf(
      [1, 2, 3, 4, 5, 6].map((n) => session(project, { ...counts, Read: 30 }, n * 100)),
    );
    expect(proposeTools(stats, project, { sessions: 5, minCalls: 20 })).toEqual(['NotebookEdit', LSP_CODE_ACTIONS]);
  });

  it('reads only the five newest sessions: a use in the sixth, oldest one does not withdraw a candidate', () => {
    const project = '/work/p';
    const counts = usageExcept(['NotebookEdit', LSP_CODE_ACTIONS]);
    // The third argument is the age in seconds: 600 is the oldest of the six sessions.
    const stats = statsOf([
      session(project, { ...counts, NotebookEdit: 1, Read: 30 }, 600),
      ...[1, 2, 3, 4, 5].map((n) => session(project, { ...counts, Read: 30 }, n * 100)),
    ]);
    expect(proposeTools(stats, project, { sessions: 5, minCalls: 20 })).toEqual(['NotebookEdit', LSP_CODE_ACTIONS]);
  });

  it('withdraws a candidate that one of the five newest sessions used', () => {
    const project = '/work/p';
    const counts = usageExcept(['NotebookEdit', LSP_CODE_ACTIONS]);
    // Age 100 seconds: the newest of the six sessions.
    const stats = statsOf([
      session(project, { ...counts, NotebookEdit: 1, Read: 30 }, 100),
      ...[2, 3, 4, 5, 6].map((n) => session(project, { ...counts, Read: 30 }, n * 100)),
    ]);
    expect(proposeTools(stats, project, { sessions: 5, minCalls: 20 })).toEqual([LSP_CODE_ACTIONS]);
  });

  it('counts a tool used in a newer session with too few calls to qualify, so that use is not proposed for pruning', () => {
    const project = '/work/p';
    const stats = statsOf([
      session(project, { NotebookEdit: 1 }, 100),
      ...[1, 2, 3, 4, 5].map((n) => session(project, usageExcept(['NotebookEdit']), (n + 1) * 1000)),
    ]);
    expect(proposeTools(stats, project, { sessions: 5, minCalls: 20 })).not.toContain('NotebookEdit');
  });

  it('proposes nothing with four qualifying sessions', () => {
    const project = '/work/p';
    const stats = statsOf([1, 2, 3, 4].map((n) => session(project, usageExcept([]), n * 100)));
    expect(proposeTools(stats, project, { sessions: 5, minCalls: 20 })).toEqual([]);
  });

  it('does not count sessions of another project or sessions below the call threshold', () => {
    const project = '/work/p';
    // The four project sessions leave NotebookEdit unused. A fifth session counted by mistake (another project, or Read:5
    // below the threshold) uses no NotebookEdit, so it would make NotebookEdit proposable.
    const stats = statsOf([
      ...[1, 2, 3, 4].map((n) => session(project, usageExcept(['NotebookEdit']), n * 100)),
      session('/work/other', { Read: 20 }),
      session(project, { Read: 5 }, 900),
    ]);
    expect(proposeTools(stats, project, { sessions: 5, minCalls: 20 })).toEqual([]);
  });

  it('counts a session of exactly minCalls calls as qualifying', () => {
    const project = '/work/p';
    const stats = statsOf([
      ...[1, 2, 3, 4].map((n) => session(project, usageExcept(['NotebookEdit']), n * 100)),
      session(project, { Read: 20 }, 500),
    ]);
    expect(proposeTools(stats, project, { sessions: 5, minCalls: 20 })).toEqual(['NotebookEdit']);
  });

  it('never lists Bash, and reads the thresholds it is given', () => {
    const project = '/work/p';
    const stats = statsOf([1, 2, 3].map((n) => session(project, { Read: 10 }, n * 100)));
    const proposal = proposeTools(stats, project, { sessions: 3, minCalls: 10 });
    expect(proposal).not.toContain('Bash');
    expect(proposal).toContain('NotebookEdit');
  });

  it('never proposes the state, notepad, project-memory or skill-loader tools that modes and skills call', () => {
    const project = '/work/p';
    const stats = statsOf([1, 2, 3, 4, 5].map((n) => session(project, { Read: 30, Edit: 5 }, n * 100)));
    const proposal = proposeTools(stats, project, { sessions: 5, minCalls: 20 });
    expect(proposal.filter((name) => /(^|__)(state_|notepad_|project_memory_|list_omc_skills|load_omc_skills_)/.test(name))).toEqual([]);
  });

  it('proposes no tool that the skills, agents, commands or AGENTS.md name, because the guidance tells the model to call it', () => {
    const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const sources = [join(repo, 'AGENTS.md'), ...filesUnder(join(repo, 'skills')), ...filesUnder(join(repo, 'agents')), ...filesUnder(join(repo, 'commands'))];
    const guidance = sources.map((file) => withoutDisallowedToolsLine(readFileSync(file, 'utf8'))).join('\n');
    expect(namedCandidates(guidance)).toEqual([]);
  });

  it('still detects a candidate named in a skill description or body, and skips only the frontmatter disallowed-tools line', () => {
    const named = (text) => namedCandidates(withoutDisallowedToolsLine(text));
    expect(named('---\ndescription: uses NotebookEdit\ndisallowed-tools: NotebookEdit\n---\n\nBody.\n')).toEqual(['NotebookEdit']);
    expect(named('---\ndescription: x\ndisallowed-tools: NotebookEdit\n---\n\nRun NotebookEdit.\n')).toEqual(['NotebookEdit']);
    expect(named('---\ndescription: x\ndisallowed-tools: NotebookEdit\n---\n\nBody.\n')).toEqual([]);
  });

  it('counts a call made under the mcp__t__ name as a use of the plugin name', () => {
    const project = '/work/p';
    const counts = { Read: 30, mcp__t__lsp_code_actions: 1 };
    const stats = statsOf([1, 2, 3, 4, 5].map((n) => session(project, counts, n * 100)));
    const proposal = proposeTools(stats, project, { sessions: 5, minCalls: 20 });
    expect(proposal).not.toContain(LSP_CODE_ACTIONS);
    expect(proposal).toContain('NotebookEdit');
  });
});

it('never proposes python_repl or lsp_goto_definition, which the scientist and critic agents name', () => {
  const python = `${TOOLPRUNE_MCP_PREFIX}python_repl`;
  expect(TOOLPRUNE_CANDIDATES).not.toContain(python);
  expect(TOOLPRUNE_CANDIDATES).not.toContain(`${TOOLPRUNE_MCP_PREFIX}lsp_goto_definition`);
  expect(TOOLPRUNE_NEVER_PRUNED).toContain(python);
});

it('never proposes lsp_rename, which the refactor skill previews with', () => {
  const rename = `${TOOLPRUNE_MCP_PREFIX}lsp_rename`;
  expect(TOOLPRUNE_CANDIDATES).not.toContain(rename);
  expect(TOOLPRUNE_NEVER_PRUNED).toContain(rename);
});

// The frontmatter `disallowed-tools:` line forbids a tool; it does not ask the model to call it.
function withoutDisallowedToolsLine(text) {
  return text.replace(/^(---\n[\s\S]*?\n---\n)/, (block) => block.replace(/^disallowed-tools:.*\n/m, ''));
}

function namedCandidates(guidance) {
  return TOOLPRUNE_CANDIDATES
    .map((name) => name.replace(TOOLPRUNE_MCP_PREFIX, ''))
    .filter((bare) => new RegExp(`(?<![A-Za-z0-9])${bare}(?![A-Za-z0-9_])`).test(guidance));
}

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

describe('quietCheck', () => {
  it('refuses while a session of the project was updated less than the quiet window ago, and names the minutes', () => {
    const project = '/work/p';
    const stats = statsOf([session(project, { Read: 1 }, 600)]);
    const result = quietCheck(stats, project, { quietMinutes: 60, nowSec: NOW });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('10 minutes ago');
    expect(result.message).toContain('60 minutes');
  });

  it('allows the write once every session of the project is older than the window', () => {
    const project = '/work/p';
    const stats = statsOf([session(project, { Read: 1 }, 3600), session('/work/other', { Read: 1 }, 60)]);
    expect(quietCheck(stats, project, { quietMinutes: 60, nowSec: NOW })).toEqual({ ok: true });
  });
});

describe('applyToolPruneAtSessionStart', () => {
  const APPLY = { OMC_TOOLPRUNE: 'apply' };
  // Six sessions of the repository, all more than an hour old, that use every candidate except the two named ones.
  const quietStats = (repo) =>
    statsOf([1, 2, 3, 4, 5, 6].map((n) => session(repo, usageExcept(['NotebookEdit', LSP_CODE_ACTIONS]), n * 100 + 3600)));

  it('writes nothing and returns nothing unless the mode is apply', () => {
    withTempDir((repo) => {
      const statsFile = join(repo, 'stats.json');
      writeFileSync(statsFile, JSON.stringify(quietStats(repo)));
      expect(applyToolPruneAtSessionStart(repo, { env: { OMC_TOOLPRUNE: 'propose' }, statsFile, nowSec: NOW })).toBeNull();
      expect(applyToolPruneAtSessionStart(repo, { env: {}, statsFile, nowSec: NOW })).toBeNull();
      expect(existsSync(join(repo, '.claude'))).toBe(false);
    });
  });

  it('writes the proposal in mode apply after the quiet window and returns a one-line notice', () => {
    withTempDir((repo) => {
      const statsFile = join(repo, 'stats.json');
      writeFileSync(statsFile, JSON.stringify(quietStats(repo)));
      const notice = applyToolPruneAtSessionStart(repo, { env: APPLY, statsFile, nowSec: NOW });
      expect(notice).toContain('removed 2 unused tool(s)');
      expect(notice).toContain('omc toolprune restore');
      expect(notice).toContain('unsetting OMC_TOOLPRUNE');
      expect(notice.length).toBeLessThan(200);
      const settings = JSON.parse(readFileSync(join(repo, '.claude', 'settings.local.json'), 'utf8'));
      expect(settings.permissions.deny).toEqual(['NotebookEdit', LSP_CODE_ACTIONS]);
      // The same proposal again changes nothing and returns nothing.
      expect(applyToolPruneAtSessionStart(repo, { env: APPLY, statsFile, nowSec: NOW })).toBeNull();
    });
  });

  it('stays silent and writes nothing while a session of the project was active within the window', () => {
    withTempDir((repo) => {
      const statsFile = join(repo, 'stats.json');
      const active = quietStats(repo);
      active.sessions.recent = session(repo, { Read: 1 }, 600);
      writeFileSync(statsFile, JSON.stringify(active));
      expect(applyToolPruneAtSessionStart(repo, { env: APPLY, statsFile, nowSec: NOW })).toBeNull();
      expect(existsSync(join(repo, '.claude'))).toBe(false);
    });
  });

  it('keys the quiet check by CLAUDE_PROJECT_DIR when the call comes from a subdirectory: a live session of the project blocks the write', () => {
    withTempDir((repo) => {
      const sub = join(repo, 'src');
      const statsFile = join(repo, 'stats.json');
      // The quiet sessions were recorded under the subdirectory; the live one under the project root.
      const stats = statsOf([1, 2, 3, 4, 5, 6].map((n) => session(sub, usageExcept(['NotebookEdit', LSP_CODE_ACTIONS]), n * 100 + 3600)));
      stats.sessions.live = session(repo, { Read: 1 }, 600);
      writeFileSync(statsFile, JSON.stringify(stats));
      expect(applyToolPruneAtSessionStart(sub, { env: { ...APPLY, CLAUDE_PROJECT_DIR: repo }, statsFile, nowSec: NOW })).toBeNull();
      expect(existsSync(join(sub, '.claude'))).toBe(false);
      expect(existsSync(join(repo, '.claude'))).toBe(false);
    });
  });
});

describe('toolPruneProjectKey', () => {
  it('names the project by CLAUDE_PROJECT_DIR, not by the directory of a call', () => {
    expect(toolPruneProjectKey('/p/src', { CLAUDE_PROJECT_DIR: '/p' })).toBe('/p');
    expect(toolPruneProjectKey('/p/src', {})).toBe('/p/src');
  });

  it.skipIf(process.platform !== 'linux')('names the project by the working directory of CLAUDE_PID when CLAUDE_PROJECT_DIR is unset', async () => {
    // Claude Code exports CLAUDE_PID to the Bash tool but not CLAUDE_PROJECT_DIR; a `cd` moves the shell, not the session process.
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'toolprune-pid-')));
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { cwd: repo, stdio: 'ignore' });
    try {
      await once(child, 'spawn');
      expect(toolPruneProjectKey(join(repo, 'src'), { CLAUDE_PID: String(child.pid) })).toBe(repo);
      expect(toolPruneProjectKey(join(repo, 'src'), { CLAUDE_PID: String(child.pid), CLAUDE_PROJECT_DIR: '/p' })).toBe('/p');
      expect(toolPruneProjectKey(join(repo, 'src'), { CLAUDE_PID: 'abc' })).toBe(join(repo, 'src'));
    } finally {
      child.kill();
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// Runs fn with OMC_STATE_DIR set to stateDir (null: unset), then restores the variable.
async function withStateDir(stateDir, fn) {
  const previous = process.env.OMC_STATE_DIR;
  if (stateDir === null) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = stateDir;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previous;
  }
}

async function withTempBase(fn) {
  const base = mkdtempSync(join(tmpdir(), 'toolprune-location-'));
  try {
    return await fn(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

describe('the ownership record location', () => {
  it('two projects outside git keep separate records, also with OMC_STATE_DIR set', async () => {
    await withTempBase((base) => withStateDir(join(base, 'state'), () => {
      const one = join(base, 'one');
      const two = join(base, 'two');
      mkdirSync(one);
      mkdirSync(two);
      expect(applyTools(one, ['NotebookEdit']).ok).toBe(true);
      expect(applyTools(two, [LSP_CODE_ACTIONS]).ok).toBe(true);
      expect(dirname(toolPruneRecordPath(one))).toBe(join(one, '.omc', 'state', 'toolprune'));
      expect(existsSync(toolPruneRecordPath(one))).toBe(true);
      expect(existsSync(toolPruneRecordPath(two))).toBe(true);

      expect(restoreTools([one])).toMatchObject({ ok: true, removed: ['NotebookEdit'] });
      const twoSettings = JSON.parse(readFileSync(join(two, '.claude', 'settings.local.json'), 'utf8'));
      expect(twoSettings.permissions.deny).toEqual([LSP_CODE_ACTIONS]);
      expect(restoreTools([two])).toMatchObject({ ok: true, removed: [LSP_CODE_ACTIONS] });
    }));
  });

  it('a project inside git keeps its record under the anchored state root, not in the project tree', async () => {
    await withTempBase((base) => withStateDir(join(base, 'state'), async () => {
      const project = join(base, 'app');
      mkdirSync(project);
      execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
      expect(applyTools(project, ['NotebookEdit']).ok).toBe(true);

      const record = toolPruneRecordPath(project);
      expect(dirname(record)).toBe(join(await resolveOmcStateRoot(project), 'state', 'toolprune'));
      expect(existsSync(record)).toBe(true);
      expect(existsSync(join(project, '.omc'))).toBe(false);
      expect(restoreTools([project])).toMatchObject({ ok: true, removed: ['NotebookEdit'] });
      expect(existsSync(record)).toBe(false);
    }));
  });
});

describe('one record per project under a shared anchored root', () => {
  // Two projects under one anchored root. The second is restored: its own rule goes, the user's entry with the same name stays,
  // and the first project still has its rule, so restoring it removes that rule.
  async function assertRecordsStayApart(one, two) {
    mkdirSync(join(two, '.claude'), { recursive: true });
    writeFileSync(join(two, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: ['NotebookEdit'] } }));
    expect(applyTools(one, ['NotebookEdit'])).toMatchObject({ ok: true, added: ['NotebookEdit'] });
    expect(applyTools(two, [LSP_CODE_ACTIONS])).toMatchObject({ ok: true, added: [LSP_CODE_ACTIONS] });
    // Both records sit under the anchored root, in two files: one per project.
    expect(dirname(toolPruneRecordPath(one))).toBe(join(await resolveOmcStateRoot(one), 'state', 'toolprune'));
    expect(toolPruneRecordPath(two)).not.toBe(toolPruneRecordPath(one));

    expect(restoreTools([two])).toMatchObject({ ok: true, removed: [LSP_CODE_ACTIONS] });
    expect(JSON.parse(readFileSync(join(two, '.claude', 'settings.local.json'), 'utf8')).permissions.deny).toEqual(['NotebookEdit']);
    expect(restoreTools([one])).toMatchObject({ ok: true, removed: ['NotebookEdit'] });
    expect(JSON.parse(readFileSync(join(one, '.claude', 'settings.local.json'), 'utf8')).permissions.deny).toEqual([]);
  }

  it('two projects in one git repository, without OMC_STATE_DIR', async () => {
    await withTempBase((base) => withStateDir(null, async () => {
      const repo = join(base, 'repo');
      mkdirSync(repo);
      execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
      const one = join(repo, 'one');
      const two = join(repo, 'two');
      mkdirSync(one);
      mkdirSync(two);
      await assertRecordsStayApart(one, two);
    }));
  });

  it('two projects in one git repository, with OMC_STATE_DIR set', async () => {
    await withTempBase((base) => withStateDir(join(base, 'state'), async () => {
      const repo = join(base, 'repo');
      mkdirSync(repo);
      execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });
      const one = join(repo, 'one');
      const two = join(repo, 'two');
      mkdirSync(one);
      mkdirSync(two);
      await assertRecordsStayApart(one, two);
    }));
  });

  it('two projects in one .omc-workspace, with OMC_STATE_DIR set', async () => {
    await withTempBase((base) => withStateDir(join(base, 'state'), async () => {
      const workspace = join(base, 'workspace');
      mkdirSync(workspace);
      writeFileSync(join(workspace, '.omc-workspace'), '');
      const one = join(workspace, 'one');
      const two = join(workspace, 'two');
      mkdirSync(one);
      mkdirSync(two);
      await assertRecordsStayApart(one, two);
    }));
  });
});

import { chmodSync } from 'node:fs';

describe('two SessionStart writes and restore over the directories', () => {
  const APPLY = { OMC_TOOLPRUNE: 'apply' };
  const NOTEBOOK_EDIT = 'NotebookEdit';
  const SHARED_MEMORY_READ = `${TOOLPRUNE_MCP_PREFIX}shared_memory_read`;

  it('two starts add their rules to one record, restore removes both sets, and the older project file stays unchanged', () => {
    withTempDir((dir) => {
      const project = realpathSync(dir);
      const statsFile = join(dir, 'stats.json');
      const olderPath = join(project, '.omc', 'state', 'toolprune.json');
      mkdirSync(join(project, '.omc', 'state'), { recursive: true });
      writeFileSync(olderPath, JSON.stringify({ tools: [LSP_RENAME] }));
      const olderBefore = readFileSync(olderPath, 'utf8');
      const key = toolPruneProjectKey(project, APPLY);
      // First start: every candidate but NotebookEdit and lsp_code_actions is used, so those two are proposed.
      writeFileSync(statsFile, JSON.stringify(statsOf([1, 2, 3, 4, 5].map((n) => session(key, usageExcept([NOTEBOOK_EDIT, LSP_CODE_ACTIONS]), 7200 + n * 100)))));
      expect(applyToolPruneAtSessionStart(project, { env: APPLY, statsFile, nowSec: NOW })).toContain('removed 2 unused tool(s)');
      // Second start: every candidate but shared_memory_read is used, so only that one is proposed.
      writeFileSync(statsFile, JSON.stringify(statsOf([1, 2, 3, 4, 5].map((n) => session(key, usageExcept([SHARED_MEMORY_READ]), 7200 + n * 100)))));
      expect(applyToolPruneAtSessionStart(project, { env: APPLY, statsFile, nowSec: NOW })).toContain('removed 1 unused tool(s)');

      const settingsPath = join(project, '.claude', 'settings.local.json');
      expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny).toEqual([NOTEBOOK_EDIT, LSP_CODE_ACTIONS, SHARED_MEMORY_READ]);
      expect(JSON.parse(readFileSync(toolPruneRecordPath(project), 'utf8')).tools).toEqual([NOTEBOOK_EDIT, LSP_CODE_ACTIONS, SHARED_MEMORY_READ]);
      expect(readFileSync(olderPath, 'utf8')).toBe(olderBefore);

      expect(restoreTools(toolPruneRestoreDirs(project, {}))).toEqual({
        ok: true,
        removed: [NOTEBOOK_EDIT, LSP_CODE_ACTIONS, SHARED_MEMORY_READ],
        unrecorded: [],
        legacy: [],
      });
      expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny).toEqual([]);
      expect(existsSync(toolPruneRecordPath(project))).toBe(false);
      expect(readFileSync(olderPath, 'utf8')).toBe(olderBefore);
    });
  });

  it('names a rule once when two directories both record it', () => {
    withTempDir((first) => withTempDir((second) => {
      expect(applyTools(first, [NOTEBOOK_EDIT])).toEqual({ ok: true, added: [NOTEBOOK_EDIT] });
      expect(applyTools(second, [NOTEBOOK_EDIT])).toEqual({ ok: true, added: [NOTEBOOK_EDIT] });
      expect(restoreTools([first, second])).toEqual({ ok: true, removed: [NOTEBOOK_EDIT], unrecorded: [], legacy: [] });
    }));
  });

  it('names a rule once when two directories both deny it without a record', () => {
    withTempDir((first) => withTempDir((second) => {
      for (const dir of [first, second]) {
        mkdirSync(join(dir, '.claude'), { recursive: true });
        writeFileSync(join(dir, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: [LSP_RENAME] } }));
      }
      expect(restoreTools([first, second])).toEqual({ ok: true, removed: [], unrecorded: [LSP_RENAME], legacy: [] });
    }));
  });
});

describe('applyTools and restoreTools', () => {
  it.skipIf(process.getuid?.() === 0)('puts the ownership file back when the settings cannot be written', () => {
    withTempDir((repo) => {
      mkdirSync(join(repo, '.claude'), { recursive: true });
      const settingsPath = join(repo, '.claude', 'settings.local.json');
      writeFileSync(settingsPath, '{"model":"opus"}\n');
      chmodSync(join(repo, '.claude'), 0o555);
      try {
        expect(applyTools(repo, ['WebSearch']).ok).toBe(false);
      } finally {
        chmodSync(join(repo, '.claude'), 0o755);
      }
      writeFileSync(settingsPath, JSON.stringify({ model: 'opus', permissions: { deny: ['WebSearch'] } }));

      restoreTools([repo]);

      expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny).toEqual(['WebSearch']);
    });
  });

  it('adds the deny rules next to the user entries and restores only the rules it added', () => {
    withTempDir((repo) => {
      mkdirSync(join(repo, '.claude'), { recursive: true });
      const settingsPath = join(repo, '.claude', 'settings.local.json');
      writeFileSync(
        settingsPath,
        JSON.stringify({ model: 'opus', permissions: { deny: ['Bash(rm -rf *)', 'WebFetch'] } }, null, 2),
      );

      const applied = applyTools(repo, ['WebFetch', 'NotebookEdit', LSP_CODE_ACTIONS]);
      expect(applied).toMatchObject({ ok: true, added: ['NotebookEdit', LSP_CODE_ACTIONS] });
      const afterApply = JSON.parse(readFileSync(settingsPath, 'utf8'));
      expect(afterApply.model).toBe('opus');
      expect(afterApply.permissions.deny).toEqual(['Bash(rm -rf *)', 'WebFetch', 'NotebookEdit', LSP_CODE_ACTIONS]);
      const state = JSON.parse(readFileSync(toolPruneRecordPath(repo), 'utf8'));
      expect(state.tools).toEqual(['NotebookEdit', LSP_CODE_ACTIONS]);

      expect(restoreTools([repo])).toMatchObject({ ok: true, removed: ['NotebookEdit', LSP_CODE_ACTIONS] });
      const afterRestore = JSON.parse(readFileSync(settingsPath, 'utf8'));
      expect(afterRestore.permissions.deny).toEqual(['Bash(rm -rf *)', 'WebFetch']);
      expect(afterRestore.model).toBe('opus');
      expect(existsSync(toolPruneRecordPath(repo))).toBe(false);
    });
  });

  it('creates the settings file when the repository has none', () => {
    withTempDir((repo) => {
      expect(applyTools(repo, ['NotebookEdit']).ok).toBe(true);
      const settings = JSON.parse(readFileSync(join(repo, '.claude', 'settings.local.json'), 'utf8'));
      expect(settings.permissions.deny).toEqual(['NotebookEdit']);
    });
  });

  it('refuses a settings file that is not valid JSON and leaves it byte for byte unchanged', () => {
    withTempDir((repo) => {
      mkdirSync(join(repo, '.claude'), { recursive: true });
      const settingsPath = join(repo, '.claude', 'settings.local.json');
      const broken = '{ "permissions": { "deny": [ ';
      writeFileSync(settingsPath, broken);
      const result = applyTools(repo, ['NotebookEdit']);
      expect(result.ok).toBe(false);
      expect(result.message).toContain('settings.local.json');
      expect(readFileSync(settingsPath, 'utf8')).toBe(broken);
      expect(existsSync(toolPruneRecordPath(repo))).toBe(false);
    });
  });

  it('restore keeps the rules it already removed when a later directory refuses, and names that directory', () => {
    withTempDir((first) => withTempDir((second) => {
      applyTools(first, ['NotebookEdit']);
      applyTools(second, [LSP_CODE_ACTIONS]);
      writeFileSync(join(second, '.claude', 'settings.local.json'), '{ "permissions": ');
      const result = restoreTools([first, second]);
      expect(result).toMatchObject({ ok: false, removed: ['NotebookEdit'] });
      expect(result.message).toContain(second);
    }));
  });

  it('writes no deny rule when the ownership file cannot be written', () => {
    withTempDir((repo) => {
      // .omc/state is a file, so the ownership file has no directory to be written into.
      mkdirSync(join(repo, '.omc'), { recursive: true });
      writeFileSync(join(repo, '.omc', 'state'), 'not a directory');
      expect(applyTools(repo, ['NotebookEdit']).ok).toBe(false);
      expect(existsSync(join(repo, '.claude', 'settings.local.json'))).toBe(false);
    });
  });

  it('writes no deny rule when the ownership state cannot be written, so no rule is left unowned', () => {
    withTempDir((repo) => {
      // A file where the state directory belongs makes the state write fail.
      mkdirSync(join(repo, '.omc'), { recursive: true });
      writeFileSync(join(repo, '.omc', 'state'), 'not a directory');
      mkdirSync(join(repo, '.claude'), { recursive: true });
      const settingsPath = join(repo, '.claude', 'settings.local.json');
      const before = '{"permissions":{"deny":["WebFetch"]}}\n';
      writeFileSync(settingsPath, before);

      const result = applyTools(repo, ['NotebookEdit']);
      expect(result.ok).toBe(false);
      expect(readFileSync(settingsPath, 'utf8')).toBe(before);
    });
  });

  // Read-only directories stop the settings write for a non-root user, on POSIX only.
  const canDenyWrites = process.platform !== 'win32' && process.getuid?.() !== 0;
  (canDenyWrites ? it : it.skip)('restores the previous ownership record when the settings cannot be written, so a rule the user adds later is kept', () => {
    withTempDir((repo) => {
      mkdirSync(join(repo, '.claude'), { recursive: true });
      const settingsPath = join(repo, '.claude', 'settings.local.json');
      writeFileSync(settingsPath, '{}\n');
      chmodSync(join(repo, '.claude'), 0o555);
      try {
        expect(applyTools(repo, ['NotebookEdit']).ok).toBe(false);
      } finally {
        chmodSync(join(repo, '.claude'), 0o755);
      }
      writeFileSync(settingsPath, JSON.stringify({ permissions: { deny: ['NotebookEdit'] } }));
      expect(restoreTools([repo])).toEqual({ ok: true, removed: [], unrecorded: ['NotebookEdit'], legacy: [] });
      expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny).toEqual(['NotebookEdit']);
    });
  });

  it('refuses when the record cannot be written, and writes no settings', () => {
    withTempDir((repo) => {
      // A file where the record's state directory belongs: the record cannot be written.
      writeFileSync(join(repo, '.omc'), 'a file where the state directory belongs');
      expect(applyTools(repo, ['NotebookEdit']).ok).toBe(false);
      expect(existsSync(join(repo, '.claude'))).toBe(false);
    });
  });

  it('applies nothing when there is nothing new to add', () => {
    withTempDir((repo) => {
      expect(applyTools(repo, [])).toMatchObject({ ok: true, added: [] });
      expect(existsSync(join(repo, '.claude', 'settings.local.json'))).toBe(false);
    });
  });

  function writeSettings(repo, deny) {
    mkdirSync(join(repo, '.claude'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny } }));
  }

  function readDeny(repo) {
    return JSON.parse(readFileSync(join(repo, '.claude', 'settings.local.json'), 'utf8')).permissions.deny;
  }

  // A file that an older version wrote inside the project. Later versions never read it, so it changes nothing.
  const olderRecordPath = (repo) => join(repo, '.omc', 'state', 'toolprune.json');

  function plantOlderRecord(repo, tools) {
    mkdirSync(dirname(olderRecordPath(repo)), { recursive: true });
    writeFileSync(olderRecordPath(repo), JSON.stringify({ schemaVersion: 1, tools }));
  }

  it('restore keeps a user rule with a candidate name although an older project file lists it', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['WebFetch', 'NotebookEdit']);
      plantOlderRecord(repo, ['NotebookEdit']);

      expect(restoreTools([repo])).toEqual({ ok: true, removed: [], unrecorded: [], legacy: ['NotebookEdit'] });
      expect(readDeny(repo)).toEqual(['WebFetch', 'NotebookEdit']);
      expect(existsSync(olderRecordPath(repo))).toBe(true);
    });
  });

  it('apply keeps a user rule with a candidate name although an older project file lists it', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['WebFetch', 'NotebookEdit']);
      plantOlderRecord(repo, ['NotebookEdit']);

      expect(applyTools(repo, [])).toEqual({ ok: true, added: [] });
      expect(applyTools(repo, [LSP_CODE_ACTIONS])).toEqual({ ok: true, added: [LSP_CODE_ACTIONS] });
      expect(readDeny(repo)).toEqual(['WebFetch', 'NotebookEdit', LSP_CODE_ACTIONS]);
      expect(JSON.parse(readFileSync(toolPruneRecordPath(repo), 'utf8')).tools).toEqual([LSP_CODE_ACTIONS]);
      expect(existsSync(olderRecordPath(repo))).toBe(true);

      expect(restoreTools([repo])).toEqual({ ok: true, removed: [LSP_CODE_ACTIONS], unrecorded: [], legacy: ['NotebookEdit'] });
      expect(readDeny(repo)).toEqual(['WebFetch', 'NotebookEdit']);
      expect(existsSync(olderRecordPath(repo))).toBe(true);
    });
  });

  it('a broken older project file does not block restore of a valid record', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['WebFetch']);
      expect(applyTools(repo, ['NotebookEdit'])).toEqual({ ok: true, added: ['NotebookEdit'] });
      mkdirSync(dirname(olderRecordPath(repo)), { recursive: true });
      writeFileSync(olderRecordPath(repo), '{ "schemaVersion": 1, "tools": [ ');

      expect(restoreTools([repo])).toEqual({ ok: true, removed: ['NotebookEdit'], unrecorded: [], legacy: [] });
      expect(readDeny(repo)).toEqual(['WebFetch']);
      expect(readFileSync(olderRecordPath(repo), 'utf8')).toBe('{ "schemaVersion": 1, "tools": [ ');
    });
  });

  it('restore without a record names the rules an older project file lists that settings still deny, and removes none', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['WebFetch', 'NotebookEdit', LSP_RENAME]);
      plantOlderRecord(repo, ['NotebookEdit', LSP_RENAME]);

      expect(restoreTools([repo])).toEqual({ ok: true, removed: [], unrecorded: [], legacy: ['NotebookEdit', LSP_RENAME] });
      expect(readDeny(repo)).toEqual(['WebFetch', 'NotebookEdit', LSP_RENAME]);
      expect(existsSync(olderRecordPath(repo))).toBe(true);
    });
  });

  it('restore with a record removes only the rules the record names, and names the older file rules it does not name', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['WebFetch']);
      expect(applyTools(repo, [LSP_CODE_ACTIONS])).toEqual({ ok: true, added: [LSP_CODE_ACTIONS] });
      writeSettings(repo, ['WebFetch', LSP_CODE_ACTIONS, 'NotebookEdit']);
      plantOlderRecord(repo, [LSP_CODE_ACTIONS, 'NotebookEdit']);

      expect(restoreTools([repo])).toEqual({ ok: true, removed: [LSP_CODE_ACTIONS], unrecorded: [], legacy: ['NotebookEdit'] });
      expect(readDeny(repo)).toEqual(['WebFetch', 'NotebookEdit']);
      expect(existsSync(olderRecordPath(repo))).toBe(true);
    });
  });

  it('restore neither names nor removes a rule of an older project file that is not a known tool', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['WebFetch', 'mcp__other__tool']);
      plantOlderRecord(repo, ['WebFetch', 'mcp__other__tool', 'Read\u001b[31m']);
      expect(restoreTools([repo])).toEqual({ ok: true, removed: [], unrecorded: [], legacy: [] });
      expect(readDeny(repo)).toEqual(['WebFetch', 'mcp__other__tool']);

      expect(applyTools(repo, ['NotebookEdit'])).toEqual({ ok: true, added: ['NotebookEdit'] });
      plantOlderRecord(repo, ['WebFetch']);
      expect(restoreTools([repo])).toEqual({ ok: true, removed: ['NotebookEdit'], unrecorded: [], legacy: [] });
      expect(readDeny(repo)).toEqual(['WebFetch', 'mcp__other__tool']);
    });
  });

  it('restore without any record names lsp_rename, which an older version offered as a candidate', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['WebFetch', LSP_RENAME]);
      expect(restoreTools([repo])).toEqual({ ok: true, removed: [], unrecorded: [LSP_RENAME], legacy: [] });
      expect(readDeny(repo)).toEqual(['WebFetch', LSP_RENAME]);
    });
  });

  it('restore names a rule that the settings list twice once', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['NotebookEdit', 'NotebookEdit']);
      expect(restoreTools([repo])).toEqual({ ok: true, removed: [], unrecorded: ['NotebookEdit'], legacy: [] });
    });
  });

  it('changes no settings when the ownership record cannot be written', () => {
    withTempDir((repo) => {
      // A file where the state directory should be: the record cannot be written, so the settings must not change either.
      mkdirSync(join(repo, '.omc'), { recursive: true });
      writeFileSync(join(repo, '.omc', 'state'), 'not a directory');
      const result = applyTools(repo, ['NotebookEdit']);
      expect(result.ok).toBe(false);
      expect(existsSync(join(repo, '.claude', 'settings.local.json'))).toBe(false);
    });
  });
});
