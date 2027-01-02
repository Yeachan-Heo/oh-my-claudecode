import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import fsp from 'fs/promises';
import { realpathSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { approveEntry } from '../../../features/memory/approvals.js';
import { readEntry } from '../../../features/memory/entries.js';
import { writePage } from '../../wiki/storage.js';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../scripts/pre-tool-enforcer.mjs');
const OLD = '2000-01-01T00:00:00.000Z';
/** Switches that change the memory read or the text of a prompt. The hook runs with none of them unless a test sets one. */
const SWITCHES = [
  'OMC_MEMORY',
  'OMC_CODE_POINTERS_AGENTS',
  'OMC_AGENT_YIELD',
  'OMC_PRIVATE_TAGS',
  'OMC_CONTEXT_TEXT_SANITIZE',
  'OMC_UNTRUSTED_ENVELOPE',
  'EVAL_OMC_UNTRUSTED_ENVELOPE',
  'OMC_HOME',
] as const;
/** Variables the test process changes; restored after each test. */
const TOUCHED = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'OMC_MEMORY', 'OMC_HOME'] as const;

type HookOutput = {
  continue?: boolean;
  hookSpecificOutput?: { permissionDecision?: string; updatedInput?: { prompt?: string } };
};

let root: string;
let home: string;
let saved: Record<string, string | undefined>;

beforeEach(async () => {
  // Projects that write OMC state live under the home directory, not under the system temp directory.
  root = realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'pre-tool-decisions-root-')));
  home = realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'pre-tool-decisions-home-')));
  saved = Object.fromEntries(TOUCHED.map((name) => [name, process.env[name]]));
  // The approvals are written by this process, so its home is the temporary one too.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
  delete process.env.OMC_HOME;
  delete process.env.OMC_MEMORY;
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  page('deploy.md', 'Deploy', 'Deploy only on Thursday');
  approve('deploy.md');
});

afterEach(async () => {
  for (const name of TOUCHED) {
    const value = saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await fsp.rm(root, { recursive: true, force: true });
  await fsp.rm(home, { recursive: true, force: true });
});

function page(filename: string, title: string, summary: string): void {
  writePage(root, {
    filename,
    content: `${title} notes in full.`,
    frontmatter: {
      title,
      tags: [],
      created: OLD,
      updated: OLD,
      sources: [],
      links: [],
      category: 'decision',
      confidence: 'high',
      schemaVersion: 1,
      recall_summary: summary,
    },
  });
}

/** Approves a page the way `omc memory approve` does: with the sha256 of the whole file. */
function approve(filename: string): void {
  const entry = readEntry(root, filename);
  if (entry === null) throw new Error(`no entry ${filename}`);
  approveEntry(root, filename, entry.sha256);
}

/** Runs the real PreToolUse hook on an Agent call with the given prompt, and returns what it printed. */
function runAgentCall(prompt: string, memoryOn: boolean, cwd = root): HookOutput {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CLAUDE_PLUGIN_ROOT: '',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_STATE_DIR: '',
  };
  for (const name of SWITCHES) delete env[name];
  if (memoryOn) env.OMC_MEMORY = '1';
  const result = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-pre-tool-decisions',
      cwd,
      tool_name: 'Agent',
      tool_use_id: 'tu-decisions',
      permission_mode: 'default',
      tool_input: { subagent_type: 'oh-my-claudecode:executor', prompt },
    }),
    cwd,
    env,
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout.trim()) as HookOutput;
}

/** The prompt the call goes on with: the hook's updated prompt, or the prompt it was given when the hook changes none. */
function promptAfterHook(out: HookOutput, prompt: string): string {
  return out.hookSpecificOutput?.updatedInput?.prompt ?? prompt;
}

describe('the approved decisions of an Agent call, in its prompt', () => {
  it('adds the matching approved decision after the prompt', () => {
    const prompt = 'Plan the deploy for Friday';
    const text = promptAfterHook(runAgentCall(prompt, true), prompt);
    expect(text.startsWith(`${prompt}\n\n[MEMORY DECISIONS]\n`)).toBe(true);
    expect(text).toContain('- Deploy (wiki:deploy): Deploy only on Thursday');
  });

  it('adds nothing for a prompt that no approved decision matches, or for a page without approval', () => {
    page('release.md', 'Release', 'Release on Monday');
    expect(promptAfterHook(runAgentCall('ship the build tomorrow', true), 'ship the build tomorrow')).toBe('ship the build tomorrow');
    expect(promptAfterHook(runAgentCall('release on Monday', true), 'release on Monday')).toBe('release on Monday');
  });

  it('adds nothing without OMC_MEMORY=1, although the decision is approved', () => {
    const prompt = 'Plan the deploy for Friday';
    expect(promptAfterHook(runAgentCall(prompt, false), prompt)).toBe(prompt);
  });

  it('lets the call through when the memory has nothing to read', () => {
    const out = runAgentCall('Plan the deploy for Friday', true, home);
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });
});
