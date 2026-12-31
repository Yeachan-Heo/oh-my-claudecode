import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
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

  it('gives the problem of an unreadable file by position, never its content', () => {
    const project = makeProject(`{ "requires": { "env": ["A_KEY"] }, "note": "${SECRET}"`);
    const output = keywordPrompt(project, RALPH_PROMPT);
    expect(output.systemMessage).toContain('is not a valid JSON object');
    expect(JSON.stringify(output)).not.toContain(SECRET);
  });

  it('adds no notice and no systemMessage to a project without requires', () => {
    const output = keywordPrompt(makeProject(), RALPH_PROMPT);
    expect(output).not.toHaveProperty('systemMessage');
    expect(output.hookSpecificOutput?.additionalContext ?? '').not.toContain('[OMC CHECK]');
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
