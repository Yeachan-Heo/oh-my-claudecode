import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'fs';
import { execFileSync, spawn } from 'child_process';
import { once } from 'events';
import { tmpdir } from 'os';
import { join } from 'path';

import { toolpruneCommand } from '../toolprune.js';
import { TOOLPRUNE_CANDIDATES, toolPruneRecordPath, toolPruneRestoreDirs } from '../../../../scripts/lib/toolprune.mjs';

const LSP_CODE_ACTIONS = 'mcp__plugin_oh-my-claudecode_t__lsp_code_actions';
const LSP_RENAME = 'mcp__plugin_oh-my-claudecode_t__lsp_rename';
const NOW = Math.floor(Date.now() / 1000);

// Every candidate is used by the sessions except NotebookEdit and lsp_code_actions.
const USAGE: Record<string, number> = Object.fromEntries([
  ['Read', 20],
  ...TOOLPRUNE_CANDIDATES.filter((tool) => tool !== 'NotebookEdit' && tool !== LSP_CODE_ACTIONS).map((tool) => [tool, 1]),
]);

function statsFor(project: string, count: number, updatedAgo: number) {
  const sessions: Record<string, unknown> = {};
  for (let n = 1; n <= count; n += 1) {
    sessions[`s${n}`] = {
      project,
      tool_counts: { ...USAGE },
      last_tool: 'Read',
      total_calls: 40,
      started_at: NOW - updatedAgo - (count - n) * 100,
      updated_at: NOW - updatedAgo - (count - n) * 100,
    };
  }
  return { sessions };
}

describe('omc toolprune', () => {
  let sandbox: string;
  let project: string;
  let statsFile: string;
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'toolprune-cli-'));
    project = join(sandbox, 'project');
    mkdirSync(project, { recursive: true });
    statsFile = join(sandbox, 'session-stats.json');
    logs = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(sandbox, { recursive: true, force: true });
  });

  const run = (args: string[], env: Record<string, string>) =>
    toolpruneCommand(args, { env, cwd: project, statsFile });

  it('propose needs OMC_TOOLPRUNE=propose or apply, and names the unused tools of six busy sessions', async () => {
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 6, 7200)));
    expect(await run(['propose'], {})).toBe(1);
    expect(errors.join('\n')).toContain('OMC_TOOLPRUNE');

    expect(await run(['propose'], { OMC_TOOLPRUNE: 'propose' })).toBe(0);
    const printed = logs.join('\n');
    expect(printed).toContain('NotebookEdit');
    expect(printed).toContain(LSP_CODE_ACTIONS);
    expect(printed).not.toContain('Read');
    expect(printed).not.toContain('Bash');
  });

  it('propose lists nothing with four busy sessions', async () => {
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 4, 7200)));
    expect(await run(['propose'], { OMC_TOOLPRUNE: 'propose' })).toBe(0);
    expect(logs.join('\n')).toContain('No tool is unused');
    expect(logs.join('\n')).not.toContain('NotebookEdit');
  });

  it('apply needs OMC_TOOLPRUNE=apply and writes nothing in mode propose', async () => {
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 6, 7200)));
    expect(await run(['apply'], { OMC_TOOLPRUNE: 'propose' })).toBe(1);
    expect(existsSync(join(project, '.claude', 'settings.local.json'))).toBe(false);
  });

  it('apply refuses while the project was active ten minutes ago, and names the reason', async () => {
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 6, 600)));
    expect(await run(['apply'], { OMC_TOOLPRUNE: 'apply' })).toBe(1);
    expect(errors.join('\n')).toContain('10 minutes ago');
    expect(existsSync(join(project, '.claude', 'settings.local.json'))).toBe(false);
  });

  it('apply keeps the user entries, and restore removes only the entries apply added', async () => {
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 6, 7200)));
    mkdirSync(join(project, '.claude'), { recursive: true });
    const settingsPath = join(project, '.claude', 'settings.local.json');
    writeFileSync(settingsPath, JSON.stringify({ permissions: { deny: ['WebFetch'] } }));

    expect(await run(['apply'], { OMC_TOOLPRUNE: 'apply' })).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny).toEqual(['WebFetch', 'NotebookEdit', LSP_CODE_ACTIONS]);
    const state = JSON.parse(readFileSync(toolPruneRecordPath(project), 'utf8'));
    expect(state.tools).toEqual(['NotebookEdit', LSP_CODE_ACTIONS]);

    // restore needs no switch: it only undoes what apply added.
    expect(await run(['restore'], {})).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny).toEqual(['WebFetch']);
    expect(existsSync(toolPruneRecordPath(project))).toBe(false);
  });

  it('restore under mode apply says the next quiet start writes the rules again', async () => {
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 6, 7200)));
    expect(await run(['apply'], { OMC_TOOLPRUNE: 'apply' })).toBe(0);
    logs.length = 0;
    expect(await run(['restore'], { OMC_TOOLPRUNE: 'apply' })).toBe(0);
    expect(logs.join('\n')).toContain('Unset OMC_TOOLPRUNE to keep them off');
  });

  it('apply refuses a settings file that is not valid JSON and leaves it unchanged', async () => {
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 6, 7200)));
    mkdirSync(join(project, '.claude'), { recursive: true });
    const settingsPath = join(project, '.claude', 'settings.local.json');
    writeFileSync(settingsPath, '{ "permissions": ');
    expect(await run(['apply'], { OMC_TOOLPRUNE: 'apply' })).toBe(1);
    expect(readFileSync(settingsPath, 'utf8')).toBe('{ "permissions": ');
  });

  it('status reads the mode, the busy sessions and the quiet state without writing', async () => {
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 6, 600)));
    expect(await run(['status'], {})).toBe(0);
    const printed = logs.join('\n');
    expect(printed).toContain('mode: off');
    expect(printed).toContain('quiet: no');
    expect(existsSync(join(project, '.claude'))).toBe(false);
  });

  it('names the project by CLAUDE_PROJECT_DIR when the call comes from a subdirectory', () => {
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 6, 600)));
    expect(toolpruneCommand(['status'], { env: { CLAUDE_PROJECT_DIR: project }, cwd: join(project, 'sub'), statsFile })).toBe(0);
    expect(logs.join('\n')).toContain('quiet: no');
  });

  it.skipIf(process.platform !== 'linux')('names the project by the working directory of CLAUDE_PID when CLAUDE_PROJECT_DIR is unset, so a cd in the shell does not move it', async () => {
    // The session process keeps its directory when the Bash tool runs `cd`; the CLI call inherits CLAUDE_PID from the session.
    const repo = realpathSync(project);
    writeFileSync(statsFile, JSON.stringify(statsFor(repo, 6, 600)));
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { cwd: repo, stdio: 'ignore' });
    try {
      await once(child, 'spawn');
      expect(toolpruneCommand(['status'], { env: { CLAUDE_PID: String(child.pid) }, cwd: join(repo, 'sub'), statsFile })).toBe(0);
      expect(logs.join('\n')).toContain('quiet: no');
    } finally {
      child.kill();
    }
  });

  it('apply outside a Claude session, from a subdirectory, writes the rules to the project root and prints that file', () => {
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 6, 7200)));
    const sub = join(project, 'sub');
    mkdirSync(sub, { recursive: true });
    expect(toolpruneCommand(['apply'], { env: { OMC_TOOLPRUNE: 'apply' }, cwd: sub, statsFile })).toBe(0);
    const settingsPath = join(project, '.claude', 'settings.local.json');
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny).toEqual(['NotebookEdit', LSP_CODE_ACTIONS]);
    expect(existsSync(join(sub, '.claude'))).toBe(false);
    expect(logs.join('\n')).toContain(settingsPath);
  });
  it('restore without a record names the candidate rules that settings deny, and removes none', async () => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    const settingsPath = join(project, '.claude', 'settings.local.json');
    writeFileSync(settingsPath, JSON.stringify({ permissions: { deny: ['WebFetch', LSP_CODE_ACTIONS] } }));

    expect(await run(['restore'], {})).toBe(0);
    const printed = logs.join('\n');
    expect(printed).toContain(`denies candidate tool(s): ${LSP_CODE_ACTIONS}`);
    expect(printed).not.toContain('Nothing to restore');
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny).toEqual(['WebFetch', LSP_CODE_ACTIONS]);
  });

  it('restore without a record names lsp_rename, the candidate of older versions', async () => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    const settingsPath = join(project, '.claude', 'settings.local.json');
    writeFileSync(settingsPath, JSON.stringify({ permissions: { deny: [LSP_RENAME] } }));

    expect(await run(['restore'], {})).toBe(0);
    const printed = logs.join('\n');
    expect(printed).toContain(`denies candidate tool(s): ${LSP_RENAME}`);
    expect(printed).not.toContain('Nothing to restore');
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny).toEqual([LSP_RENAME]);
  });

  it('restore names the rules an older project file lists that settings still deny, and drops the names it does not know', async () => {
    mkdirSync(join(project, '.claude'), { recursive: true });
    mkdirSync(join(project, '.omc', 'state'), { recursive: true });
    const settingsPath = join(project, '.claude', 'settings.local.json');
    writeFileSync(settingsPath, JSON.stringify({ permissions: { deny: ['WebFetch', LSP_CODE_ACTIONS, 'mcp__other__tool'] } }));
    writeFileSync(join(project, '.omc', 'state', 'toolprune.json'), JSON.stringify({ schemaVersion: 1, tools: [LSP_CODE_ACTIONS, 'mcp__other__tool', 'WebFetch'] }));

    expect(await run(['restore'], {})).toBe(0);
    const printed = logs.join('\n');
    expect(printed).toContain(`.claude/settings.local.json still denies them: ${LSP_CODE_ACTIONS}.`);
    expect(printed).not.toContain('mcp__other__tool');
    expect(printed).not.toContain('WebFetch');
    expect(printed).not.toContain('Nothing to restore');
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny).toEqual(['WebFetch', LSP_CODE_ACTIONS, 'mcp__other__tool']);
  });

  it('apply outside a Claude session, from a subdirectory, writes the rules to the project root and prints that file', () => {
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 6, 7200)));
    const sub = join(project, 'sub');
    mkdirSync(sub, { recursive: true });
    expect(toolpruneCommand(['apply'], { env: { OMC_TOOLPRUNE: 'apply' }, cwd: sub, statsFile })).toBe(0);
    const settingsPath = join(project, '.claude', 'settings.local.json');
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny).toEqual(['NotebookEdit', LSP_CODE_ACTIONS]);
    expect(existsSync(join(sub, '.claude'))).toBe(false);
    expect(logs.join('\n')).toContain(settingsPath);
  });

  it('restore with nothing to remove names the directories it checked', async () => {
    expect(await run(['restore'], {})).toBe(0);
    const printed = logs.join('\n');
    expect(printed).toContain(`Nothing to restore in ${toolPruneRestoreDirs(project, {}).join(', ')}.`);
    expect(printed).toContain(realpathSync(project));
  });

  it('prints usage and exits 1 for an unknown subcommand', async () => {
    expect(await run(['explode'], {})).toBe(1);
    expect(errors.join('\n')).toContain('omc toolprune status|propose|apply|restore');
  });
});
