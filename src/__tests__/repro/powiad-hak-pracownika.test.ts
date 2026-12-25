import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const HOOK = fileURLToPath(new URL('../../../templates/hooks/pre-tool-use.mjs', import.meta.url));

describe('team worker Bash guard in templates/hooks/pre-tool-use.mjs', () => {
  let home: string;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'powiad-hak-'));
  });

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  // Runs the real hook as a worker, in a temp HOME, and returns the single JSON object it printed.
  function runWorkerHook(command: string): Record<string, unknown> {
    const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: home, session_id: 'powiad' });
    const result = spawnSync(process.execPath, [HOOK], {
      input,
      encoding: 'utf8',
      timeout: 20_000,
      cwd: home,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        OMC_TEAM_WORKER: 'worker-1',
      },
    });
    const line = result.stdout.trim().split('\n').pop() ?? '';
    expect(line, `hook printed nothing; stderr: ${result.stderr}`).not.toBe('');
    return JSON.parse(line) as Record<string, unknown>;
  }

  it('[D06307] a blocked worker command is denied with permissionDecision deny, not continue:false', () => {
    const out = runWorkerHook('tmux split-window -h');
    expect(out.continue).not.toBe(false);
    expect((out.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision).toBe('deny');
  });

  it('[D06303] tmux with an option before the blocked verb is denied', () => {
    const out = runWorkerHook('tmux -L omc new-session -d -s x');
    expect((out.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision).toBe('deny');
  });

  it('[D06303] an echo that only mentions tmux split-window is not denied', () => {
    const out = runWorkerHook('echo "tmux split-window is not allowed here"');
    expect((out.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision).not.toBe('deny');
  });
});
