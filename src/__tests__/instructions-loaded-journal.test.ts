/**
 * InstructionsLoaded journal through the hooks as hooks/hooks.json registers them: the journal script writes the
 * event, session-start clears the journal at a compaction, and the rules injector (run through run.cjs) skips the
 * rule files the journal lists. The hooks load the TypeScript modules from dist/, so beforeAll builds it.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '..', '..');
const NODE = process.execPath;
const RUN_CJS = join(REPO_ROOT, 'scripts', 'run.cjs');
const JOURNAL_SCRIPT = join(REPO_ROOT, 'scripts', 'instructions-loaded-journal.mjs');
const RULES_SCRIPT = join(REPO_ROOT, 'scripts', 'post-tool-rules-injector.mjs');
const SESSION_START_SCRIPT = join(REPO_ROOT, 'scripts', 'session-start.mjs');
const RULE_BODY = 'NATIVE RULE BODY';
const CURSOR_BODY = 'CURSOR RULE BODY';

let root: string;
let project: string;
let env: NodeJS.ProcessEnv;
let counter = 0;

beforeAll(() => {
  execFileSync(NODE, [join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.build.json'], {
    cwd: REPO_ROOT,
    stdio: 'ignore',
    timeout: 240000,
  });
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'instructions-loaded-journal-')));
  project = join(root, 'project');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(join(project, 'src'), { recursive: true });
  mkdirSync(join(project, '.claude', 'rules'), { recursive: true });
  mkdirSync(join(project, '.cursor', 'rules'), { recursive: true });
  // `paths` is an alias for `globs` in the rule parser, so the Claude Code rule applies to src/** here.
  writeFileSync(join(project, '.claude', 'rules', 'r.md'), `---\npaths: src/**\n---\n${RULE_BODY}`);
  writeFileSync(join(project, '.cursor', 'rules', 'c.mdc'), `---\nglobs: src/**\n---\n${CURSOR_BODY}`);
  writeFileSync(join(project, 'src', 'a.ts'), 'export {};');
  writeFileSync(join(project, 'src', 'b.ts'), 'export {};');
  env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|CODEX|DISABLE_OMC)/i.test(key)),
  );
  env.HOME = join(root, 'home');
  env.USERPROFILE = join(root, 'home');
  env.CLAUDE_CONFIG_DIR = join(root, 'config');
  env.OMC_HOME = join(root, 'omc-home');
  env.CLAUDE_PLUGIN_ROOT = REPO_ROOT;
  env.OMC_NOTIFY = '0';
}, 300000);

afterAll(() => {
  // Unset when the build in beforeAll failed: there is no directory to remove then.
  if (root) rmSync(root, { recursive: true, force: true });
});

function freshSession(): string {
  counter += 1;
  return `journal-session-${process.pid}-${counter}`;
}

// hooks/hooks.json starts every hook script through run.cjs.
function runScript(script: string, payload: Record<string, unknown>, extraEnv: Record<string, string> = {}): string {
  return execFileSync(NODE, [RUN_CJS, script], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env: { ...env, ...extraEnv },
    timeout: 30000,
  });
}

function additionalContextOf(stdout: string): string {
  const parsed = JSON.parse(stdout.trim().split('\n').filter(Boolean).pop() ?? '{}') as {
    hookSpecificOutput?: { additionalContext?: string };
  };
  return parsed.hookSpecificOutput?.additionalContext ?? '';
}

function journalPath(session: string): string {
  return join(env.OMC_HOME as string, 'state', 'rules-injector', `${session}.instructions-loaded.jsonl`);
}

function recordLoad(session: string, filePath: string, loadReason = 'path_glob_match'): void {
  runScript(JOURNAL_SCRIPT, { hook_event_name: 'InstructionsLoaded', session_id: session, file_path: filePath, load_reason: loadReason, cwd: project });
}

function write(session: string, extraEnv: Record<string, string> = {}): string {
  return additionalContextOf(runScript(RULES_SCRIPT, {
    cwd: project, tool_name: 'Write', tool_input: { file_path: join(project, 'src', 'b.ts') }, session_id: session,
  }, extraEnv));
}

const CLAUDE_RULE = () => join(project, '.claude', 'rules', 'r.md');

describe('InstructionsLoaded journal hooks', () => {
  it('appends one line with realpath, load_reason and ts for a file_path payload', () => {
    const session = freshSession();
    const stdout = runScript(JOURNAL_SCRIPT, {
      hook_event_name: 'InstructionsLoaded', session_id: session, file_path: CLAUDE_RULE(), load_reason: 'path_glob_match', cwd: project,
    });
    expect(JSON.parse(stdout.trim())).toEqual({ continue: true, suppressOutput: true });
    const lines = readFileSync(journalPath(session), 'utf-8').trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(Object.keys(entry).sort()).toEqual(['load_reason', 'realpath', 'ts']);
    expect(entry.realpath).toBe(realpathSync(CLAUDE_RULE()));
    expect(entry.load_reason).toBe('path_glob_match');
    expect(typeof entry.ts).toBe('number');
  }, 30000);

  it('writes nothing under DISABLE_OMC=1', () => {
    const session = freshSession();
    runScript(JOURNAL_SCRIPT, {
      hook_event_name: 'InstructionsLoaded', session_id: session, file_path: CLAUDE_RULE(), load_reason: 'session_start', cwd: project,
    }, { DISABLE_OMC: '1' });
    expect(existsSync(journalPath(session))).toBe(false);
  }, 30000);

  it('injects both rule sources for a Write with no journal', () => {
    const text = write(freshSession());
    expect(text).toContain(RULE_BODY);
    expect(text).toContain(CURSOR_BODY);
  }, 30000);

  it('injects only the other source for a Write after the journal lists the Claude Code rule', () => {
    const session = freshSession();
    recordLoad(session, CLAUDE_RULE());
    const text = write(session);
    expect(text).not.toContain(RULE_BODY);
    expect(text).toContain(CURSOR_BODY);
  }, 30000);

  it('injects the Claude Code rule again after session start with source compact clears the journal', () => {
    const session = freshSession();
    recordLoad(session, CLAUDE_RULE());
    expect(existsSync(journalPath(session))).toBe(true);
    runScript(SESSION_START_SCRIPT, { hook_event_name: 'SessionStart', source: 'compact', session_id: session, cwd: project });
    expect(existsSync(journalPath(session))).toBe(false);
    expect(write(session)).toContain(RULE_BODY);
  }, 60000);

  it('injects both sources for a Read when OMC_RULES_NATIVE_DEDUPE=0, even with a journal entry', () => {
    const session = freshSession();
    recordLoad(session, CLAUDE_RULE());
    const text = additionalContextOf(runScript(RULES_SCRIPT, {
      cwd: project, tool_name: 'Read', tool_input: { file_path: join(project, 'src', 'a.ts') }, session_id: session,
    }, { OMC_RULES_NATIVE_DEDUPE: '0' }));
    expect(text).toContain(RULE_BODY);
    expect(text).toContain(CURSOR_BODY);
  }, 30000);
});
