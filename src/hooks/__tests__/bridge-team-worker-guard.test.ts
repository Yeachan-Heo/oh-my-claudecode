import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { processHook } from '../bridge.js';

describe('team-worker pre-tool guardrails', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv, OMC_TEAM_WORKER: 'demo-team/worker-1' };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('blocks Task tool delegation inside worker context', async () => {
    const result = await processHook('pre-tool-use', {
      toolName: 'Task',
      toolInput: { description: 'spawn helper' },
    });

    expect(result.continue).toBe(false);
    expect(result.reason).toBe('team-worker-task-blocked');
  });

  it('blocks Skill tool usage inside worker context', async () => {
    const result = await processHook('pre-tool-use', {
      toolName: 'Skill',
      toolInput: { skill: 'oh-my-claudecode:team' },
    });

    expect(result.continue).toBe(false);
    expect(result.reason).toBe('team-worker-skill-blocked');
  });

  it('blocks tmux split/new session commands in Bash', async () => {
    const result = await processHook('pre-tool-use', {
      toolName: 'Bash',
      toolInput: { command: 'tmux split-window -h' },
    });

    expect(result.continue).toBe(false);
    expect(result.reason).toBe('team-worker-bash-blocked');
  });

  it('blocks team spawn commands in Bash', async () => {
    const result = await processHook('pre-tool-use', {
      toolName: 'Bash',
      toolInput: { command: 'omc team 3:executor "do work"' },
    });

    expect(result.continue).toBe(false);
    expect(result.reason).toBe('team-worker-bash-blocked');
  });

  it('allows worker-safe team api commands', async () => {
    const result = await processHook('pre-tool-use', {
      toolName: 'Bash',
      toolInput: { command: 'omc team api claim-task --input \'{"team_name":"demo-team","task_id":"1","worker":"worker-1"}\' --json' },
    });

    expect(result.continue).toBe(true);
    expect(result.reason).not.toBe('team-worker-bash-blocked');
  });

  it('blocks tmux split commands in a Monitor command', async () => {
    const result = await processHook('pre-tool-use', {
      toolName: 'Monitor',
      toolInput: { command: 'tmux split-window -h' },
    });

    expect(result.continue).toBe(false);
    expect(result.reason).toBe('team-worker-bash-blocked');
  });

  it('blocks team spawn commands in a Monitor command', async () => {
    const result = await processHook('pre-tool-use', {
      toolName: 'Monitor',
      toolInput: { command: 'omc team 3:executor "do work"' },
    });

    expect(result.continue).toBe(false);
    expect(result.reason).toBe('team-worker-bash-blocked');
  });

  it('allows worker-safe team api commands in a Monitor command', async () => {
    const result = await processHook('pre-tool-use', {
      toolName: 'Monitor',
      toolInput: { command: 'omc team api claim-task --input \'{"team_name":"demo-team","task_id":"1","worker":"worker-1"}\' --json' },
    });

    expect(result.reason).not.toBe('team-worker-bash-blocked');
  });

  it('lets a Monitor without a command through the worker guard', async () => {
    const result = await processHook('pre-tool-use', {
      toolName: 'Monitor',
      toolInput: { description: 'watch the build' },
    });

    expect(result.reason).not.toBe('team-worker-bash-blocked');
  });

  describe('team api text form', () => {
    const input = '{"team_name":"demo-team","from_worker":"worker-1","to_worker":"leader-fixed"}';
    const head = `omc team api send-message --input '${input}' --text-stdin body <<'OMC_TEXT'`;
    const textForm = (text: string) => `${head}\n${text}\nOMC_TEXT`;
    const bashCommand = (command: string) => processHook('pre-tool-use', { toolName: 'Bash', toolInput: { command } });

    it.each([
      ['tmux, omc team and $team words', 'use tmux split-window, omc team 3:executor and $team'],
      ['command substitution, backticks, an apostrophe and a backslash', "$(touch pwned) `id` it's \\bfoo"],
    ])('lets a text form through when the body holds %s', async (_name, text) => {
      const result = await bashCommand(textForm(text));

      expect(result.continue).toBe(true);
      expect(result.reason).not.toBe('team-worker-bash-blocked');
    });

    it('lets a text form with --json through when the body holds a tmux command', async () => {
      const command = `omc team api send-message --input '${input}' --text-stdin body --json <<'OMC_TEXT'\nuse tmux split-window\nOMC_TEXT`;
      const result = await bashCommand(command);

      expect(result.continue).toBe(true);
      expect(result.reason).not.toBe('team-worker-bash-blocked');
    });

    it.each([
      ['a tmux command on the line after the closing marker', `${textForm('hello')}\ntmux split-window -h`],
      ['an unquoted marker with tmux in the body', `omc team api send-message --input '${input}' --text-stdin body <<OMC_TEXT\nuse tmux split-window\nOMC_TEXT`],
      ['a team spawn after a semicolon on the command line', `omc team api send-message --input '${input}' --text-stdin body; omc team 3:executor x <<'OMC_TEXT'\nhello\nOMC_TEXT`],
      ['$team in the JSON on the command line', `omc team api send-message --input '{"team_name":"demo-team","to_worker":"$team"}' --text-stdin body <<'OMC_TEXT'\nhello\nOMC_TEXT`],
    ])('blocks %s', async (_name, command) => {
      const result = await bashCommand(command);

      expect(result.continue).toBe(false);
      expect(result.reason).toBe('team-worker-bash-blocked');
    });

    it('blocks a command with a NUL byte, which the shell would drop', async () => {
      const result = await bashCommand('t\u0000mux split-window -h');

      expect(result.continue).toBe(false);
      expect(result.reason).toBe('team-worker-bash-blocked');
    });

    it('blocks a text form whose body holds a NUL byte', async () => {
      const result = await bashCommand(textForm('hello\u0000'));

      expect(result.continue).toBe(false);
      expect(result.reason).toBe('team-worker-bash-blocked');
    });

    it('reads the body of a broadcast or cleanup text form in full, and lets the same body through send-message', async () => {
      const text = 'use tmux split-window';
      for (const verb of ['broadcast', 'cleanup']) {
        const command = `omc team api ${verb} --input '${input}' --text-stdin body <<'OMC_TEXT'\n${text}\nOMC_TEXT`;
        const result = await bashCommand(command);

        expect(result.continue, verb).toBe(false);
        expect(result.reason, verb).toBe('team-worker-bash-blocked');
      }

      const result = await bashCommand(textForm(text));
      expect(result.reason).not.toBe('team-worker-bash-blocked');
    });
  });
});
