import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The post-tool verifier stores <remember> tags of agent output. The hook runs as a real process with a JSON payload on stdin.
// The Priority Context is read and written through the built notepad module the hook itself loads (dist/hooks/notepad/index.js).
const REPO_ROOT = resolve(__dirname, '..', '..');
const VERIFIER = join(REPO_ROOT, 'scripts', 'post-tool-verifier.mjs');
const NOTEPAD_MODULE = join(REPO_ROOT, 'dist', 'hooks', 'notepad', 'index.js');
const SESSION = 'post-tool-verifier-remember-untrusted';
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
  root = mkdtempSync(join(tmpdir(), 'post-tool-verifier-remember-'));
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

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
    env: { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') },
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 20_000,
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

describe('remember tags from agent output', () => {
  it('a priority tag from agent output does not replace the whole Priority Context', async () => {
    const { dir, notepad } = await repoWithPriority('priority-kept');
    runVerifierAfterTask(dir, `done\n<remember priority>${AGENT_PRIORITY}</remember>`);
    const content = notepad.readNotepad(dir) ?? '';
    expect(content, 'the agent priority note must be in the notepad file').toContain(AGENT_PRIORITY);
    expect(content, 'the user Priority Context entry must survive an agent priority tag').toContain(OLD_PRIORITY);
  }, 30_000);

  it('agent remember text is stored with its source and an untrusted frame', async () => {
    const { dir, notepad } = await repoWithPriority('working-memory-frame');
    runVerifierAfterTask(dir, `done\n<remember priority>${AGENT_PRIORITY}</remember>\n<remember>${AGENT_NOTE}</remember>`);
    const content = notepad.readNotepad(dir) ?? '';
    expect(content, 'agent text must be stored').toContain(AGENT_NOTE);
    expect(content, 'stored agent text must name its source').toContain('untrusted agent output from Task');
    expect(content, 'stored agent text must be framed as untrusted content').toMatch(/untrusted/i);
  }, 30_000);

  it('a remember tag that only the prompt of an object result carries stays out of the notepad', async () => {
    const { dir, notepad } = await repoWithPriority('object-prompt-only');
    runVerifierAfterTask(dir, {
      prompt: `<remember>${PROMPT_NOTE}</remember>`,
      content: [{ type: 'text', text: `done\n<remember>${AGENT_NOTE}</remember>` }],
    });
    const content = notepad.readNotepad(dir) ?? '';
    expect(content, 'the agent text must be stored').toContain(AGENT_NOTE);
    expect(content, 'the prompt of the result must not be stored').not.toContain(PROMPT_NOTE);
  }, 30_000);

  it('a multi-line note from the content text keeps its line ends and quotes', async () => {
    const { dir, notepad } = await repoWithPriority('object-multi-line');
    runVerifierAfterTask(dir, {
      prompt: 'remember tags',
      content: [{ type: 'text', text: `done\n<remember>${MULTI_NOTE}</remember>` }],
    });
    const content = notepad.readNotepad(dir) ?? '';
    expect(content, 'the note must keep its real line end and quotes').toContain(MULTI_NOTE);
    expect(content, 'the note must not hold escaped quotes').not.toContain(String.raw`first line \"quoted\"`);
  }, 30_000);
});
