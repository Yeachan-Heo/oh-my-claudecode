import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { toolpruneCommand } from '../toolprune.js';
import { applyToolPruneAtSessionStart, pruneRecordFile, TOOLPRUNE_CANDIDATES } from '../../../../scripts/lib/toolprune.mjs';

const SESSION_SEARCH = 'mcp__plugin_oh-my-claudecode_t__session_search';
const NOW = Math.floor(Date.now() / 1000);

// Every candidate is used by the sessions except NotebookEdit and session_search.
const USAGE: Record<string, number> = Object.fromEntries([
  ['Read', 20],
  ...TOOLPRUNE_CANDIDATES.filter((tool) => tool !== 'NotebookEdit' && tool !== SESSION_SEARCH).map((tool) => [tool, 1]),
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
    expect(printed).toContain(SESSION_SEARCH);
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
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny).toEqual(['WebFetch', 'NotebookEdit', SESSION_SEARCH]);
    const state = JSON.parse(readFileSync(join(project, '.omc', 'state', 'toolprune-record.json'), 'utf8'));
    expect(state.files).toEqual([{ settings: join('.claude', 'settings.local.json'), tools: ['NotebookEdit', SESSION_SEARCH] }]);

    // restore needs no switch: it only undoes what apply added.
    expect(await run(['restore'], {})).toBe(0);
    expect(JSON.parse(readFileSync(settingsPath, 'utf8')).permissions.deny).toEqual(['WebFetch']);
    expect(existsSync(join(project, '.omc', 'state', 'toolprune-record.json'))).toBe(false);
  });

  it('restores the rules SessionStart applied from a shell that has no OMC_STATE_DIR', async () => {
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 6, 7200)));
    expect(applyToolPruneAtSessionStart(project, { env: { OMC_TOOLPRUNE: 'apply' }, statsFile })).not.toBeNull();

    expect(toolpruneCommand(['restore'], { env: {}, cwd: project, statsFile })).toBe(0);
    expect(logs.join('\n')).toContain('Removed 2 deny rule(s)');
    expect(JSON.parse(readFileSync(join(project, '.claude', 'settings.local.json'), 'utf8')).permissions.deny).toEqual([]);
  });

  it('restores the rules SessionStart applied when the shell sets another OMC_STATE_DIR', async () => {
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 6, 7200)));
    const hookEnv = { OMC_TOOLPRUNE: 'apply', OMC_STATE_DIR: join(sandbox, 'hook-state') };
    expect(applyToolPruneAtSessionStart(project, { env: hookEnv, statsFile })).not.toBeNull();

    expect(toolpruneCommand(['restore'], { env: { OMC_STATE_DIR: join(sandbox, 'shell-state') }, cwd: project, statsFile })).toBe(0);
    expect(logs.join('\n')).toContain('Removed 2 deny rule(s)');
  });

  it('apply from a subdirectory writes the rules there, and restore from the project root removes them', async () => {
    writeFileSync(statsFile, JSON.stringify(statsFor(project, 6, 7200)));
    mkdirSync(join(project, '.git'));
    const sub = join(project, 'src');
    mkdirSync(sub, { recursive: true });
    expect(toolpruneCommand(['apply'], { env: { OMC_TOOLPRUNE: 'apply' }, cwd: sub, statsFile })).toBe(0);
    const subSettings = join(sub, '.claude', 'settings.local.json');
    expect(JSON.parse(readFileSync(subSettings, 'utf8')).permissions.deny).toEqual(['NotebookEdit', SESSION_SEARCH]);
    expect(existsSync(join(project, '.claude'))).toBe(false);

    expect(toolpruneCommand(['restore'], { env: {}, cwd: project, statsFile })).toBe(0);
    expect(JSON.parse(readFileSync(subSettings, 'utf8')).permissions.deny).toEqual([]);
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

  it('prints usage and exits 1 for an unknown subcommand', async () => {
    expect(await run(['explode'], {})).toBe(1);
    expect(errors.join('\n')).toContain('omc toolprune status|propose|apply|restore');
  });
});
