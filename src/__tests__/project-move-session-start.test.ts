import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { movedProjectName } from '../../scripts/lib/auto-memory-store.mjs';
import { nativeMemoryDir } from '../../scripts/lib/native-memory-dir.mjs';

const SESSION_START = fileURLToPath(new URL('../../scripts/session-start.mjs', import.meta.url));
const RELOCATE = 'omc memory relocate';

let base: string;
let claudeDir: string;
let previousConfigDir: string | undefined;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'project-move-start-')));
  claudeDir = join(base, 'claude');
  // The memory folder is found through the config directory of this process, as the session start child finds it.
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
});

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  rmSync(base, { recursive: true, force: true });
});

// Runs session-start as its own process, the way Claude Code runs it. The switch is set per run: undefined removes it.
// Detached children of a start that check OMC_HOOK_BACKGROUND_CHILD (the update check of a folder outside git, for one) write into the test
// folder for seconds after the start returns, and the cleanup would race them. Setting the switch keeps the start from starting those.
function sessionStart(cwd: string, switchValue: string | undefined): string {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: join(base, 'home'),
    CLAUDE_CONFIG_DIR: claudeDir,
    OMC_HOME: join(base, 'omc-home'),
    OMC_NOTIFY: '0',
    OMC_HOOK_BACKGROUND_CHILD: '1',
  };
  for (const key of ['OMC_PROJECT_MOVE', 'OMC_STATE_DIR', 'CLAUDE_PROJECT_DIR', 'CLAUDE_CODE_ENTRYPOINT', 'OMC_TEAM_WORKER', 'OMC_WORKER_LEAN_START']) {
    delete env[key];
  }
  if (switchValue !== undefined) env.OMC_PROJECT_MOVE = switchValue;
  const result = spawnSync(process.execPath, [SESSION_START], {
    cwd,
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: `move-${cwd.length}`, cwd, source: 'startup' }),
    encoding: 'utf8',
    env,
  });
  const output = JSON.parse(result.stdout || '{}') as { systemMessage?: string };
  return output.systemMessage ?? '';
}

// Claude Code's memory folder of a project, the way Claude Code leaves it under its config directory.
function writeClaudeMemory(dir: string): void {
  const memory = nativeMemoryDir(dir, process.env);
  if (memory === null) throw new Error(`no memory folder for ${dir}`);
  mkdirSync(memory, { recursive: true });
  writeFileSync(join(memory, 'MEMORY.md'), 'A\n');
}

// A folder that is a git checkout: a .git directory is enough for session start to take it as the workspace.
function gitProject(name: string): string {
  const dir = join(base, name);
  mkdirSync(join(dir, '.git'), { recursive: true });
  return dir;
}

describe('session start after a project folder was renamed (OMC_PROJECT_MOVE)', () => {
  it('names the command in the start notice after a rename of a git project', () => {
    const a = gitProject('a');
    const aReal = realpathSync(a);
    sessionStart(aReal, '1');
    writeClaudeMemory(aReal);

    const b = join(base, 'b');
    renameSync(a, b);
    const message = sessionStart(realpathSync(b), '1');

    expect(message).toContain(RELOCATE);
    expect(message).toContain(`moved from ${aReal}`);
  });

  it('names the command in the start notice after a rename of a folder outside git', () => {
    const a = join(base, 'a');
    mkdirSync(a, { recursive: true });
    const aReal = realpathSync(a);
    sessionStart(aReal, '1');
    writeClaudeMemory(aReal);

    const b = join(base, 'b');
    renameSync(a, b);
    const message = sessionStart(realpathSync(b), '1');

    expect(message).toContain(RELOCATE);
    expect(message).toContain(`moved from ${aReal}`);
  });

  it('shows no notice of a moved project when the switch is unset or 0, and the notice when it is 1', () => {
    for (const switchValue of [undefined, '0']) {
      const a = gitProject(`a-${switchValue ?? 'unset'}`);
      const aReal = realpathSync(a);
      sessionStart(aReal, '1');
      writeClaudeMemory(aReal);

      const b = join(base, `b-${switchValue ?? 'unset'}`);
      renameSync(a, b);
      const bReal = realpathSync(b);
      expect(sessionStart(bReal, switchValue)).not.toContain(RELOCATE);
      // The same move is noticed with the switch on, so the silence above comes from the switch.
      expect(sessionStart(bReal, '1')).toContain(RELOCATE);
    }
  });

  it('says the OMC state is still under the old name when only that state was left behind', () => {
    const a = gitProject('a');
    const aReal = realpathSync(a);
    const oldState = join(aReal, '.omc', 'auto-memory', movedProjectName(aReal));
    mkdirSync(oldState, { recursive: true });
    writeFileSync(join(oldState, 'memory_summary.md'), 'Old summary\n');
    sessionStart(aReal, '1');

    const b = join(base, 'b');
    renameSync(a, b);
    const message = sessionStart(realpathSync(b), '1');

    expect(message).toContain(RELOCATE);
    expect(message).toContain('still under the old name');
  });
});
