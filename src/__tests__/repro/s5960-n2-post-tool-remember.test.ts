import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { provisionStandaloneStateLockBridge } from '../../installer/index.js';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';
import { copyHookLibDir } from '../helpers/hook-lib.js';

// The remember tags of a subagent's final report are saved once, by the SubagentStop hook (scripts/subagent-tracker.mjs), for a
// foreground and a background agent alike. The PostToolUse hook (scripts/post-tool-verifier.mjs) saves none. The hooks run as real
// processes with a JSON payload on stdin. The Priority Context is read through the built notepad module the hooks load (dist/hooks/notepad/index.js).
const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const VERIFIER = join(REPO_ROOT, 'scripts', 'post-tool-verifier.mjs');
const TRACKER = join(REPO_ROOT, 'scripts', 'subagent-tracker.mjs');
const NOTEPAD_MODULE = join(REPO_ROOT, 'dist', 'hooks', 'notepad', 'index.js');
const SESSION = 'repro-s5960-n2-d00875';
const OFF_SESSION = 'repro-s5960-n2-off';
const AGENT_TYPE = 'oh-my-claudecode:executor';
const OLD_PRIORITY = 'OLD PRIORITY FACT kept by the user';
const AGENT_PRIORITY = 'NEW PRIORITY FROM AGENT OUTPUT';
const AGENT_NOTE = 'AGENT WORKING NOTE';
const SECOND_NOTE = 'ANOTHER AGENT SCRATCH NOTE';
const PROMPT_NOTE = 'PROMPT ONLY NOTE FROM THE CALLER';
const MULTI_NOTE = 'first line "quoted"\nsecond line';
const INVENTED_TOKEN = 'ghp_REPROFAKE0123456789ABCD';
// A stored secret value that no high-confidence pattern recognizes.
const STORED_VALUE = 'tangerine-orbit-48213';
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'repro',
  GIT_AUTHOR_EMAIL: 'repro@example.invalid',
  GIT_COMMITTER_NAME: 'repro',
  GIT_COMMITTER_EMAIL: 'repro@example.invalid',
};

type NotepadModule = {
  initNotepad: (directory: string) => boolean;
  setPriorityContext: (directory: string, content: string) => unknown;
  readNotepad: (directory: string) => string | null;
};

let root: string;
let home: string;

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 's5960-n2-rem-')));
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function loadNotepad(): Promise<NotepadModule> {
  return (await import(pathToFileURL(NOTEPAD_MODULE).href)) as NotepadModule;
}

function hookEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '',
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    ...extra,
  };
}

// The SubagentStop hook as the host starts it when an agent stops. The answer is the last line of stdout.
function runStop(repo: string, stop: Record<string, unknown>, extra: Record<string, string> = {}) {
  const payload = JSON.stringify({ session_id: SESSION, cwd: repo, agent_type: AGENT_TYPE, ...stop });
  return spawnSync(process.execPath, [TRACKER, 'stop'], {
    input: payload,
    env: hookEnv(extra),
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 30_000,
  });
}

function stopAnswer(result: ReturnType<typeof runStop>): Record<string, unknown> {
  const lines = (result.stdout ?? '').trim().split('\n');
  return JSON.parse(lines[lines.length - 1] ?? '{}') as Record<string, unknown>;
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
    env: hookEnv(),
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

// The verifier after the launch of a background agent: the result carries the launch only, and the report comes with the stop of the agent.
function runVerifierAfterBackgroundLaunch(repo: string, agentId: string) {
  const payload = JSON.stringify({
    session_id: SESSION,
    cwd: repo,
    tool_name: 'Agent',
    tool_input: { subagent_type: 'executor', prompt: `<remember>${AGENT_NOTE}</remember>`, run_in_background: true },
    tool_response: { status: 'async_launched', agentId, content: [{ type: 'text', text: `Async agent launched.\n<remember>${AGENT_NOTE}</remember>` }] },
  });
  return spawnSync(process.execPath, [VERIFIER], {
    input: payload,
    env: hookEnv(),
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 20_000,
  });
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe('[D00875] remember tags of a subagent report', () => {
  it('[D00875] a priority tag of the final report is added under the user Priority Context', async () => {
    const { dir, notepad } = await repoWithPriority('d00875-replace');
    runStop(dir, { agent_id: 'repro-priority', last_assistant_message: `done\n<remember priority>${AGENT_PRIORITY}</remember>` });
    const content = notepad.readNotepad(dir) ?? '';
    expect(content, 'the user Priority Context entry must survive an agent priority tag').toContain(OLD_PRIORITY);
    expect(content, 'the priority tag of the final report must be saved').toContain(AGENT_PRIORITY);
  }, 60_000);

  it('[D00875] each regular tag of the final report is saved once, framed as untrusted agent output', async () => {
    const { dir, notepad } = await repoWithPriority('d00875-frame');
    runStop(dir, {
      agent_id: 'repro-frame',
      last_assistant_message: `done\n<remember>${AGENT_NOTE}</remember>\n<remember>${SECOND_NOTE}</remember>`,
    });
    const content = notepad.readNotepad(dir) ?? '';
    expect(occurrences(content, AGENT_NOTE), 'the first tag must be saved once').toBe(1);
    expect(occurrences(content, SECOND_NOTE), 'the second tag must be saved once').toBe(1);
    expect(content, 'stored agent text must be framed as untrusted content').toMatch(/untrusted agent output from oh-my-claudecode:executor/);
  }, 60_000);

  it('[D00875] a stop hook that runs again for the same report saves nothing new', async () => {
    const { dir, notepad } = await repoWithPriority('d00875-repeat');
    const stop = { agent_id: 'repro-repeat', last_assistant_message: `done\n<remember>${AGENT_NOTE}</remember>` };
    runStop(dir, stop);
    runStop(dir, stop);
    expect(occurrences(notepad.readNotepad(dir) ?? '', AGENT_NOTE)).toBe(1);
  }, 60_000);

  it('[D00875] the PostToolUse hook saves no tag of a Task result, so the stop is the only path', async () => {
    const { dir, notepad } = await repoWithPriority('d00875-single-path');
    runVerifierAfterTask(dir, `done\n<remember>${AGENT_NOTE}</remember>`);
    expect(occurrences(notepad.readNotepad(dir) ?? '', AGENT_NOTE), 'the Task result must not save a tag').toBe(0);
    runStop(dir, { agent_id: 'repro-single', last_assistant_message: `done\n<remember>${AGENT_NOTE}</remember>` });
    expect(occurrences(notepad.readNotepad(dir) ?? '', AGENT_NOTE), 'the stop saves the tag once').toBe(1);
  }, 60_000);

  it('a background agent saves its tags when it stops, not at its launch', async () => {
    const { dir, notepad } = await repoWithPriority('d00875-background');
    const launch = runVerifierAfterBackgroundLaunch(dir, 'repro-background');
    expect(launch.status, 'the launch hook must exit cleanly').toBe(0);
    expect(occurrences(notepad.readNotepad(dir) ?? '', AGENT_NOTE), 'the launch of a background agent must not save its tag').toBe(0);
    runStop(dir, { agent_id: 'repro-background', last_assistant_message: `done\n<remember>${AGENT_NOTE}</remember>` });
    expect(occurrences(notepad.readNotepad(dir) ?? '', AGENT_NOTE), 'the stop of the background agent saves the tag once').toBe(1);
  }, 60_000);

  it('[D00875] a stop blocked by the verdict gate saves nothing; the stop that follows saves the report once', async () => {
    const { dir, notepad } = await repoWithPriority('d00875-blocked');
    const gate = { OMC_VERDICT_GATE: '1', OMC_VERDICT_GATE_AGENTS: 'executor' };
    const message = `done\n<remember>${AGENT_NOTE}</remember>`;
    const blocked = runStop(dir, { agent_id: 'repro-blocked', last_assistant_message: message }, gate);
    expect(stopAnswer(blocked).decision, 'the verdict gate must block the first stop').toBe('block');
    expect(occurrences(notepad.readNotepad(dir) ?? '', AGENT_NOTE)).toBe(0);
    const stop = { agent_id: 'repro-blocked', stop_hook_active: true, last_assistant_message: message };
    runStop(dir, stop, gate);
    runStop(dir, stop, gate);
    expect(occurrences(notepad.readNotepad(dir) ?? '', AGENT_NOTE)).toBe(1);
  }, 120_000);

  it('[D00875] a high-confidence secret in a tag is masked before the note is written', async () => {
    const { dir, notepad } = await repoWithPriority('d00875-mask');
    runStop(dir, {
      agent_id: 'repro-mask',
      last_assistant_message: `done\n<remember>deploy token ${INVENTED_TOKEN} is not needed</remember>`,
    });
    const content = notepad.readNotepad(dir) ?? '';
    expect(content, 'the note itself must be saved').toContain('is not needed');
    expect(content, 'the secret must not reach the notepad').not.toContain(INVENTED_TOKEN);
  }, 60_000);

  it('[D00875] an off-record session saves no tag; a session without the marker does', async () => {
    const { dir, notepad } = await repoWithPriority('d00875-off-record');
    const offEnv = hookEnv({ OMC_OFF_RECORD: '1' });
    setOffRecord({ sessionId: OFF_SESSION, offRecord: true }, offEnv);
    const message = `done\n<remember>${AGENT_NOTE}</remember>`;
    runStop(dir, { session_id: OFF_SESSION, agent_id: 'repro-off', last_assistant_message: message }, { OMC_OFF_RECORD: '1' });
    expect(occurrences(notepad.readNotepad(dir) ?? '', AGENT_NOTE), 'the off-record session must save nothing').toBe(0);
    runStop(dir, { session_id: 'repro-s5960-n2-on', agent_id: 'repro-on', last_assistant_message: message }, { OMC_OFF_RECORD: '1' });
    expect(occurrences(notepad.readNotepad(dir) ?? '', AGENT_NOTE), 'a session on the record saves the tag').toBe(1);
  }, 120_000);
});

function gitIn(cwd: string, args: string[]) {
  return spawnSync('git', args, { cwd, env: { ...process.env, ...GIT_IDENTITY }, encoding: 'utf8', stdio: 'pipe' });
}

describe('remember tags of a subagent report: worktree, retried save, and secret store', () => {
  it('an agent in a worktree of the project saves its note to the notepad of the project', async () => {
    const repo = join(root, 'worktree-project');
    mkdirSync(repo, { recursive: true });
    expect(gitIn(repo, ['init', '-q']).status).toBe(0);
    writeFileSync(join(repo, 'README.md'), 'worktree project\n');
    expect(gitIn(repo, ['add', 'README.md']).status).toBe(0);
    expect(gitIn(repo, ['commit', '-q', '-m', 'initial']).status).toBe(0);
    const notepad = await loadNotepad();
    notepad.initNotepad(repo);
    const worktree = join(repo, '.claude', 'worktrees', 'agent-repro-worktree');
    expect(gitIn(repo, ['worktree', 'add', '-q', '--detach', worktree]).status).toBe(0);

    runStop(worktree, { agent_id: 'repro-worktree', last_assistant_message: `done\n<remember>${AGENT_NOTE}</remember>` }, { CLAUDE_PROJECT_DIR: repo });

    expect(occurrences(notepad.readNotepad(repo) ?? '', AGENT_NOTE), 'the note must reach the notepad of the project').toBe(1);
    expect(existsSync(join(worktree, '.omc', 'notepad.md')), 'the worktree must not get a notepad of its own').toBe(false);
  }, 120_000);

  it('a note whose save failed is saved when the stop hook runs again for the same report', async () => {
    const { dir, notepad } = await repoWithPriority('d00875-retry');
    const file = join(dir, '.omc', 'notepad.md');
    const intact = readFileSync(file, 'utf8');
    expect(intact).toContain('## Working Memory');
    // Without its section the Working Memory entry cannot be written: the first save fails.
    writeFileSync(file, intact.replace('## Working Memory', '## Renamed Memory'));
    const stop = { agent_id: 'repro-retry', last_assistant_message: `done\n<remember>${AGENT_NOTE}</remember>` };
    runStop(dir, stop);
    expect(occurrences(notepad.readNotepad(dir) ?? '', AGENT_NOTE)).toBe(0);

    writeFileSync(file, intact);
    runStop(dir, stop);
    expect(occurrences(notepad.readNotepad(dir) ?? '', AGENT_NOTE), 'the retried stop must save the note').toBe(1);
  }, 120_000);

  it('an unreadable secret store stops the save of a note', async () => {
    const { dir, notepad } = await repoWithPriority('d00875-unreadable-store');
    const omcHome = join(root, 'unreadable-store-omc-home');
    mkdirSync(join(omcHome, 'secrets'), { recursive: true });
    writeFileSync(join(omcHome, 'secrets', 'store.json'), '{ not json');
    runStop(dir, { agent_id: 'repro-unreadable', last_assistant_message: `done\n<remember>${AGENT_NOTE}</remember>` }, { OMC_HOME: omcHome, OMC_ENABLE_TOOLS: 'secrets' });
    expect(occurrences(notepad.readNotepad(dir) ?? '', AGENT_NOTE), 'no note is saved while the secret store cannot be read').toBe(0);
  }, 60_000);

  it('a stored secret value with no known pattern is masked in the note', async () => {
    const { dir, notepad } = await repoWithPriority('d00875-stored-value');
    const omcHome = join(root, 'stored-value-omc-home');
    mkdirSync(join(omcHome, 'secrets'), { recursive: true });
    writeFileSync(join(omcHome, 'secrets', 'store.json'), JSON.stringify({
      version: 1,
      entries: [{ name: 'REPRO_OPAQUE', kind: 'protected', value: STORED_VALUE, allowedHosts: [], updatedAt: '2026-12-25T00:00:00.000Z' }],
      requests: [],
      nonces: [],
    }));
    runStop(dir, {
      agent_id: 'repro-stored-value',
      last_assistant_message: `done\n<remember>the staging login uses ${STORED_VALUE} for the demo</remember>`,
    }, { OMC_HOME: omcHome, OMC_ENABLE_TOOLS: 'secrets' });
    const content = notepad.readNotepad(dir) ?? '';
    expect(content, 'the rest of the note must be saved').toContain('the staging login uses');
    expect(content, 'the stored value must not reach the notepad').not.toContain(STORED_VALUE);
  }, 60_000);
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

  function runTemplateAfterAgent(
    repo: string,
    toolResponse: unknown,
    { sessionId = SESSION, env = {} }: { sessionId?: string; env?: Record<string, string> } = {},
  ) {
    const payload = JSON.stringify({
      session_id: sessionId,
      cwd: repo,
      tool_name: 'Agent',
      tool_input: { subagent_type: 'executor', prompt: 'repro' },
      tool_response: toolResponse,
    });
    return spawnSync(process.execPath, [templateHook], {
      input: payload,
      env: { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, ...env },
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

  it('an off-record session saves no tag through the template hook; a session on the record does', () => {
    const dir = freshRepo('template-off-record');
    const env = { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: join(root, 'template-off-record-jev') };
    expect(setOffRecord({ sessionId: OFF_SESSION, offRecord: true }, env)).toBe(true);
    const response = { prompt: 'repro', content: [{ type: 'text', text: `done\n<remember>${AGENT_NOTE}</remember>` }] };
    runTemplateAfterAgent(dir, response, { sessionId: OFF_SESSION, env });
    expect(notepadOf(dir), 'an off-record session must save no tag').not.toContain(AGENT_NOTE);
    runTemplateAfterAgent(dir, response, { env });
    expect(notepadOf(dir), 'a session on the record must save the tag').toContain(AGENT_NOTE);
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
