/* global process */
/**
 * Tests for scripts/lib/toolprune.mjs: the proposal of tools a project never uses, the deny rules written to
 * .claude/settings.local.json, the quiet window before SessionStart writes them, and the refusals.
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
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
  toolPruneThresholds,
} from '../../scripts/lib/toolprune.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { buildAllTools } from '../mcp/tool-registry.js';

const LSP_RENAME = `${TOOLPRUNE_MCP_PREFIX}lsp_rename`;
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
    const counts = usageExcept(['NotebookEdit', LSP_RENAME]);
    const stats = statsOf(
      [1, 2, 3, 4, 5, 6].map((n) => session(project, { ...counts, Read: 30 }, n * 100)),
    );
    expect(proposeTools(stats, project, { sessions: 5, minCalls: 20 })).toEqual(['NotebookEdit', LSP_RENAME]);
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
    const counts = { Read: 30, mcp__t__lsp_rename: 1 };
    const stats = statsOf([1, 2, 3, 4, 5].map((n) => session(project, counts, n * 100)));
    const proposal = proposeTools(stats, project, { sessions: 5, minCalls: 20 });
    expect(proposal).not.toContain(LSP_RENAME);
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
    statsOf([1, 2, 3, 4, 5, 6].map((n) => session(repo, usageExcept(['NotebookEdit', LSP_RENAME]), n * 100 + 3600)));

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
      expect(settings.permissions.deny).toEqual(['NotebookEdit', LSP_RENAME]);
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
      const stats = statsOf([1, 2, 3, 4, 5, 6].map((n) => session(sub, usageExcept(['NotebookEdit', LSP_RENAME]), n * 100 + 3600)));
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
      expect(applyTools(two, [LSP_RENAME]).ok).toBe(true);
      expect(dirname(toolPruneRecordPath(one))).toBe(join(one, '.omc', 'state', 'toolprune'));
      expect(existsSync(toolPruneRecordPath(one))).toBe(true);
      expect(existsSync(toolPruneRecordPath(two))).toBe(true);

      expect(restoreTools(one)).toMatchObject({ ok: true, removed: ['NotebookEdit'] });
      const twoSettings = JSON.parse(readFileSync(join(two, '.claude', 'settings.local.json'), 'utf8'));
      expect(twoSettings.permissions.deny).toEqual([LSP_RENAME]);
      expect(restoreTools(two)).toMatchObject({ ok: true, removed: [LSP_RENAME] });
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
    expect(applyTools(two, [LSP_RENAME])).toMatchObject({ ok: true, added: [LSP_RENAME] });
    // Both records sit under the anchored root, in two files: one per project.
    expect(dirname(toolPruneRecordPath(one))).toBe(join(await resolveOmcStateRoot(one), 'state', 'toolprune'));
    expect(toolPruneRecordPath(two)).not.toBe(toolPruneRecordPath(one));

    expect(restoreTools(two)).toMatchObject({ ok: true, removed: [LSP_RENAME] });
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

      const applied = applyTools(repo, ['WebFetch', 'NotebookEdit', LSP_RENAME]);
      expect(applied).toMatchObject({ ok: true, added: ['NotebookEdit', LSP_RENAME] });
      const afterApply = JSON.parse(readFileSync(settingsPath, 'utf8'));
      expect(afterApply.model).toBe('opus');
      expect(afterApply.permissions.deny).toEqual(['Bash(rm -rf *)', 'WebFetch', 'NotebookEdit', LSP_RENAME]);
      const state = JSON.parse(readFileSync(toolPruneRecordPath(repo), 'utf8'));
      expect(state.tools).toEqual(['NotebookEdit', LSP_RENAME]);

      expect(restoreTools(repo)).toMatchObject({ ok: true, removed: ['NotebookEdit', LSP_RENAME] });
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

  function writeSettings(repo, deny) {
    mkdirSync(join(repo, '.claude'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny } }));
  }

  function readDeny(repo) {
    return JSON.parse(readFileSync(join(repo, '.claude', 'settings.local.json'), 'utf8')).permissions.deny;
  }

  // The record that versions before the state root wrote inside the project.
  function olderRecordPath(repo) {
    return join(repo, '.omc', 'state', 'toolprune.json');
  }

  function writeOlderRecord(repo, tools) {
    mkdirSync(dirname(olderRecordPath(repo)), { recursive: true });
    writeFileSync(olderRecordPath(repo), JSON.stringify({ schemaVersion: 1, tools }));
  }

  it('restore removes the rules an older version recorded in the project, and deletes that record', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['WebFetch', 'NotebookEdit', LSP_RENAME]);
      writeOlderRecord(repo, ['NotebookEdit', LSP_RENAME]);

      expect(restoreTools(repo)).toMatchObject({ ok: true, removed: ['NotebookEdit', LSP_RENAME], unrecorded: [] });
      expect(readDeny(repo)).toEqual(['WebFetch']);
      expect(existsSync(olderRecordPath(repo))).toBe(false);
    });
  });

  it('apply takes over an older record: adds only the new rules, keeps the user entries and deletes that record', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['WebFetch', 'NotebookEdit']);
      writeOlderRecord(repo, ['NotebookEdit']);

      expect(applyTools(repo, [LSP_RENAME])).toMatchObject({ ok: true, added: [LSP_RENAME] });
      expect(readDeny(repo)).toEqual(['WebFetch', 'NotebookEdit', LSP_RENAME]);
      expect(JSON.parse(readFileSync(toolPruneRecordPath(repo), 'utf8')).tools).toEqual(['NotebookEdit', LSP_RENAME]);
      expect(existsSync(olderRecordPath(repo))).toBe(false);

      expect(restoreTools(repo)).toMatchObject({ ok: true, removed: ['NotebookEdit', LSP_RENAME] });
      expect(readDeny(repo)).toEqual(['WebFetch']);
    });
  });

  it('apply with nothing new still moves the rules of an older record into the record', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['NotebookEdit']);
      writeOlderRecord(repo, ['NotebookEdit']);

      expect(applyTools(repo, [])).toMatchObject({ ok: true, added: [] });
      expect(JSON.parse(readFileSync(toolPruneRecordPath(repo), 'utf8')).tools).toEqual(['NotebookEdit']);
      expect(existsSync(olderRecordPath(repo))).toBe(false);
    });
  });

  it('an older record takes only candidate names, so a foreign entry in deny stays', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['Bash(rm -rf *)', 'WebFetch', 'NotebookEdit']);
      writeOlderRecord(repo, ['Bash(rm -rf *)', 'WebFetch', 'NotebookEdit']);

      expect(restoreTools(repo)).toMatchObject({ ok: true, removed: ['NotebookEdit'] });
      expect(readDeny(repo)).toEqual(['Bash(rm -rf *)', 'WebFetch']);
    });
  });

  it('restore with no record removes nothing and names the candidate rules that settings deny', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['WebFetch', 'NotebookEdit']);
      expect(restoreTools(repo)).toEqual({ ok: true, removed: [], unrecorded: ['NotebookEdit'] });
      expect(readDeny(repo)).toEqual(['WebFetch', 'NotebookEdit']);
    });
  });

  it.skipIf(process.platform === 'win32')('does not read an older record that is a link, and leaves the link and its target alone', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['NotebookEdit']);
      const target = join(repo, 'elsewhere.json');
      writeFileSync(target, JSON.stringify({ schemaVersion: 1, tools: ['NotebookEdit'] }));
      mkdirSync(dirname(olderRecordPath(repo)), { recursive: true });
      symlinkSync(target, olderRecordPath(repo));

      expect(restoreTools(repo)).toEqual({ ok: true, removed: [], unrecorded: ['NotebookEdit'] });
      expect(readDeny(repo)).toEqual(['NotebookEdit']);
      expect(lstatSync(olderRecordPath(repo)).isSymbolicLink()).toBe(true);
      expect(existsSync(target)).toBe(true);
    });
  });

  it.skipIf(process.platform === 'win32')('does not read an older record under a linked .omc directory', () => {
    withTempDir((repo) => {
      writeSettings(repo, ['NotebookEdit']);
      const elsewhere = join(repo, 'elsewhere');
      mkdirSync(join(elsewhere, 'state'), { recursive: true });
      writeFileSync(join(elsewhere, 'state', 'toolprune.json'), JSON.stringify({ schemaVersion: 1, tools: ['NotebookEdit'] }));
      symlinkSync(elsewhere, join(repo, '.omc'));

      expect(restoreTools(repo)).toEqual({ ok: true, removed: [], unrecorded: ['NotebookEdit'] });
      expect(readDeny(repo)).toEqual(['NotebookEdit']);
      expect(existsSync(join(elsewhere, 'state', 'toolprune.json'))).toBe(true);
    });
  });
});
