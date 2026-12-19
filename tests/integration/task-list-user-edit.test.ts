// A list edit of the user (omc tasks done, drop, append) reaches the agent once: the next UserPromptSubmit of the main thread carries the
// edited list as a notice, with or without a mode keyword, and the mark of the notice keeps the next prompts free of it. Every scenario runs
// the hook as a child process, as Claude Code does; the edits go through the command, the agent's calls through the storage library.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import * as L from '../../scripts/lib/jev-task-list.mjs';
import { tasksCommand } from '../../src/cli/commands/tasks.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const hook = join(root, 'scripts', 'keyword-detector.mjs');
const SWITCHES = { OMC_TASK_LIST: '1' };
const NOTICE = 'The user edited the task list';
const LIST_TOOL = 'mcp__plugin_oh-my-claudecode_t__task_list';
const SLOW = 60_000;
const QUESTION = 'What does this function do?';
const RALPH = 'use ralph to fix this in src/app.ts';

const created: string[] = [];
let calls = 0;

interface Fixture { project: string; home: string; logs: string }

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'task-list-user-edit-'));
  created.push(dir);
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  return { project, home: join(dir, 'home'), logs: join(dir, 'logs') };
}

afterEach(() => {
  while (created.length) rmSync(created.pop(), { recursive: true, force: true });
});

const storageEnv = (f: Fixture) => ({ OMC_TASK_LIST: '1', OMC_TASK_LIST_LOG_DIR: f.logs });

// One list call of the main thread (or of an agent), saved by the storage library as the PostToolUse hook saves it.
function listCall(f: Fixture, sid: string, toolInput: Record<string, unknown>, agentId?: string) {
  calls += 1;
  L.recordListCall(
    { session_id: sid, tool_name: LIST_TOOL, tool_input: toolInput, tool_use_id: `tu-${calls}`, ...(agentId ? { agent_id: agentId } : {}) },
    storageEnv(f),
  );
}

// An edit of the user through the command, as `omc tasks <argv>` runs it.
const userEdit = (f: Fixture, sid: string, argv: string[]) => tasksCommand(argv, {
  session: sid,
  cwd: f.project,
  processEnv: storageEnv(f),
  settings: {},
});

// One UserPromptSubmit of the main thread; the context the hook adds is returned ('' when it adds none).
function prompt(f: Fixture, sid: string, text: string): string {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  for (const name of Object.keys(env)) if (/^(OMC_|DISABLE_OMC|CLAUDE_CODE_)/.test(name)) delete env[name];
  const input = { hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: f.project, prompt: text };
  const stdout = execFileSync(process.execPath, [hook], {
    cwd: f.project,
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { ...env, HOME: f.home, USERPROFILE: f.home, OMC_STATE_DIR: '', OMC_TASK_LIST_LOG_DIR: f.logs, ...SWITCHES },
    timeout: 20_000,
  });
  const parsed = JSON.parse(stdout.trim()) as { hookSpecificOutput?: { additionalContext?: string } };
  return parsed.hookSpecificOutput?.additionalContext ?? '';
}

const count = (text: string) => text.split(NOTICE).length - 1;

describe('task list edit of the user reaches the agent', () => {
  it('is printed once at the next prompt with or without a mode keyword, and the list it shows follows later agent calls', async () => {
    const f = makeFixture();
    const sid = 'user-edit-1';
    listCall(f, sid, { items: [
      { content: 'Alpha', status: 'in_progress', note: 'first' },
      { content: 'Beta', status: 'pending' },
      { content: 'Gamma', status: 'pending' },
    ] });

    const dropped = await userEdit(f, sid, ['drop', '2']);
    expect(dropped.code).toBe(0);

    const plain = prompt(f, sid, QUESTION);
    expect(count(plain)).toBe(1);
    expect(plain).toContain('1 abandoned');
    expect(count(prompt(f, sid, QUESTION))).toBe(0);

    expect((await userEdit(f, sid, ['done', '1'])).code).toBe(0);
    const keyword = prompt(f, sid, RALPH);
    expect(keyword.startsWith(NOTICE)).toBe(true);
    expect(count(keyword)).toBe(1);
    expect(count(prompt(f, sid, QUESTION))).toBe(0);
  }, SLOW);

  it('an agent call between the edit and the prompt does not spend the notice, and an append shows as a pending task', async () => {
    const f = makeFixture();
    const sid = 'user-edit-2';
    listCall(f, sid, { items: [{ content: 'Alpha', status: 'in_progress' }, { content: 'Beta', status: 'pending' }] });

    expect((await userEdit(f, sid, ['append', 'Write', 'docs'])).code).toBe(0);
    const main = L.readList(sid, L.MAIN, storageEnv(f));
    expect(main?.items).toHaveLength(3);
    expect(main?.items.at(-1)).toEqual({ content: 'Write docs', status: 'pending' });

    listCall(f, sid, { done: [1] });
    const context = prompt(f, sid, QUESTION);
    expect(count(context)).toBe(1);
    expect(context).toContain('Write docs');
    expect(count(prompt(f, sid, QUESTION))).toBe(0);
  }, SLOW);
});
