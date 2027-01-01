/**
 * Memory writes of scripts/pre-tool-enforcer.mjs in an off-record session, with OMC_MEMORY=1. Each hook run is a child process
 * with its own home and log directories, and only the variables the test gives reach it.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SESSION = 'session-memory-off-record';
const OTHER_SESSION = 'session-memory-on-record';
const HOOK_TIMEOUT_MS = 60_000;

interface HookOutput {
  continue?: boolean;
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
}

// Memory calls that write, with the arguments that make them write.
const WRITES: Array<[string, Record<string, unknown>]> = [
  ['memory_save', { title: 'Deploy', content: 'Blue green deploys', decided_at: '2026-12-01' }],
  ['memory_entry', { action: 'edit', id: 'wiki:deploy', content: 'Canary first' }],
  ['memory_entry', { action: 'withdraw', id: 'wiki:deploy' }],
  ['memory_entry', { action: 'undo', id: 'wiki:deploy' }],
  ['memory_entry', { action: 'link', id: 'wiki:deploy', relation: 'supports', to: 'release.md', evidence: 'Canary first' }],
  ['memory_entry', { action: 'unlink', id: 'wiki:deploy', relation: 'supports', to: 'release.md' }],
  ['memory_conflicts', { action: 'resolve', id: 'conflict:1', resolution: 'confirm' }],
  ['memory_blacklist', { action: 'add', pattern: 'secret' }],
  ['memory_blacklist', { action: 'remove', id: 'entry:1' }],
  ['memory_feedback', { id: 'wiki:deploy', verdict: 'helpful' }],
  ['project_memory_write', { memory: { notes: ['x'] } }],
  ['project_memory_add_directive', { directive: 'Use strict mode' }],
  ['project_memory_remove_directive', { id: 'directive:1' }],
  ['notepad_write_priority', { content: 'Current focus' }],
  ['notepad_write_working', { content: 'Working note' }],
  ['notepad_write_manual', { content: 'Manual note' }],
  ['notepad_prune', { daysOld: 7 }],
  ['wiki_ingest', { title: 'Deploy', content: 'Blue green deploys' }],
  ['wiki_add', { title: 'Deploy', content: 'Blue green deploys' }],
  ['wiki_delete', { page: 'deploy' }],
  ['wiki_lifecycle', { action: 'withdraw', page: 'deploy' }],
  ['wiki_claim', { action: 'add', subject: 'deploy', text: 'Blue green' }],
  ['wiki_claim', { action: 'annotate', id: 'claim:1', text: 'Canary' }],
  ['wiki_claim', { action: 'correct', id: 'claim:1', text: 'Canary' }],
  ['wiki_claim', { action: 'withdraw', id: 'claim:1' }],
  ['wiki_evidence', { action: 'attach', kind: 'url', ref: 'https://example.com/deploy' }],
  ['wiki_evidence', { action: 'reconcile', dryRun: false }],
  ['wiki_graph', { op: 'export' }],
  ['wiki_merge', { op: 'apply', approved: [{ a: 'deploy.md', b: 'release.md' }] }],
  ['wiki_relation_audit', { verdicts: [{ id: 'rel:1', correct: true }] }],
  ['wiki_lint', { writeReports: true }],
];

// Memory calls that only read, including the previews of memory_save and the read actions of the tools that also write.
const READS: Array<[string, Record<string, unknown>]> = [
  ['memory_save', { title: 'Deploy', content: 'Blue green deploys', preview: true }],
  ['memory_entry', { action: 'show', id: 'wiki:deploy' }],
  ['memory_entry', { action: 'list' }],
  ['memory_entry', { action: 'history', id: 'wiki:deploy' }],
  ['memory_conflicts', { action: 'list' }],
  ['memory_blacklist', { action: 'list' }],
  ['wiki_claim', { action: 'get', id: 'claim:1' }],
  ['wiki_evidence', { action: 'get', id: 'evidence:1' }],
  ['wiki_evidence', { action: 'reconcile' }],
  ['wiki_graph', { op: 'neighbors', page: 'deploy' }],
  ['wiki_merge', { op: 'propose' }],
  ['wiki_relation_audit', {}],
  ['wiki_lint', {}],
  ['wiki_query', { query: 'deploy' }],
  ['notepad_read', { section: 'all' }],
];

let tmp = '';
let homeDir = '';
let projectDir = '';
let logDir = '';

const MEMORY_ON = { OMC_MEMORY: '1' };

beforeAll(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-off-record-hook-')));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  logDir = join(tmp, 'logs');
  for (const dir of [join(homeDir, '.claude'), projectDir, logDir]) {
    mkdirSync(dir, { recursive: true });
  }
  expect(setOffRecord({ sessionId: SESSION, offRecord: true }, { ...MEMORY_ON, OMC_JEV_LOG_DIR: logDir })).toBe(true);
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// The environment of one hook run: the host's OMC, Claude and Anthropic variables stay out, the given ones go in.
function hookEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  return {
    ...base,
    HOME: homeDir,
    USERPROFILE: homeDir,
    OMC_HOME: homeDir,
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    OMC_JEV_QUIET: '1',
    ...extra,
  };
}

function runHook(input: Record<string, unknown>, extra: Record<string, string>): HookOutput {
  const result = spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify(input),
    env: hookEnv(extra),
    encoding: 'utf8',
    timeout: HOOK_TIMEOUT_MS,
    windowsHide: true,
    cwd: projectDir,
  });
  const last = result.stdout.trim().split('\n').pop() ?? '';
  return JSON.parse(last) as HookOutput;
}

function toolCall(tool: string, toolInput: Record<string, unknown>, sessionId = SESSION): Record<string, unknown> {
  return { session_id: sessionId, cwd: projectDir, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: toolInput };
}

function decisionOf(output: HookOutput): string | undefined {
  return output.hookSpecificOutput?.permissionDecision;
}

describe('pre-tool-enforcer: memory writes in an off-record session', () => {
  it.each(WRITES)('refuses %s %j with a deny that names the memory write', (tool, toolInput) => {
    const output = runHook(toolCall(tool, toolInput), MEMORY_ON);
    expect(decisionOf(output)).toBe('deny');
    expect(output.hookSpecificOutput?.permissionDecisionReason).toContain('writes memory');
  }, HOOK_TIMEOUT_MS);

  it('refuses a memory write named through the MCP server prefix', () => {
    const output = runHook(toolCall('mcp__plugin_oh-my-claudecode_t__wiki_add', { title: 'Deploy' }), MEMORY_ON);
    expect(decisionOf(output)).toBe('deny');
  }, HOOK_TIMEOUT_MS);

  it.each(READS)('lets %s %j through, because it only reads or previews', (tool, toolInput) => {
    const output = runHook(toolCall(tool, toolInput), MEMORY_ON);
    expect(decisionOf(output)).not.toBe('deny');
  }, HOOK_TIMEOUT_MS);

  it('takes the session from the hook event: a session that is on record may write', () => {
    const output = runHook(toolCall('wiki_add', { title: 'Deploy' }, OTHER_SESSION), MEMORY_ON);
    expect(decisionOf(output)).not.toBe('deny');
  }, HOOK_TIMEOUT_MS);

  it('lets a write through when the session has no marker', () => {
    const output = runHook(toolCall('memory_save', { title: 'Deploy', content: 'Blue green' }), {
      ...MEMORY_ON,
      OMC_JEV_LOG_DIR: join(tmp, 'logs-without-markers'),
    });
    expect(decisionOf(output)).not.toBe('deny');
  }, HOOK_TIMEOUT_MS);

  it('refuses a write when the session marker cannot be read', () => {
    // A file where the marker directory belongs: the marker cannot be read, and an unreadable marker counts as present.
    const broken = join(tmp, 'logs-unreadable');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'off-record'), '');
    const output = runHook(toolCall('memory_save', { title: 'Deploy', content: 'Blue green' }, 'session-unreadable'), {
      ...MEMORY_ON,
      OMC_JEV_LOG_DIR: broken,
    });
    expect(decisionOf(output)).toBe('deny');
  }, HOOK_TIMEOUT_MS);

  it('refuses a write in an off-record session even when the hook is skipped', () => {
    const output = runHook(toolCall('wiki_add', { title: 'Deploy' }), { ...MEMORY_ON, OMC_SKIP_HOOKS: 'pre-tool-use' });
    expect(decisionOf(output)).toBe('deny');
  }, HOOK_TIMEOUT_MS);
});

describe('pre-tool-enforcer: without OMC_MEMORY the memory tools keep their old behaviour', () => {
  const OFF_RECORD_ONLY = { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDir };

  it('lets a memory write through, while an egress tool stays refused', () => {
    const write = runHook(toolCall('memory_save', { title: 'Deploy', content: 'Blue green' }), OFF_RECORD_ONLY);
    expect(decisionOf(write)).not.toBe('deny');

    const egress = runHook(toolCall('tts', { text: 'hello' }), OFF_RECORD_ONLY);
    expect(decisionOf(egress)).toBe('deny');
    expect(egress.hookSpecificOutput?.permissionDecisionReason).toContain('sends nothing out');
  }, HOOK_TIMEOUT_MS);
});
