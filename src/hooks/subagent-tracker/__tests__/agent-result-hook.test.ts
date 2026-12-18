/**
 * The SubagentStop hook with OMC_AGENT_RESULT=1: the saved result is named in the hook's systemMessage and
 * written after the output, and a blocked stop, an unsafe agent id or the switch being off write nothing.
 * Runs the real script; it imports the built dist/, which CI builds before the tests.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(process.cwd());
const SCRIPT = join(REPO, 'scripts', 'subagent-tracker.mjs');
const SESSION = 'sess-agent-result-hook';

describe('subagent-tracker hook: saved agent result', () => {
  // A directory outside git keeps its state under the home directory, so the home and the project are one directory.
  let home: string;
  let cwd: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'agent-result-hook-'));
    cwd = home;
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function run(action: 'start' | 'stop', payload: Record<string, unknown>, env: Record<string, string> = {}) {
    const stdout = execFileSync(process.execPath, [SCRIPT, action], {
      cwd: REPO,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_PLUGIN_ROOT: REPO,
        OMC_JEV_POOL: '',
        OMC_SKIP_HOOKS: '',
        DISABLE_OMC: '',
        OMC_SUBAGENT_STOP_GATE: '',
        OMC_AGENT_RESULT: '',
        ...env,
      },
      input: JSON.stringify(payload),
      encoding: 'utf8',
    });
    return JSON.parse(stdout.trim()) as Record<string, unknown>;
  }

  const base = (agentId: string, agentType: string) => ({
    session_id: SESSION,
    transcript_path: join(cwd, 'transcript.jsonl'),
    cwd,
    permission_mode: 'default',
    agent_id: agentId,
    agent_type: agentType,
  });
  const resultDir = () => join(cwd, '.omc', 'state', 'sessions', SESSION, 'agent-results');

  it('names the saved file in systemMessage and writes it with the text and its digest', () => {
    const agent = base('ag-hook-1', 'oh-my-claudecode:verifier');
    run('start', { ...agent, hook_event_name: 'SubagentStart', prompt: 'verify' });
    const out = run('stop', {
      ...agent,
      hook_event_name: 'SubagentStop',
      last_assistant_message: 'R'.repeat(3000),
      agent_transcript_path: join(cwd, 'agent-ag-hook-1.jsonl'),
    }, { OMC_AGENT_RESULT: '1' });

    expect(out.continue).toBe(true);
    const message = String(out.systemMessage);
    const file = message.slice(message.lastIndexOf(': ') + 2);
    expect(file).toBe(join(resultDir(), 'ag-hook-1.json'));
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      agent_id: 'ag-hook-1',
      generation: 1,
      source: 'last_assistant_message',
      bytes: 3000,
      text: 'R'.repeat(3000),
      truncated: false,
      transcript_path: join(cwd, 'agent-ag-hook-1.jsonl'),
    });
  }, 60_000);

  it('writes nothing and names nothing with the switch off', () => {
    const agent = base('ag-hook-2', 'oh-my-claudecode:verifier');
    run('start', { ...agent, hook_event_name: 'SubagentStart', prompt: 'verify' });
    const out = run('stop', { ...agent, hook_event_name: 'SubagentStop', last_assistant_message: 'R'.repeat(3000) });
    expect(out.systemMessage).toBeUndefined();
    expect(existsSync(resultDir())).toBe(false);
  }, 60_000);

  it('writes nothing for a stop the completion gate blocks', () => {
    const agent = base('ag-hook-3', 'oh-my-claudecode:verifier');
    const env = { OMC_AGENT_RESULT: '1', OMC_SUBAGENT_STOP_GATE: '1' };
    run('start', { ...agent, hook_event_name: 'SubagentStart', prompt: 'verify' }, env);
    const out = run('stop', { ...agent, hook_event_name: 'SubagentStop', last_assistant_message: '' }, env);
    expect(out.decision).toBe('block');
    expect(out.systemMessage).toBeUndefined();
    expect(existsSync(resultDir())).toBe(false);
  }, 60_000);

  it('writes nothing for an agent id that is not a safe file name', () => {
    const agent = base('../x', 'oh-my-claudecode:verifier');
    const out = run('stop', { ...agent, hook_event_name: 'SubagentStop', last_assistant_message: 'R'.repeat(3000) }, { OMC_AGENT_RESULT: '1' });
    expect(out.systemMessage).toBeUndefined();
    expect(existsSync(join(resultDir(), '..x.json'))).toBe(false);
    expect(existsSync(resultDir())).toBe(false);
  }, 60_000);
});
