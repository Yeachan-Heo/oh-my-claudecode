/* global process */
/**
 * Tests for scripts/lib/toolprune.mjs: the proposal of tools a project never uses, the deny rules written to
 * .claude/settings.local.json, the quiet window before SessionStart writes them, and the refusals.
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';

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
  toolPruneThresholds,
} from '../../scripts/lib/toolprune.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { buildAllTools } from '../mcp/tool-registry.js';

const SESSION_SEARCH = `${TOOLPRUNE_MCP_PREFIX}session_search`;
const NOW = 1_800_000_000;

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'toolprune-test-'));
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
    const counts = usageExcept(['NotebookEdit', SESSION_SEARCH]);
    const stats = statsOf(
      [1, 2, 3, 4, 5, 6].map((n) => session(project, { ...counts, Read: 30 }, n * 100)),
    );
    expect(proposeTools(stats, project, { sessions: 5, minCalls: 20 })).toEqual(['NotebookEdit', SESSION_SEARCH]);
  });

  it('proposes nothing with four qualifying sessions', () => {
    const project = '/work/p';
    const stats = statsOf([1, 2, 3, 4].map((n) => session(project, usageExcept([]), n * 100)));
    expect(proposeTools(stats, project, { sessions: 5, minCalls: 20 })).toEqual([]);
  });

  it('does not count sessions of another project or sessions below the call threshold', () => {
    const project = '/work/p';
    const stats = statsOf([
      ...[1, 2, 3, 4].map((n) => session(project, usageExcept([]), n * 100)),
      session('/work/other', usageExcept(['NotebookEdit'])),
      session(project, { Read: 5 }, 900),
    ]);
    expect(proposeTools(stats, project, { sessions: 5, minCalls: 20 })).toEqual([]);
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
    const guidance = sources.map((file) => readFileSync(file, 'utf8')).join('\n');
    const named = TOOLPRUNE_CANDIDATES
      .map((name) => name.replace(TOOLPRUNE_MCP_PREFIX, ''))
      .filter((bare) => new RegExp(`(?<![A-Za-z0-9])${bare}(?![A-Za-z0-9_])`).test(guidance));
    expect(named).toEqual([]);
  });

  it('counts a call made under the mcp__t__ name as a use of the plugin name', () => {
    const project = '/work/p';
    const counts = { Read: 30, mcp__t__session_search: 1 };
    const stats = statsOf([1, 2, 3, 4, 5].map((n) => session(project, counts, n * 100)));
    const proposal = proposeTools(stats, project, { sessions: 5, minCalls: 20 });
    expect(proposal).not.toContain(SESSION_SEARCH);
    expect(proposal).toContain('NotebookEdit');
  });
});

it('never proposes python_repl or lsp_goto_definition, which the scientist and critic agents name', () => {
  const python = `${TOOLPRUNE_MCP_PREFIX}python_repl`;
  expect(TOOLPRUNE_CANDIDATES).not.toContain(python);
  expect(TOOLPRUNE_CANDIDATES).not.toContain(`${TOOLPRUNE_MCP_PREFIX}lsp_goto_definition`);
  expect(TOOLPRUNE_NEVER_PRUNED).toContain(python);
});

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
    statsOf([1, 2, 3, 4, 5, 6].map((n) => session(repo, usageExcept(['NotebookEdit', SESSION_SEARCH]), n * 100 + 3600)));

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
      expect(settings.permissions.deny).toEqual(['NotebookEdit', SESSION_SEARCH]);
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
      expect(applyTools(two, [SESSION_SEARCH]).ok).toBe(true);
      expect(dirname(toolPruneRecordPath(one))).toBe(join(one, '.omc', 'state', 'toolprune'));
      expect(existsSync(toolPruneRecordPath(one))).toBe(true);
      expect(existsSync(toolPruneRecordPath(two))).toBe(true);

      expect(restoreTools(one)).toMatchObject({ ok: true, removed: ['NotebookEdit'] });
      const twoSettings = JSON.parse(readFileSync(join(two, '.claude', 'settings.local.json'), 'utf8'));
      expect(twoSettings.permissions.deny).toEqual([SESSION_SEARCH]);
      expect(restoreTools(two)).toMatchObject({ ok: true, removed: [SESSION_SEARCH] });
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
      expect(restoreTools(project)).toMatchObject({ ok: true, removed: ['NotebookEdit'] });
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
    expect(applyTools(two, [SESSION_SEARCH])).toMatchObject({ ok: true, added: [SESSION_SEARCH] });
    // Both records sit under the anchored root, in two files: one per project.
    expect(dirname(toolPruneRecordPath(one))).toBe(join(await resolveOmcStateRoot(one), 'state', 'toolprune'));
    expect(toolPruneRecordPath(two)).not.toBe(toolPruneRecordPath(one));

    expect(restoreTools(two)).toMatchObject({ ok: true, removed: [SESSION_SEARCH] });
    expect(JSON.parse(readFileSync(join(two, '.claude', 'settings.local.json'), 'utf8')).permissions.deny).toEqual(['NotebookEdit']);
    expect(restoreTools(one)).toMatchObject({ ok: true, removed: ['NotebookEdit'] });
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

describe('applyTools and restoreTools', () => {
  it('adds the deny rules next to the user entries and restores only the rules it added', () => {
    withTempDir((repo) => {
      mkdirSync(join(repo, '.claude'), { recursive: true });
      const settingsPath = join(repo, '.claude', 'settings.local.json');
      writeFileSync(
        settingsPath,
        JSON.stringify({ model: 'opus', permissions: { deny: ['Bash(rm -rf *)', 'WebFetch'] } }, null, 2),
      );

      const applied = applyTools(repo, ['WebFetch', 'NotebookEdit', SESSION_SEARCH]);
      expect(applied).toMatchObject({ ok: true, added: ['NotebookEdit', SESSION_SEARCH] });
      const afterApply = JSON.parse(readFileSync(settingsPath, 'utf8'));
      expect(afterApply.model).toBe('opus');
      expect(afterApply.permissions.deny).toEqual(['Bash(rm -rf *)', 'WebFetch', 'NotebookEdit', SESSION_SEARCH]);
      const state = JSON.parse(readFileSync(toolPruneRecordPath(repo), 'utf8'));
      expect(state.tools).toEqual(['NotebookEdit', SESSION_SEARCH]);

      expect(restoreTools(repo)).toMatchObject({ ok: true, removed: ['NotebookEdit', SESSION_SEARCH] });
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

  it('applies nothing when there is nothing new to add', () => {
    withTempDir((repo) => {
      expect(applyTools(repo, [])).toMatchObject({ ok: true, added: [] });
      expect(existsSync(join(repo, '.claude', 'settings.local.json'))).toBe(false);
    });
  });
});
