/**
 * Memory history wired into the hooks: session-start, keyword-detector and post-tool-verifier run as real processes, as Claude Code
 * runs them. OMC_HOME and CLAUDE_CONFIG_DIR point into a temporary directory. The switch is OMC_MEMORY_HISTORY, off unless set to 1.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readChanges } from '../../scripts/lib/memory-history.mjs';
import { nativeMemoryDir } from '../../scripts/lib/native-memory-dir.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NODE = process.execPath;

let box: string;
let home: string;
let config: string;
let omcHome: string;
let project: string;
let plain: string;
let saved: Record<string, string | undefined>;

/** The memory directory of a session directory, with CLAUDE_CONFIG_DIR and OMC_HOME of this test process. */
function memoryOf(directory: string): string {
  const dir = nativeMemoryDir(directory, process.env);
  if (dir === null) throw new Error('memory is off for this directory');
  return dir;
}

const historyRoot = (): string => join(omcHome, 'state', 'claude-memory-history');

/** Runs one hook script with the event on stdin, as Claude Code sends it. `switchValue` undefined leaves OMC_MEMORY_HISTORY unset. */
function runHook(script: string, input: Record<string, unknown>, switchValue: string | undefined, extra: Record<string, string> = {}): void {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: config,
    OMC_HOME: omcHome,
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_TEAM_WORKER: '',
    OMC_STATE_DIR: '',
    CLAUDE_PLUGIN_ROOT: '',
    CLAUDE_PROJECT_DIR: '',
    OMC_HOOK_BACKGROUND_CHILD: '',
    ...extra,
  };
  if (switchValue === undefined) delete env.OMC_MEMORY_HISTORY;
  else env.OMC_MEMORY_HISTORY = switchValue;
  const result = spawnSync(NODE, [join(REPO_ROOT, 'scripts', script)], {
    cwd: input.cwd as string,
    input: JSON.stringify(input),
    encoding: 'utf8',
    env,
    timeout: 30_000,
  });
  expect(result.status, result.stderr).toBe(0);
}

const start = (directory: string, sessionId: string) => ({ hook_event_name: 'SessionStart', cwd: directory, session_id: sessionId, source: 'startup' });

/** PostToolUse of a Write that created `file`: the result names no earlier text, so the change is certain. */
const writeCreate = (directory: string, sessionId: string, file: string, content = 'rule\n') => ({
  hook_event_name: 'PostToolUse',
  cwd: directory,
  session_id: sessionId,
  tool_name: 'Write',
  tool_input: { file_path: file, content },
  tool_response: { type: 'create', filePath: file, content },
});

const bashCall = (directory: string, sessionId: string, command: string) => ({
  hook_event_name: 'PostToolUse',
  cwd: directory,
  session_id: sessionId,
  tool_name: 'Bash',
  tool_input: { command },
  tool_response: { stdout: '', stderr: '', interrupted: false, isImage: false },
});

function writeMemory(dir: string, name: string, text: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, text);
  return file;
}

beforeEach(() => {
  box = mkdtempSync(join(tmpdir(), 'omc-memory-history-hooks-'));
  home = join(box, 'home');
  config = join(box, 'config');
  omcHome = join(box, 'omc');
  project = join(box, 'project');
  plain = join(box, 'plain');
  for (const dir of [home, config, omcHome, project, plain]) mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
  saved = { OMC_HOME: process.env.OMC_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.OMC_HOME = omcHome;
  process.env.CLAUDE_CONFIG_DIR = config;
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(box, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('memory history in the hooks, as real processes', () => {
  it('a Write to MEMORY.md with the switch on records one certain row with the session id', () => {
    runHook('session-start.mjs', start(project, 'sess-start'), '1');
    const file = writeMemory(memoryOf(project), 'MEMORY.md', 'rule\n');
    runHook('post-tool-verifier.mjs', writeCreate(project, 'sess-write', file), '1');

    const rows = readChanges(memoryOf(project));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session: 'sess-write', certain: true, event: 'tool' });
    expect(rows[0].files).toEqual([expect.objectContaining({ name: 'MEMORY.md', kind: 'create' })]);
  });

  it.each([['unset', undefined], ['0', '0']] as const)('with the switch %s no history directory is created', (_label, value) => {
    runHook('session-start.mjs', start(project, 'sess-off'), value);
    const file = writeMemory(memoryOf(project), 'MEMORY.md', 'rule\n');
    runHook('post-tool-verifier.mjs', writeCreate(project, 'sess-off', file), value);
    expect(existsSync(historyRoot())).toBe(false);
  });

  it('in a directory without git the switch decides the same way', () => {
    runHook('session-start.mjs', start(plain, 'sess-plain-off'), '0');
    const offFile = writeMemory(memoryOf(plain), 'MEMORY.md', 'rule\n');
    runHook('post-tool-verifier.mjs', writeCreate(plain, 'sess-plain-off', offFile), '0');
    expect(existsSync(historyRoot())).toBe(false);

    runHook('session-start.mjs', start(plain, 'sess-plain-on'), '1');
    const onFile = writeMemory(memoryOf(plain), 'NOTES.md', 'note\n');
    runHook('post-tool-verifier.mjs', writeCreate(plain, 'sess-plain-on', onFile, 'note\n'), '1');
    const rows = readChanges(memoryOf(plain));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session: 'sess-plain-on', certain: true });
  });

  it('a hook run as a detached background child with the switch on writes nothing', () => {
    const background = { OMC_HOOK_BACKGROUND_CHILD: '1' };
    runHook('session-start.mjs', start(project, 'sess-child'), '1', background);
    const file = writeMemory(memoryOf(project), 'MEMORY.md', 'rule\n');
    runHook('post-tool-verifier.mjs', writeCreate(project, 'sess-child', file), '1', background);
    expect(existsSync(historyRoot())).toBe(false);
  });

  it('a change made by a Bash call is recorded as uncertain', () => {
    writeMemory(memoryOf(project), 'MEMORY.md', 'A\n');
    runHook('session-start.mjs', start(project, 'sess-bash-start'), '1');
    writeMemory(memoryOf(project), 'MEMORY.md', 'A\nB\n');
    runHook('post-tool-verifier.mjs', bashCall(project, 'sess-bash', 'echo B >> MEMORY.md'), '1');

    const rows = readChanges(memoryOf(project));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session: 'sess-bash', certain: false, event: 'tool' });
    expect(rows[0].files).toEqual([expect.objectContaining({ name: 'MEMORY.md', kind: 'edit' })]);
  });

  it('a change made from outside between two commands is recorded at the next user prompt', () => {
    writeMemory(memoryOf(project), 'MEMORY.md', 'A\n');
    runHook('session-start.mjs', start(project, 'sess-ext-start'), '1');
    writeMemory(memoryOf(project), 'MEMORY.md', 'A\nX\n');
    runHook('keyword-detector.mjs', { hook_event_name: 'UserPromptSubmit', cwd: project, session_id: 'sess-prompt', prompt: 'hello there' }, '1');

    const rows = readChanges(memoryOf(project));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session: 'sess-prompt', certain: false, event: 'prompt' });
  });
});
