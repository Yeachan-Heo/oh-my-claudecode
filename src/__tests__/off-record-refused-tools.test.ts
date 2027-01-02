/**
 * The tools an off-record session refuses: the PreToolUse hook and the HTTP endpoint give the same verdict for each tool.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import type { ToolDef } from '../mcp/tool-registry.js';
import { invokeTool } from '../tools/http-invoke.js';

const HOOK = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SESSION = 'session-refused-tools';

const REFUSED = [
  'telegram_send_file', 'message_channel', 'room_send', 'artifact_publish',
  'semantic_search', 'external_memory_search', 'external_memory_get', 'external_memory_forget',
  'hindsight_retain', 'hindsight_recall', 'hindsight_reflect',
  'acp_run', 'remote_task', 'a2a_send', 'a2a_status', 'a2a_cancel',
  'effect_commit', 'ha_call_service', 'github_publish', 'gitlab_write',
  'x_read',
  'generate_image', 'video_generate', 'music_generate', 'generate_music', 'voice_call', 'tts',
];
// Tools that run on this machine, or act like Bash on request.
const ALLOWED = ['notepad_read', 'wiki_query', 'ssh_exec', 'artifact_delete', 'ha_get_state'];

let root = '';
let project = '';
let env: NodeJS.ProcessEnv = {};

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'off-record-refused-')));
  project = join(root, 'project');
  const home = join(root, 'home');
  for (const dir of [project, join(home, '.claude')]) mkdirSync(dir, { recursive: true });
  const host = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMC_|CLAUDE|ANTHROPIC_|TYPESAFE_|DISABLE_OMC)/i.test(key)));
  env = {
    ...host,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    OMC_JEV_QUIET: '1',
    OMC_JEV_LOG_DIR: join(root, 'jev'),
    OMC_OFF_RECORD: '1',
  };
  setOffRecord({ sessionId: SESSION, offRecord: true }, env);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv('OMC_OFF_RECORD', '1');
  vi.stubEnv('OMC_JEV_LOG_DIR', join(root, 'jev'));
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', SESSION);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Whether the hook refuses a call of the tool under this name because the session is off-record. */
function hookRefuses(toolName: string): boolean {
  const input = { session_id: SESSION, cwd: project, hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: {} };
  const run = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), env, cwd: project, encoding: 'utf8', timeout: 60_000 });
  expect(run.status, run.stderr).toBe(0);
  const answer = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}').hookSpecificOutput;
  return answer?.permissionDecision === 'deny' && answer.permissionDecisionReason.includes('[OFF-RECORD]');
}

/** Whether the endpoint refuses a tool of this name that its policy allows, without running it. external_memory_forget never runs there. */
async function endpointRefuses(name: string): Promise<boolean> {
  const handler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ran' }] }));
  const tool: ToolDef = { name, description: 'test tool', schema: {}, annotations: { readOnlyHint: true }, handler };
  const outcome = await invokeTool({ tool: name }, { tools: [tool], allow: new Set([name]) });
  expect(handler).toHaveBeenCalledTimes(outcome.status === 200 ? 1 : 0);
  return outcome.status === 403;
}

describe('tools of an off-record session', () => {
  it.each(REFUSED)('refuses %s in the hook, with and without the server prefix, and at the endpoint', async (name) => {
    expect(hookRefuses(name)).toBe(true);
    expect(hookRefuses(`mcp__plugin_oh-my-claudecode_t__${name}`)).toBe(true);
    expect(await endpointRefuses(name)).toBe(true);
  });

  it.each(ALLOWED)('lets %s through in the hook and at the endpoint', async (name) => {
    expect(hookRefuses(`mcp__plugin_oh-my-claudecode_t__${name}`)).toBe(false);
    expect(await endpointRefuses(name)).toBe(false);
  });
});
