import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { provisionStandaloneStateLockBridge } from '../../installer/index.js';
import { copyHookLibDir } from '../helpers/hook-lib.js';

// Repro of the post-tool-verifier remember-tag gap (zakres PR, linie 105-137, D00875). The hook runs as a real process with a JSON payload on stdin.
// The Priority Context is read and written through the built notepad module the hook itself loads (dist/hooks/notepad/index.js).
const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const VERIFIER = join(REPO_ROOT, 'scripts', 'post-tool-verifier.mjs');
const NOTEPAD_MODULE = join(REPO_ROOT, 'dist', 'hooks', 'notepad', 'index.js');
const SESSION = 'repro-s5960-n2-d00875';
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
  root = mkdtempSync(join(tmpdir(), 's5960-n2-rem-'));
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
function runVerifierAfterTask(repo: string, output: string) {
  const payload = JSON.stringify({
    session_id: SESSION,
    cwd: repo,
    tool_name: 'Task',
    tool_input: { subagent_type: 'executor', prompt: 'repro' },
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
  spawnSync('git', ['init', '-q'], { cwd: dir, stdio: 'pipe' });
  const notepad = await loadNotepad();
  notepad.initNotepad(dir);
  notepad.setPriorityContext(dir, OLD_PRIORITY);
  return { dir, notepad };
}

describe('[D00875] remember tags from agent output', () => {
  it('[D00875] a priority tag from agent output does not replace the whole Priority Context', async () => {
    const { dir, notepad } = await repoWithPriority('d00875-replace');
    runVerifierAfterTask(dir, `done\n<remember priority>${AGENT_PRIORITY}</remember>`);
    const content = notepad.readNotepad(dir) ?? '';
    expect(content, 'the user Priority Context entry must survive an agent priority tag').toContain(OLD_PRIORITY);
  }, 30_000);

  it('[D00875] agent remember text is stored with its source and an untrusted frame', async () => {
    const { dir, notepad } = await repoWithPriority('d00875-frame');
    runVerifierAfterTask(dir, `done\n<remember priority>${AGENT_PRIORITY}</remember>\n<remember>${AGENT_NOTE}</remember>`);
    const content = notepad.readNotepad(dir) ?? '';
    expect(content, 'agent text must be stored').toContain(AGENT_NOTE);
    expect(content, 'stored agent text must be framed as untrusted content').toMatch(/untrusted/i);
  }, 30_000);
});

// The standalone hook (templates/hooks/post-tool-use.mjs) installed without the plugin, with its own copy of scripts/lib.
describe('remember tags from agent results in the standalone template hook', () => {
  let templateHook: string;

  beforeAll(() => {
    const templateRoot = join(root, 'template');
    copyHookLibDir(join(templateRoot, 'hooks', 'lib'));
    cpSync(join(REPO_ROOT, 'templates', 'hooks'), join(templateRoot, 'hooks'), { recursive: true });
    provisionStandaloneStateLockBridge(REPO_ROOT, join(templateRoot, 'hooks', 'lib', 'state-lock.mjs'));
    templateHook = join(templateRoot, 'hooks', 'post-tool-use.mjs');
  });

  function runTemplateAfterAgent(repo: string, toolResponse: unknown) {
    const payload = JSON.stringify({
      session_id: SESSION,
      cwd: repo,
      tool_name: 'Agent',
      tool_input: { subagent_type: 'executor', prompt: 'repro' },
      tool_response: toolResponse,
    });
    return spawnSync(process.execPath, [templateHook], {
      input: payload,
      env: { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home },
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 60_000,
    });
  }

  function freshRepo(name: string): string {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: dir, stdio: 'pipe' });
    return dir;
  }

  function notepadOf(dir: string): string {
    const file = join(dir, '.omc', 'notepad.md');
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  }

  it('a remember tag that only the prompt of the result carries stays out of the notepad', () => {
    const dir = freshRepo('template-prompt-only');
    runTemplateAfterAgent(dir, {
      prompt: `<remember>${PROMPT_NOTE}</remember>`,
      content: [{ type: 'text', text: `done\n<remember>${AGENT_NOTE}</remember>` }],
    });
    const notepad = notepadOf(dir);
    expect(notepad, 'the agent text must be stored').toContain(AGENT_NOTE);
    expect(notepad, 'the prompt of the result must not be stored').not.toContain(PROMPT_NOTE);
  }, 60_000);

  it('a multi-line note from the content text keeps its line ends and quotes', () => {
    const dir = freshRepo('template-multi-line');
    runTemplateAfterAgent(dir, {
      prompt: 'repro',
      content: [{ type: 'text', text: `done\n<remember>${MULTI_NOTE}</remember>` }],
    });
    const notepad = notepadOf(dir);
    expect(notepad, 'the note must keep its real line end and quotes').toContain(MULTI_NOTE);
    expect(notepad, 'the note must not hold escaped quotes').not.toContain(String.raw`first line \"quoted\"`);
  }, 60_000);
});
