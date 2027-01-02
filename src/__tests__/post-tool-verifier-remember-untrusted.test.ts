import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The <remember> tags of a subagent's final report are saved by the SubagentStop hook (scripts/subagent-tracker.mjs). The
// PostToolUse verifier (scripts/post-tool-verifier.mjs) saves none. The hooks run as real processes with a JSON payload on stdin.
// The Priority Context is read and written through the built notepad module the hooks load (dist/hooks/notepad/index.js).
const REPO_ROOT = resolve(__dirname, '..', '..');
const VERIFIER = join(REPO_ROOT, 'scripts', 'post-tool-verifier.mjs');
const TRACKER = join(REPO_ROOT, 'scripts', 'subagent-tracker.mjs');
const NOTEPAD_MODULE = join(REPO_ROOT, 'dist', 'hooks', 'notepad', 'index.js');
const SESSION = 'subagent-stop-remember-untrusted';
const AGENT_ID = 'remember-untrusted-agent';
const AGENT_TYPE = 'oh-my-claudecode:executor';
const OLD_PRIORITY = 'OLD PRIORITY FACT kept by the user';
const AGENT_PRIORITY = 'NEW PRIORITY FROM AGENT OUTPUT';
const AGENT_NOTE = 'AGENT WORKING NOTE';
const PROMPT_NOTE = 'PROMPT ONLY NOTE FROM THE CALLER';
const MULTI_NOTE = 'first line "quoted"\nsecond line';

type NotepadModule = {
  initNotepad: (directory: string) => boolean;
  setPriorityContext: (directory: string, content: string) => unknown;
  readNotepad: (directory: string) => string | null;
};

let root: string;
let home: string;

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'subagent-stop-remember-')));
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function hookEnv(extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...extra };
}

async function loadNotepad(): Promise<NotepadModule> {
  return (await import(pathToFileURL(NOTEPAD_MODULE).href)) as NotepadModule;
}

// The verifier as the hook starts it, after a Task call whose output carries remember tags.
function runVerifierAfterTask(repo: string, output: unknown) {
  const payload = JSON.stringify({
    session_id: SESSION,
    cwd: repo,
    tool_name: 'Task',
    tool_input: { subagent_type: 'executor', prompt: 'remember tags' },
    tool_response: output,
  });
  return spawnSync(process.execPath, [VERIFIER], {
    input: payload,
    env: hookEnv(),
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 20_000,
  });
}

// The SubagentStop hook as the host starts it when the agent stops. Its remember tags come from last_assistant_message.
function runSubagentStop(repo: string, stop: Record<string, unknown>, extra: Record<string, string> = {}) {
  const payload = JSON.stringify({
    hook_event_name: 'SubagentStop',
    stop_hook_active: false,
    session_id: SESSION,
    cwd: repo,
    agent_id: AGENT_ID,
    agent_type: AGENT_TYPE,
    ...stop,
  });
  return spawnSync(process.execPath, [TRACKER, 'stop'], {
    input: payload,
    env: hookEnv(extra),
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 30_000,
  });
}

// A repository whose notepad holds one Priority Context entry, written by the user.
async function repoWithPriority(name: string): Promise<{ dir: string; notepad: NotepadModule }> {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  const notepad = await loadNotepad();
  notepad.initNotepad(dir);
  notepad.setPriorityContext(dir, OLD_PRIORITY);
  return { dir, notepad };
}

// Runs fn with the memory switch and the home directory set in this process, as the notepad module reads them, then restores them.
async function withMemoryEnv<T>(memory: boolean, fn: () => Promise<T>): Promise<T> {
  const names = ['OMC_MEMORY', 'HOME', 'USERPROFILE'] as const;
  const saved = names.map((name) => process.env[name]);
  process.env.OMC_MEMORY = memory ? '1' : '';
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return await fn();
  } finally {
    names.forEach((name, index) => {
      const value = saved[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
  }
}

describe('remember tags of a subagent report', () => {
  it('a working note of a subagent report is marked with its session only under OMC_MEMORY=1', async () => {
    await withMemoryEnv(true, async () => {
      const { dir, notepad } = await repoWithPriority('working-note-marked');
      runSubagentStop(dir, { last_assistant_message: `done\n<remember>${AGENT_NOTE}</remember>` }, { OMC_MEMORY: '1' });
      const content = notepad.readNotepad(dir) ?? '';
      expect(content, 'the working note must carry the session marker above its frame').toContain(
        `<!-- S:${SESSION} -->\n[untrusted agent output from ${AGENT_TYPE}]`,
      );
    });
  }, 60_000);

  it('a working note of a subagent report carries no session marker without OMC_MEMORY=1', async () => {
    await withMemoryEnv(false, async () => {
      const { dir, notepad } = await repoWithPriority('working-note-unmarked');
      runSubagentStop(dir, { last_assistant_message: `done\n<remember>${AGENT_NOTE}</remember>` });
      const content = notepad.readNotepad(dir) ?? '';
      expect(content, 'the working note must be saved').toContain(AGENT_NOTE);
      expect(content, 'no session marker without the memory switch').not.toContain('<!-- S:');
    });
  }, 60_000);

  it('a priority note of a subagent report carries no session marker under OMC_MEMORY=1', async () => {
    await withMemoryEnv(true, async () => {
      const { dir, notepad } = await repoWithPriority('priority-unmarked');
      runSubagentStop(dir, { last_assistant_message: `done\n<remember priority>${AGENT_PRIORITY}</remember>` }, { OMC_MEMORY: '1' });
      const priority = (notepad.readNotepad(dir) ?? '').split('## Working Memory')[0];
      expect(priority, 'the agent priority note must be in Priority Context').toContain(AGENT_PRIORITY);
      expect(priority, 'Priority Context entries carry no session marker').not.toContain('<!-- S:');
    });
  }, 60_000);

  it('a priority tag of the final report does not replace the whole Priority Context', async () => {
    const { dir, notepad } = await repoWithPriority('priority-kept');
    runSubagentStop(dir, { last_assistant_message: `done\n<remember priority>${AGENT_PRIORITY}</remember>` });
    const content = notepad.readNotepad(dir) ?? '';
    expect(content, 'the agent priority note must be in the notepad file').toContain(AGENT_PRIORITY);
    expect(content, 'the user Priority Context entry must survive an agent priority tag').toContain(OLD_PRIORITY);
  }, 60_000);

  it('agent remember text is stored with its source and an untrusted frame', async () => {
    const { dir, notepad } = await repoWithPriority('working-memory-frame');
    runSubagentStop(dir, {
      last_assistant_message: `done\n<remember priority>${AGENT_PRIORITY}</remember>\n<remember>${AGENT_NOTE}</remember>`,
    });
    const content = notepad.readNotepad(dir) ?? '';
    expect(content, 'agent text must be stored').toContain(AGENT_NOTE);
    expect(content, 'stored agent text must name its source').toContain(`untrusted agent output from ${AGENT_TYPE}`);
    expect(content, 'stored agent text must be framed as untrusted content').toMatch(/untrusted/i);
  }, 60_000);

  it('a remember tag that only the Task prompt carries is not saved, and the verifier saves no tag of a Task result', async () => {
    const { dir, notepad } = await repoWithPriority('prompt-only');
    const before = notepad.readNotepad(dir);
    runVerifierAfterTask(dir, {
      prompt: `<remember>${PROMPT_NOTE}</remember>`,
      content: [{ type: 'text', text: `done\n<remember>${AGENT_NOTE}</remember>` }],
    });
    expect(notepad.readNotepad(dir), 'the verifier must save no tag of a Task result').toBe(before);

    runSubagentStop(dir, { last_assistant_message: `done\n<remember>${AGENT_NOTE}</remember>` });
    const content = notepad.readNotepad(dir) ?? '';
    expect(content, 'the agent report must be saved').toContain(AGENT_NOTE);
    expect(content, 'the prompt of the Task call must not be stored').not.toContain(PROMPT_NOTE);
  }, 60_000);

  it('a multi-line note from the final report keeps its line ends and quotes', async () => {
    const { dir, notepad } = await repoWithPriority('multi-line');
    runSubagentStop(dir, { last_assistant_message: `done\n<remember>${MULTI_NOTE}</remember>` });
    const content = notepad.readNotepad(dir) ?? '';
    expect(content, 'the note must keep its real line end and quotes').toContain(MULTI_NOTE);
    expect(content, 'the note must not hold escaped quotes').not.toContain(String.raw`first line \"quoted\"`);
  }, 60_000);
});
