/**
 * SessionStart of scripts/session-start.mjs with OMC_TOOLPRUNE: in mode apply the unused tools of a quiet project go to
 * .claude/settings.local.json and the session start names them in one line; in any other mode the hook writes nothing.
 */

import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import process from 'node:process';
import { TOOLPRUNE_CANDIDATES, toolPruneRecordPath } from '../../scripts/lib/toolprune.mjs';

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'session-start.mjs');
const LSP_CODE_ACTIONS = 'mcp__plugin_oh-my-claudecode_t__lsp_code_actions';
// Every candidate is used by the sessions except NotebookEdit and lsp_code_actions, so those two are the proposal.
const USAGE = Object.fromEntries([
  ['Read', 20],
  ...TOOLPRUNE_CANDIDATES.filter((tool) => tool !== 'NotebookEdit' && tool !== LSP_CODE_ACTIONS).map((tool) => [tool, 1]),
]);

// A sandbox with a git project and a statistics file. `sessionCount` sessions of the project and `otherCount` sessions of another
// project, each updated `sessionUpdatedAgo` seconds ago. `settings` is written as the project's settings.local.json when given.
function makeFixture({ sessionCount = 6, otherCount = 0, sessionUpdatedAgo = 7200, settings } = {}) {
  const sandbox = mkdtempSync(join(tmpdir(), 'session-start-toolprune-'));
  const projectDir = join(sandbox, 'project');
  const otherDir = join(sandbox, 'other');
  const claudeDir = join(sandbox, 'claude');
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: projectDir, stdio: 'ignore' });
  if (settings !== undefined) {
    mkdirSync(join(projectDir, '.claude'), { recursive: true });
    writeFileSync(join(projectDir, '.claude', 'settings.local.json'), JSON.stringify(settings));
  }

  const now = Math.floor(Date.now() / 1000);
  const sessions = {};
  const add = (prefix, count, project) => {
    for (let n = 1; n <= count; n += 1) {
      sessions[`${prefix}${n}`] = {
        project,
        tool_counts: { ...USAGE },
        last_tool: 'Read',
        total_calls: 40,
        started_at: now - sessionUpdatedAgo - n * 100,
        updated_at: now - sessionUpdatedAgo - n * 100,
      };
    }
  };
  add('s', sessionCount, projectDir);
  add('o', otherCount, otherDir);
  writeFileSync(join(claudeDir, '.session-stats.json'), JSON.stringify({ sessions }));
  return { sandbox, projectDir, claudeDir };
}

// The record follows OMC_STATE_DIR, so it is resolved here with the value the hook ran under.
function readRecord(projectDir, stateDir) {
  const previous = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = stateDir;
  try {
    const recordPath = toolPruneRecordPath(projectDir);
    return existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) : null;
  } finally {
    if (previous === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previous;
  }
}

// Runs the hook once in the fixture project and reads back its context line, the project's settings and the ownership record.
function runSessionStart(fixture, env) {
  const { sandbox, projectDir, claudeDir } = fixture;
  const stateDir = join(sandbox, 'state');
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|CODEX|DISABLE_OMC)/i.test(key)));
  Object.assign(childEnv, {
    HOME: sandbox,
    USERPROFILE: sandbox,
    CLAUDE_CONFIG_DIR: claudeDir,
    OMC_STATE_DIR: stateDir,
    OMC_NOTIFY: '0',
    // No registry fetch and no detached children: this case tests the hook itself.
    OMC_UPDATE_REGISTRY_BASE: 'http://127.0.0.1:9',
    OMC_HOOK_BACKGROUND_CHILD: '1',
    ...env,
  });
  const result = spawnSync(process.execPath, [SCRIPT_PATH], {
    cwd: projectDir,
    input: JSON.stringify({ cwd: projectDir, session_id: 'sess-toolprune', hook_event_name: 'SessionStart' }),
    encoding: 'utf8',
    env: childEnv,
    timeout: 55000,
  });
  expect(result.status, `stderr: ${result.stderr}`).toBe(0);
  const settingsPath = join(projectDir, '.claude', 'settings.local.json');
  return {
    context: String(JSON.parse(result.stdout.trim()).hookSpecificOutput?.additionalContext ?? ''),
    settings: existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : null,
    state: readRecord(projectDir, stateDir),
  };
}

function withFixture(fixture, fn) {
  try {
    return fn(fixture);
  } finally {
    rmSync(fixture.sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

describe('session-start tool pruning (OMC_TOOLPRUNE)', () => {
  it('in mode apply writes the deny rules of a quiet project and names them in one line', () => {
    withFixture(makeFixture(), (fixture) => {
      const { context, settings } = runSessionStart(fixture, { OMC_TOOLPRUNE: 'apply' });
      expect(context).toContain('Tool pruning removed 2 unused tool(s)');
      expect(context).toContain('omc toolprune restore');
      expect(settings.permissions.deny).toEqual(['NotebookEdit', LSP_CODE_ACTIONS]);
    });
  }, 120000);

  it('keeps the deny rule the user wrote, and records only the two tools this module added', () => {
    withFixture(makeFixture({ settings: { permissions: { deny: ['Bash(rm:*)'] } } }), (fixture) => {
      const { settings, state } = runSessionStart(fixture, { OMC_TOOLPRUNE: 'apply' });
      expect(settings.permissions.deny).toEqual(['Bash(rm:*)', 'NotebookEdit', LSP_CODE_ACTIONS]);
      expect(state.tools).toEqual(['NotebookEdit', LSP_CODE_ACTIONS]);
    });
  }, 120000);

  it('writes no second notice and no second change when the session starts again', () => {
    withFixture(makeFixture(), (fixture) => {
      const first = runSessionStart(fixture, { OMC_TOOLPRUNE: 'apply' });
      expect(first.context).toContain('Tool pruning');
      const second = runSessionStart(fixture, { OMC_TOOLPRUNE: 'apply' });
      expect(second.context).not.toContain('Tool pruning');
      expect(second.settings).toEqual(first.settings);
    });
  }, 120000);

  it('proposes nothing with four sessions of the project, and does not count sessions of another project', () => {
    withFixture(makeFixture({ sessionCount: 4, otherCount: 6 }), (fixture) => {
      const { context, settings } = runSessionStart(fixture, { OMC_TOOLPRUNE: 'apply' });
      expect(context).not.toContain('Tool pruning');
      expect(settings).toBeNull();
    });
  }, 120000);

  it('writes nothing and adds no line in mode propose or when the switch is unset', () => {
    for (const env of [{ OMC_TOOLPRUNE: 'propose' }, {}]) {
      withFixture(makeFixture(), (fixture) => {
        const { context, settings } = runSessionStart(fixture, env);
        expect(context).not.toContain('Tool pruning');
        expect(settings).toBeNull();
      });
    }
  }, 120000);

  it('waits while the project was active within the quiet window', () => {
    withFixture(makeFixture({ sessionUpdatedAgo: 600 }), (fixture) => {
      const { context, settings } = runSessionStart(fixture, { OMC_TOOLPRUNE: 'apply' });
      expect(context).not.toContain('Tool pruning');
      expect(settings).toBeNull();
    });
  }, 120000);
});
