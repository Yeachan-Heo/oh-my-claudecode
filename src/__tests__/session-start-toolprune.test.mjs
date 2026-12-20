/**
 * SessionStart of scripts/session-start.mjs with OMC_TOOLPRUNE: in mode apply the unused tools of a quiet project go to
 * .claude/settings.local.json and the session start names them in one line; in any other mode the hook writes nothing.
 */

import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import process from 'node:process';
import { TOOLPRUNE_CANDIDATES } from '../../scripts/lib/toolprune.mjs';

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'session-start.mjs');
const SESSION_SEARCH = 'mcp__plugin_oh-my-claudecode_t__session_search';
// Every candidate is used by the sessions except NotebookEdit and session_search, so those two are the proposal.
const USAGE = Object.fromEntries([
  ['Read', 20],
  ...TOOLPRUNE_CANDIDATES.filter((tool) => tool !== 'NotebookEdit' && tool !== SESSION_SEARCH).map((tool) => [tool, 1]),
]);

// Runs the hook once in a fresh project with statistics of six sessions that used every candidate but NotebookEdit and session_search.
// The hook runs in launchDir (relative to the project): the session cwd, which is where the deny rules go.
function runSessionStart(env, { sessionUpdatedAgo = 7200, launchDir = '' } = {}) {
  const sandbox = mkdtempSync(join(tmpdir(), 'session-start-toolprune-'));
  try {
    const projectDir = join(sandbox, 'project');
    const claudeDir = join(sandbox, 'claude');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: projectDir, stdio: 'ignore' });
    const launchedIn = join(projectDir, launchDir);
    mkdirSync(launchedIn, { recursive: true });

    const now = Math.floor(Date.now() / 1000);
    const sessions = {};
    for (let n = 1; n <= 6; n += 1) {
      sessions[`s${n}`] = {
        project: projectDir,
        tool_counts: { ...USAGE },
        last_tool: 'Read',
        total_calls: 40,
        started_at: now - sessionUpdatedAgo - n * 100,
        updated_at: now - sessionUpdatedAgo - n * 100,
      };
    }
    writeFileSync(join(claudeDir, '.session-stats.json'), JSON.stringify({ sessions }));

    const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|CODEX|DISABLE_OMC)/i.test(key)));
    Object.assign(childEnv, {
      HOME: sandbox,
      USERPROFILE: sandbox,
      CLAUDE_CONFIG_DIR: claudeDir,
      OMC_STATE_DIR: join(sandbox, 'state'),
      OMC_NOTIFY: '0',
      ...env,
    });
    const result = spawnSync(process.execPath, [SCRIPT_PATH], {
      cwd: launchedIn,
      input: JSON.stringify({ cwd: launchedIn, session_id: 'sess-toolprune', hook_event_name: 'SessionStart' }),
      encoding: 'utf8',
      env: childEnv,
      timeout: 55000,
    });
    expect(result.status, `stderr: ${result.stderr}`).toBe(0);
    const settingsPath = join(launchedIn, '.claude', 'settings.local.json');
    return {
      context: String(JSON.parse(result.stdout.trim()).hookSpecificOutput?.additionalContext ?? ''),
      settings: existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : null,
      rootSettingsExists: existsSync(join(projectDir, '.claude', 'settings.local.json')),
      recordExists: existsSync(join(projectDir, '.omc', 'state', 'toolprune-record.json')),
    };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

describe('session-start tool pruning (OMC_TOOLPRUNE)', () => {
  it('in mode apply writes the deny rules of a quiet project and names them in one line', () => {
    const { context, settings } = runSessionStart({ OMC_TOOLPRUNE: 'apply' });
    expect(context).toContain('Tool pruning removed 2 unused tool(s)');
    expect(context).toContain('omc toolprune restore');
    expect(settings.permissions.deny).toEqual(['NotebookEdit', SESSION_SEARCH]);
  }, 120000);

  it('launched from a subdirectory, the rules go to that subdirectory and the record to the project root', () => {
    const { context, settings, rootSettingsExists, recordExists } = runSessionStart({ OMC_TOOLPRUNE: 'apply' }, { launchDir: join('packages', 'app') });
    expect(context).toContain('Tool pruning removed 2 unused tool(s)');
    expect(settings.permissions.deny).toEqual(['NotebookEdit', SESSION_SEARCH]);
    expect(rootSettingsExists).toBe(false);
    expect(recordExists).toBe(true);
  }, 120000);

  it('writes nothing and adds no line in mode propose or when the switch is unset', () => {
    for (const env of [{ OMC_TOOLPRUNE: 'propose' }, {}]) {
      const { context, settings } = runSessionStart(env);
      expect(context).not.toContain('Tool pruning');
      expect(settings).toBeNull();
    }
  }, 120000);

  it('waits while the project was active within the quiet window', () => {
    const { context, settings } = runSessionStart({ OMC_TOOLPRUNE: 'apply' }, { sessionUpdatedAgo: 600 });
    expect(context).not.toContain('Tool pruning');
    expect(settings).toBeNull();
  }, 120000);
});
