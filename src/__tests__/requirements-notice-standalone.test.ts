import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
// @ts-expect-error Local hook helper is a JS module loaded directly by the tests.
import { isWorkflowRuntimeSupported } from '../../scripts/lib/workflow-profile-runtime.mjs';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { copyHookLibDir } from './helpers/hook-lib.js';

// The requires section of a project (`requires.env: ['A_KEY']`) reaches a session from the standalone hooks in templates/hooks: the
// keyword detector (/ralph, /team) and the post-tool hook (a Skill call). The hooks run from a directory composed as in
// keyword-detector-custom-magic-words.test.ts. Each case runs the real script over stdin, in a git project of its own.

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TEMPLATE_ROOT = mkdtempSync(join(tmpdir(), 'requirements-notice-standalone-'));
const KEYWORD_DETECTOR = join(TEMPLATE_ROOT, 'hooks', 'keyword-detector.mjs');
const POST_TOOL_USE = join(TEMPLATE_ROOT, 'hooks', 'post-tool-use.mjs');
const SECRET = 'sekret-5c08';
const REQUIRES_A_KEY = JSON.stringify({ requires: { env: ['A_KEY'] } });
const RALPH_PROMPT = '/ralph fix the login bug in src/login.ts';
const TEAM_PROMPT = '/team 2:executor "fix src/a.ts"';
const AUTOPILOT_PROMPT = '/autopilot fix the login bug in src/login.ts';
const NAMED_AUTOPILOT_PROMPT = '/autopilot --workflow release-flow ship the release';
const AUTOPILOT_CONFIG = JSON.stringify({
  requires: { env: ['A_KEY'] },
  autopilot: { workflows: { 'release-flow': { version: 1, stages: ['ralplan', 'execution'] } } },
});
// Program names for requires.bin. The file of BIN_PRESENT is created, never run.
const BIN_ABSENT = `omc-absent-bin-${process.pid}`;
const BIN_PRESENT = `omc-present-bin-${process.pid}`;
const bases: string[] = [];

copyHookLibDir(join(TEMPLATE_ROOT, 'hooks', 'lib'));
cpSync(join(root, 'templates', 'hooks'), join(TEMPLATE_ROOT, 'hooks'), { recursive: true });
provisionStandaloneStateLockBridge(root, join(TEMPLATE_ROOT, 'hooks', 'lib', 'state-lock.mjs'));

afterAll(() => {
  rmSync(TEMPLATE_ROOT, { recursive: true, force: true });
  for (const base of bases) rmSync(base, { recursive: true, force: true });
});

interface HookOutput {
  continue?: boolean;
  suppressOutput?: boolean;
  systemMessage?: string;
  hookSpecificOutput?: { additionalContext?: string };
}

interface Project {
  cwd: string;
  home: string;
  stateDir: string;
}

function makeProject(omcJsonc?: string): Project {
  const base = mkdtempSync(join(tmpdir(), 'requirements-notice-project-'));
  bases.push(base);
  const cwd = join(base, 'project');
  const home = join(base, 'home');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'ignore' });
  if (omcJsonc !== undefined) {
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    writeFileSync(join(cwd, '.claude', 'omc.jsonc'), omcJsonc);
  }
  return { cwd, home, stateDir: join(base, 'state') };
}

function runHook(script: string, project: Project, input: Record<string, unknown>, env: Record<string, string> = {}): HookOutput {
  const result = spawnSync(process.execPath, [script], {
    cwd: project.cwd,
    encoding: 'utf8',
    input: JSON.stringify({ cwd: project.cwd, ...input }),
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      HOME: project.home,
      USERPROFILE: project.home,
      CLAUDE_CONFIG_DIR: join(project.home, '.claude'),
      OMC_STATE_DIR: project.stateDir,
      ...env,
    },
    timeout: 55000,
  });
  expect(result.status, `exit status of ${script}: ${result.stderr}`).toBe(0);
  const line = result.stdout.trim().split('\n').pop() ?? '';
  return JSON.parse(line) as HookOutput;
}

function keywordPrompt(project: Project, text: string, sessionId = 'sess-a', env: Record<string, string> = {}): HookOutput {
  return runHook(KEYWORD_DETECTOR, project, { hook_event_name: 'UserPromptSubmit', session_id: sessionId, prompt: text }, env);
}

function skillCall(project: Project, skill: string, sessionId: string): HookOutput {
  return runHook(POST_TOOL_USE, project, {
    hook_event_name: 'PostToolUse',
    tool_name: 'Skill',
    tool_input: { skill },
    tool_response: '',
    session_id: sessionId,
  });
}

// A named run stores its transcript boundary, so the session's transcript must exist under CLAUDE_CONFIG_DIR/projects (runHook sets it).
function autopilotPrompt(project: Project, text: string, sessionId: string): HookOutput {
  const projects = join(project.home, '.claude', 'projects');
  mkdirSync(projects, { recursive: true });
  const transcriptPath = join(projects, `${sessionId}.jsonl`);
  writeFileSync(transcriptPath, '');
  return runHook(KEYWORD_DETECTOR, project, { hook_event_name: 'UserPromptSubmit', session_id: sessionId, prompt: text, transcript_path: transcriptPath });
}

// The state file of a session's named run, under the root the hook resolves for the project's OMC_STATE_DIR.
function autopilotStatePath(project: Project, sessionId: string): string {
  const previousStateDir = process.env.OMC_STATE_DIR;
  process.env.OMC_STATE_DIR = project.stateDir;
  try {
    return join(getOmcRoot(project.cwd), 'state', 'sessions', sessionId, 'autopilot-state.json');
  } finally {
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
  }
}

// A directory whose only entry is an executable named `name`, as the PATH lookup of requires.bin finds it. On Windows the name
// carries a PATHEXT extension (the hook's default list has .CMD); the file is never run.
function directoryWithProgram(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'requirements-notice-bin-'));
  bases.push(dir);
  if (process.platform === 'win32') {
    writeFileSync(join(dir, `${name}.CMD`), '@exit /b 0\r\n');
  } else {
    const file = join(dir, name);
    writeFileSync(file, '#!/bin/sh\nexit 0\n');
    chmodSync(file, 0o755);
  }
  return dir;
}

function withPathFirst(dir: string): Record<string, string> {
  return { PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` };
}

describe('requires notice in the standalone keyword detector', () => {
  it('names the missing variable and asks for it first when /ralph starts a run', () => {
    const output = keywordPrompt(makeProject(REQUIRES_A_KEY), RALPH_PROMPT);
    expect(output.systemMessage).toContain('variable A_KEY');
    expect(output.hookSpecificOutput?.additionalContext).toContain('[OMC CHECK]');
  });

  it('names nothing when the variable is set, and the output carries no name of it', () => {
    const output = keywordPrompt(makeProject(REQUIRES_A_KEY), RALPH_PROMPT, 'sess-a', { A_KEY: SECRET });
    expect(output.systemMessage).toBeUndefined();
    expect(JSON.stringify(output)).not.toContain('A_KEY');
  });

  it.each([
    [TEAM_PROMPT],
    ['/oh-my-claudecode:team 2:executor "fix src/a.ts"'],
  ])('names the missing variable when %s starts a run', (text) => {
    const output = keywordPrompt(makeProject(REQUIRES_A_KEY), text);
    expect(output.systemMessage).toContain('variable A_KEY');
  });

  it('names nothing for a sentence that only contains the word team', () => {
    const output = keywordPrompt(makeProject(REQUIRES_A_KEY), 'the team should fix src/a.ts');
    expect(JSON.stringify(output)).not.toContain('A_KEY');
  });

  it('names the file and the reason for an unreadable file, never its content', () => {
    const project = makeProject(`{ "requires": { "env": ["A_KEY"] }, "note": "${SECRET}"`);
    const output = keywordPrompt(project, RALPH_PROMPT);
    expect(output.systemMessage).toContain(join(project.cwd, '.claude', 'omc.jsonc'));
    expect(output.systemMessage).toContain('is not a valid JSON object');
    expect(JSON.stringify(output)).not.toContain(SECRET);
  });

  it('adds no notice and no systemMessage to a project without requires', () => {
    const output = keywordPrompt(makeProject(), RALPH_PROMPT);
    expect(output).not.toHaveProperty('systemMessage');
    expect(output.hookSpecificOutput?.additionalContext ?? '').not.toContain('[OMC CHECK]');
  });

  it('names the missing program when requires.bin lists a name that is not on PATH', () => {
    const output = keywordPrompt(makeProject(JSON.stringify({ requires: { bin: [BIN_ABSENT] } })), RALPH_PROMPT);
    expect(output.systemMessage).toContain(`program ${BIN_ABSENT}`);
  });

  it('names nothing when the same name is an executable in a directory first on PATH', () => {
    const dir = directoryWithProgram(BIN_PRESENT);
    const output = keywordPrompt(makeProject(JSON.stringify({ requires: { bin: [BIN_PRESENT] } })), RALPH_PROMPT, 'sess-a', withPathFirst(dir));
    expect(output).not.toHaveProperty('systemMessage');
  });
});

describe('requires notice in the standalone Skill call', () => {
  it('names the missing variable on the first Skill call of a session, and not again on the next', () => {
    const project = makeProject(REQUIRES_A_KEY);
    const first = skillCall(project, 'ralph', 'sess-a');
    expect(first.systemMessage).toContain('variable A_KEY');
    expect(first.hookSpecificOutput?.additionalContext).toContain('[OMC CHECK]');
    expect(skillCall(project, 'ralph', 'sess-a').systemMessage).toBeUndefined();
  });

  it('stays quiet after /team in the same session, and names it in another session', () => {
    const project = makeProject(REQUIRES_A_KEY);
    expect(keywordPrompt(project, TEAM_PROMPT, 'sess-b').systemMessage).toContain('variable A_KEY');
    expect(skillCall(project, 'team', 'sess-b').systemMessage).toBeUndefined();
    expect(skillCall(project, 'team', 'sess-c').systemMessage).toContain('variable A_KEY');
  });

  it('names nothing for a Skill that starts no run of the list', () => {
    expect(skillCall(makeProject(REQUIRES_A_KEY), 'deep-interview', 'sess-d')).not.toHaveProperty('systemMessage');
  });

  it('adds no systemMessage to a project without requires', () => {
    expect(skillCall(makeProject(), 'ralph', 'sess-e')).not.toHaveProperty('systemMessage');
  });
});

describe('requires notice for an autopilot run in the standalone hooks', () => {
  it('stays quiet after /autopilot in the same session, and names it in another session', () => {
    const project = makeProject(AUTOPILOT_CONFIG);
    expect(autopilotPrompt(project, AUTOPILOT_PROMPT, 'sess-b').systemMessage).toContain('variable A_KEY');
    expect(skillCall(project, 'autopilot', 'sess-b').systemMessage).toBeUndefined();
    expect(skillCall(project, 'autopilot', 'sess-c').systemMessage).toContain('variable A_KEY');
  });

  it.skipIf(!isWorkflowRuntimeSupported())('names the missing variable when a named workflow run starts, and stays quiet on its Skill call in the same session', () => {
    const project = makeProject(AUTOPILOT_CONFIG);
    const output = autopilotPrompt(project, NAMED_AUTOPILOT_PROMPT, 'sess-a');
    expect(output.hookSpecificOutput?.additionalContext).toContain('## PIPELINE STAGE: RALPLAN');
    expect(output.systemMessage).toContain('variable A_KEY');
    expect(skillCall(project, 'autopilot', 'sess-a').systemMessage).toBeUndefined();
    expect(skillCall(project, 'autopilot', 'sess-d').systemMessage).toContain('variable A_KEY');
  });

  it.skipIf(!isWorkflowRuntimeSupported())('names the missing variable when a paused named run resumes, and resumes the stored task', () => {
    const project = makeProject(AUTOPILOT_CONFIG);
    autopilotPrompt(project, NAMED_AUTOPILOT_PROMPT, 'sess-a');
    const statePath = autopilotStatePath(project, 'sess-a');
    const paused = JSON.parse(readFileSync(statePath, 'utf8'));
    paused.active = false;
    writeFileSync(statePath, JSON.stringify(paused, null, 2));
    const output = keywordPrompt(project, '/autopilot --workflow release-flow ignored replacement task', 'sess-a');
    expect(output.systemMessage).toContain('variable A_KEY');
    // Only the resumed run carries the stored task; a new start would carry the replacement task instead.
    expect(output.hookSpecificOutput?.additionalContext).toContain('## PIPELINE STAGE: RALPLAN');
    expect(output.hookSpecificOutput?.additionalContext).toContain('ship the release');
    expect(output.hookSpecificOutput?.additionalContext).not.toContain('ignored replacement task');
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({ active: true, prompt: 'ship the release', workflowRunId: paused.workflowRunId });
  });
});
