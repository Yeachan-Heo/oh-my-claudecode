import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'node:child_process';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');

let tmp = '';
let home = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'omc-reward-hook-'));
  home = join(tmp, 'home');
  mkdirSync(home, { recursive: true });
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function runHook(payload: Record<string, unknown>): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT_PATH], {
    cwd: tmp,
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'reward-hook', cwd: tmp, ...payload }),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      OMC_STATE_DIR: join(tmp, 'state'),
      OMC_JEV_LOG_DIR: join(tmp, 'logs'),
      OMC_JEV_QUIET: '1',
    },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// The permission decision the hook printed, or undefined when it printed none. The output is one JSON document, possibly
// printed over several lines.
function decisionOf(result: ReturnType<typeof runHook>): string | undefined {
  const text = result.stdout.trim();
  if (!text) return undefined;
  const parsed = JSON.parse(text) as { hookSpecificOutput?: { permissionDecision?: string } };
  return parsed.hookSpecificOutput?.permissionDecision;
}

describe('reward record guard (pre-tool-enforcer.mjs)', () => {
  it('denies a Bash command that runs omc ultragoal reward apply', () => {
    const result = runHook({ tool_name: 'Bash', tool_input: { command: 'omc ultragoal reward apply --goal-id G001-x --preview-id abc' } });
    expect(result.status).toBe(0);
    expect(decisionOf(result)).toBe('deny');
  });

  it('denies omc ultragoal reward apply when options sit between the words', () => {
    const command = 'omc ultragoal --plan-id p1 reward apply --goal-id G001-x --preview-id abc';
    expect(decisionOf(runHook({ tool_name: 'Bash', tool_input: { command } }))).toBe('deny');
  });

  it('denies a Bash write to decisions.jsonl by redirect, tee, sed -i or cp', () => {
    const row = '{"decision_kind":"human_reward","goal_id":"G001-x","reward":1}';
    for (const command of [
      `echo '${row}' >> .omc/ultragoal/decisions.jsonl`,
      `echo '${row}' | tee -a .omc/ultragoal/plans/p1/decisions.jsonl`,
      `sed -i 's/G001/G002/' .omc/ultragoal/decisions.jsonl`,
      `cp /tmp/row.jsonl .omc/ultragoal/decisions.jsonl`,
      `node -e "require('fs').appendFileSync('.omc/ultragoal/decisions.jsonl', '{}')"`,
      `python3 -c "open('.omc/ultragoal/decisions.jsonl', 'a').write('{}')"`,
    ]) {
      expect(decisionOf(runHook({ tool_name: 'Bash', tool_input: { command } })), command).toBe('deny');
    }
  });

  it('does not deny Bash reads of decisions.jsonl', () => {
    for (const command of ['cat .omc/ultragoal/decisions.jsonl', 'grep human_reward .omc/ultragoal/decisions.jsonl']) {
      expect(decisionOf(runHook({ tool_name: 'Bash', tool_input: { command } })), command).not.toBe('deny');
    }
  });

  it('does not deny the preview, the status or other ultragoal commands', () => {
    for (const command of ['omc ultragoal reward preview --goal-id G001-x --reward 4', 'omc ultragoal status', 'omc ultragoal checkpoint --goal-id G001-x']) {
      expect(decisionOf(runHook({ tool_name: 'Bash', tool_input: { command } })), command).not.toBe('deny');
    }
  });

  it('denies a write to decisions.jsonl of the ultragoal directory and of a plan directory', () => {
    const legacy = runHook({ tool_name: 'Write', tool_input: { file_path: join(tmp, '.omc', 'ultragoal', 'decisions.jsonl'), content: '{}' } });
    expect(decisionOf(legacy)).toBe('deny');
    const planned = runHook({ tool_name: 'Edit', tool_input: { file_path: join(tmp, '.omc', 'ultragoal', 'plans', 'p1', 'decisions.jsonl'), old_string: 'a', new_string: 'b' } });
    expect(decisionOf(planned)).toBe('deny');
  });

  it('does not deny writes to the ledger, or to a decisions.jsonl outside an ultragoal directory', () => {
    expect(decisionOf(runHook({ tool_name: 'Write', tool_input: { file_path: join(tmp, '.omc', 'ultragoal', 'ledger.jsonl'), content: '{}' } }))).not.toBe('deny');
    expect(decisionOf(runHook({ tool_name: 'Write', tool_input: { file_path: join(tmp, 'notes', 'decisions.jsonl'), content: '{}' } }))).not.toBe('deny');
  });
});
