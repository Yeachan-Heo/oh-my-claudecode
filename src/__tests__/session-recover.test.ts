import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const loadLib = () => import(pathToFileURL(join(REPO, 'scripts', 'lib', 'session-recover.mjs')).href);
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Sandbox {
  home: string;
  project: string;
  sessionDir: string;
  pendingAsk: string;
}

function sandbox(): Sandbox {
  const home = mkdtempSync(join(tmpdir(), 'omc-recover-home-'));
  const project = mkdtempSync(join(tmpdir(), 'omc-recover-project-'));
  roots.push(home, project);
  execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
  const sessionDir = join(project, '.omc', 'state', 'sessions', 's1');
  return { home, project, sessionDir, pendingAsk: join(sessionDir, 'pending-ask.json') };
}

function runScript(
  script: string,
  payload: Record<string, unknown>,
  home: string,
  extraEnv: Record<string, string> = {},
): string {
  return execFileSync(process.execPath, [join(REPO, 'scripts', script)], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      OMC_RECOVER: '1',
      OMC_STATE_DIR: '',
      CLAUDE_PLUGIN_ROOT: '',
      ...extraEnv,
    },
    timeout: 20000,
  });
}

function additionalContext(stdout: string): string {
  const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  return parsed.hookSpecificOutput?.additionalContext ?? '';
}

const QUESTION = {
  session_id: 's1',
  hook_event_name: 'PreToolUse',
  tool_name: 'AskUserQuestion',
  tool_use_id: 't1',
  tool_input: {
    questions: [{
      question: 'Which db? key sk-abcdefghijklmnopqrstuvwx',
      options: [{ label: 'pg' }, { label: 'sqlite' }],
    }],
  },
};

describe('session recovery records', () => {
  it('a session started outside a workspace gets its recover record under the home root', () => {
    const home = mkdtempSync(join(tmpdir(), 'omc-recover-home-nowork-'));
    const outside = mkdtempSync(join(tmpdir(), 'omc-recover-outside-'));
    roots.push(home, outside);
    runScript('session-start.mjs', { session_id: 's2', cwd: outside, source: 'startup' }, home);
    const record = JSON.parse(readFileSync(join(home, '.omc', 'state', 'sessions', 's2', 'recover.json'), 'utf-8'));
    expect(record).toMatchObject({ cwd: outside });
  });

  it('writes one project index row and the session record, and nothing without OMC_RECOVER', () => {
    const { home, project, sessionDir } = sandbox();
    const payload = {
      session_id: 's1',
      cwd: project,
      source: 'startup',
      permission_mode: 'bypassPermissions',
      model: 'claude-opus',
      transcript_path: join(project, 't.jsonl'),
    };
    runScript('session-start.mjs', payload, home);
    runScript('session-start.mjs', payload, home);

    const index = join(home, '.omc', 'recover', 'projects.jsonl');
    const rows = readFileSync(index, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ projectRoot: project });

    const record = JSON.parse(readFileSync(join(sessionDir, 'recover.json'), 'utf-8'));
    expect(record).toMatchObject({
      cwd: project,
      transcript_path: join(project, 't.jsonl'),
      permission_mode: 'bypassPermissions',
      model: 'claude-opus',
    });
    expect(record.bootTime).toEqual(expect.any(Number));

    const quietHome = mkdtempSync(join(tmpdir(), 'omc-recover-quiet-'));
    roots.push(quietHome);
    runScript('session-start.mjs', payload, quietHome, { OMC_RECOVER: '' });
    expect(existsSync(join(quietHome, '.omc', 'recover', 'projects.jsonl'))).toBe(false);
  });
});

describe('claude host process', () => {
  it('isClaudeHost names the claude binary and node running claude-code, never a shell or a plugin script', async () => {
    const lib = await loadLib();
    expect(lib.isClaudeHost('/home/u/.local/bin/claude --resume abc')).toBe(true);
    expect(lib.isClaudeHost('node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume abc')).toBe(true);
    expect(lib.isClaudeHost('/bin/sh -c node /home/u/.claude/plugins/omc/scripts/session-start.mjs')).toBe(false);
    expect(lib.isClaudeHost('node /home/u/.claude/plugins/omc/scripts/run.cjs claude')).toBe(false);
  });

  it('hostProcess walks from the hook up to the first ancestor that is the claude host', async () => {
    const lib = await loadLib();
    const tree: Record<number, { ppid: number; start: string; args: string }> = {
      [process.ppid]: { ppid: 77, start: 'Tue Dec 22 10:00:00 2026', args: 'node run.cjs session-start.mjs' },
      77: { ppid: 88, start: 'Tue Dec 22 09:00:00 2026', args: '/home/u/.local/bin/claude --model x' },
    };
    expect(lib.hostProcess(process.ppid, (pid: number) => tree[pid] ?? null)).toEqual({ pid: 77, start: 'Tue Dec 22 09:00:00 2026' });
  });

  it('hostAlive is false only with proof: the process is gone, or its pid belongs to another process', async () => {
    const lib = await loadLib();
    const record = { hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026' };
    expect(lib.hostAlive({ bootTime: 1 })).toBe(null);
    expect(lib.hostAlive(record, () => null)).toBe(false);
    expect(lib.hostAlive(record, () => ({ ppid: 1, start: 'Tue Dec 22 09:00:00 2026', args: 'claude' }))).toBe(true);
    expect(lib.hostAlive(record, () => ({ ppid: 1, start: 'Mon Dec 21 08:00:00 2026', args: 'bash' }))).toBe(false);
    expect(lib.hostAlive(record, () => { throw new Error('ps cannot run'); })).toBe(null);
  });

  it('the SessionStart record names the claude host and the config dir when one is set', async () => {
    const lib = await loadLib();
    const globalRoot = mkdtempSync(join(tmpdir(), 'omc-recover-host-global-'));
    const omcRoot = mkdtempSync(join(tmpdir(), 'omc-recover-host-omc-'));
    roots.push(globalRoot, omcRoot);
    const tree: Record<number, { ppid: number; start: string; args: string }> = {
      [process.ppid]: { ppid: 77, start: 'Tue Dec 22 10:00:00 2026', args: 'node run.cjs session-start.mjs' },
      77: { ppid: 88, start: 'Tue Dec 22 09:00:00 2026', args: 'claude --model x' },
    };
    lib.recordSessionForRecovery({
      omcRoot,
      directory: omcRoot,
      data: { transcript_path: join(omcRoot, 't.jsonl') },
      sessionId: 's9',
      env: { OMC_RECOVER: '1', OMC_STATE_DIR: globalRoot, CLAUDE_CONFIG_DIR: '/srv/claude-config' },
      lookup: (pid: number) => tree[pid] ?? null,
    });
    const record = JSON.parse(readFileSync(join(omcRoot, 'state', 'sessions', 's9', 'recover.json'), 'utf-8'));
    expect(record).toMatchObject({ hostPid: 77, hostStart: 'Tue Dec 22 09:00:00 2026', configDir: '/srv/claude-config' });
  });
});

describe('pending AskUserQuestion', () => {
  it('keeps the question until it is answered, interrupted, or resumed', () => {
    const { home, project, pendingAsk } = sandbox();
    const resume = { session_id: 's1', cwd: project, source: 'resume' };

    runScript('pre-tool-enforcer.mjs', { ...QUESTION, cwd: project }, home);
    const saved = readFileSync(pendingAsk, 'utf-8');
    expect(saved).toContain('Which db?');
    expect(saved).not.toContain('sk-abcdefghijklmnopqrstuvwx');

    // A plain startup does not take the question.
    const startup = runScript('session-start.mjs', { session_id: 's1', cwd: project, source: 'startup' }, home);
    expect(additionalContext(startup)).not.toContain('Which db?');
    expect(existsSync(pendingAsk)).toBe(true);

    // A resume injects it, once, and clears it.
    const resumed = runScript('session-start.mjs', resume, home);
    const context = additionalContext(resumed);
    expect(context).toContain('Which db?');
    const block = context.match(/<pending-question>([\s\S]*?)<\/pending-question>/);
    expect(block).not.toBeNull();
    expect(Buffer.byteLength(block?.[1] ?? '', 'utf-8')).toBeLessThanOrEqual(1500);
    expect(existsSync(pendingAsk)).toBe(false);
    expect(additionalContext(runScript('session-start.mjs', resume, home))).not.toContain('Which db?');

    // An answer (PostToolUse with the same tool_use_id) clears it before a resume.
    runScript('pre-tool-enforcer.mjs', { ...QUESTION, cwd: project }, home);
    runScript('post-tool-verifier.mjs', {
      session_id: 's1',
      cwd: project,
      hook_event_name: 'PostToolUse',
      tool_name: 'AskUserQuestion',
      tool_use_id: 't1',
      tool_input: QUESTION.tool_input,
      tool_response: { answer: 'pg' },
    }, home);
    expect(existsSync(pendingAsk)).toBe(false);

    // An interrupt clears it too.
    runScript('pre-tool-enforcer.mjs', { ...QUESTION, cwd: project }, home);
    runScript('pending-ask.mjs', { session_id: 's1', cwd: project, hook_event_name: 'Interrupt', source: 'user', reason: 'stop' }, home);
    expect(existsSync(pendingAsk)).toBe(false);
  });

  it('writes the question only when OMC_RECOVER is on', () => {
    const { home, project, pendingAsk } = sandbox();
    runScript('pre-tool-enforcer.mjs', { ...QUESTION, cwd: project }, home, { OMC_RECOVER: '' });
    expect(existsSync(pendingAsk)).toBe(false);
  });
});
