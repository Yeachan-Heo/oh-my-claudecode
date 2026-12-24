import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'node:child_process';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const SWITCH_ON = { OMC_REWARD_GUARD: '1' };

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

// The guard is opt-in: the tests run with OMC_REWARD_GUARD=1 unless a test passes its own extra environment.
function runHook(payload: Record<string, unknown>, extraEnv: Record<string, string> = SWITCH_ON): { status: number | null; stdout: string; stderr: string } {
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
      ...extraEnv,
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

// Allowed: the hook exits 0 and does not deny. Silence (no output) is an allow.
function expectAllowed(result: ReturnType<typeof runHook>, label: string): void {
  expect(result.status, label).toBe(0);
  expect(decisionOf(result), label).not.toBe('deny');
}

function bash(command: string, extraEnv?: Record<string, string>): ReturnType<typeof runHook> {
  return runHook({ tool_name: 'Bash', tool_input: { command } }, extraEnv);
}

// True when some file under the test directory names the text (the denial counter keeps the guard name there).
function testDirMentions(text: string): boolean {
  let names: string[] = [];
  try {
    names = readdirSync(tmp, { recursive: true }) as string[];
  } catch {
    return false;
  }
  return names.some((name) => {
    try {
      return readFileSync(join(tmp, name), 'utf8').includes(text);
    } catch {
      return false;
    }
  });
}

const ROW = '{"decision_kind":"human_reward","goal_id":"G001-x","reward":1}';

describe('reward record guard (pre-tool-enforcer.mjs)', () => {
  it('denies a Bash command that runs omc ultragoal reward apply', () => {
    const result = runHook({ tool_name: 'Bash', tool_input: { command: 'omc ultragoal reward apply --goal-id G001-x --preview-id abc' } });
    expect(result.status).toBe(0);
    expect(decisionOf(result)).toBe('deny');
  });

  it('denies omc ultragoal reward apply when options sit between the words', () => {
    const command = 'omc ultragoal --plan-id p1 reward apply --goal-id G001-x --preview-id abc';
    expect(decisionOf(bash(command))).toBe('deny');
  });

  it('denies reward apply after a separator or behind an environment assignment', () => {
    for (const command of ['cd /tmp && omc ultragoal reward apply --preview-id abc', 'OMC_PLAN=p1 omc ultragoal reward apply --preview-id abc']) {
      expect(decisionOf(bash(command)), command).toBe('deny');
    }
  });

  it('does not deny reward apply when it is only mentioned in quotes or in another command', () => {
    for (const command of [
      'grep -rn "omc ultragoal reward apply" docs/HOOKS.md',
      'git commit -m "docs: omc ultragoal reward apply"',
      'git commit -m "docs: ultragoal reward apply is user-only"',
      'grep -rn "reward apply" src/ultragoal/',
      'echo "omc ultragoal reward apply" | cat',
    ]) {
      expectAllowed(bash(command), command);
    }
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
      expect(decisionOf(bash(command)), command).toBe('deny');
    }
  });

  it('denies the other Bash write routes to decisions.jsonl', () => {
    for (const command of [
      'echo x > decisions.jsonl',
      `mv /tmp/row.jsonl .omc/ultragoal/decisions.jsonl`,
      `dd if=/tmp/row.jsonl of=.omc/ultragoal/decisions.jsonl`,
      `install /tmp/row.jsonl .omc/ultragoal/decisions.jsonl`,
      `truncate -s 0 .omc/ultragoal/decisions.jsonl`,
      `ln -sf /tmp/row.jsonl .omc/ultragoal/decisions.jsonl`,
      `rsync /tmp/row.jsonl .omc/ultragoal/decisions.jsonl`,
      `perl -pi -e 's/G001/G002/' .omc/ultragoal/decisions.jsonl`,
      `awk -i inplace '{print}' .omc/ultragoal/decisions.jsonl`,
      `node -e "require('fs').writeFileSync('.omc/ultragoal/decisions.jsonl', '${ROW}')"`,
      `node -e "const fs=require('fs'); fs.writeSync(fs.openSync('.omc/ultragoal/decisions.jsonl','a'),'{}')"`,
      `node -e "require('fs').createWriteStream('.omc/ultragoal/decisions.jsonl').end('{}')"`,
      `ruby -e "File.write('.omc/ultragoal/decisions.jsonl', '{}')"`,
      `bun -e "Bun.write('.omc/ultragoal/decisions.jsonl', '{}')"`,
      `python3 -c "import shutil; shutil.copy('/tmp/row.jsonl', '.omc/ultragoal/decisions.jsonl')"`,
      `python3 -c "import os; os.replace('/tmp/row.jsonl', '.omc/ultragoal/decisions.jsonl')"`,
    ]) {
      expect(decisionOf(bash(command)), command).toBe('deny');
    }
  });

  it('does not deny Bash reads of decisions.jsonl, even when a write-looking word is in the command', () => {
    for (const command of [
      'cat .omc/ultragoal/decisions.jsonl',
      'grep human_reward .omc/ultragoal/decisions.jsonl',
      'grep human_reward .omc/ultragoal/decisions.jsonl > /tmp/out',
      'cp .omc/ultragoal/decisions.jsonl /tmp/backup',
      `python3 -c "print(open('.omc/ultragoal/decisions.jsonl').read())"`,
      `jq 'select(.n>1)' docs/decisions.jsonl`,
      'grep x decisions.jsonl || echo none >&2',
    ]) {
      expectAllowed(bash(command), command);
    }
  });

  it('does not deny the preview, the status or other ultragoal commands', () => {
    for (const command of ['omc ultragoal reward preview --goal-id G001-x --reward 4', 'omc ultragoal status', 'omc ultragoal checkpoint --goal-id G001-x']) {
      expectAllowed(bash(command), command);
    }
  });

  it('with the switch off (OMC_REWARD_GUARD unset) the guard passes the commands it refuses when on', () => {
    const off: Record<string, string> = {};
    expectAllowed(bash('omc ultragoal reward apply --goal-id G001-x --preview-id abc', off), 'apply');
    expectAllowed(bash(`echo '${ROW}' >> .omc/ultragoal/decisions.jsonl`, off), 'redirect');
    expectAllowed(
      runHook({ tool_name: 'Write', tool_input: { file_path: join(tmp, '.omc', 'ultragoal', 'decisions.jsonl'), content: '{}' } }, off),
      'write tool',
    );
  });

  it('denies a write to decisions.jsonl of the ultragoal directory and of a plan directory', () => {
    const legacy = runHook({ tool_name: 'Write', tool_input: { file_path: join(tmp, '.omc', 'ultragoal', 'decisions.jsonl'), content: '{}' } });
    expect(decisionOf(legacy)).toBe('deny');
    const planned = runHook({ tool_name: 'Edit', tool_input: { file_path: join(tmp, '.omc', 'ultragoal', 'plans', 'p1', 'decisions.jsonl'), old_string: 'a', new_string: 'b' } });
    expect(decisionOf(planned)).toBe('deny');
  });

  it('denies MultiEdit and NotebookEdit writes to decisions.jsonl of the ultragoal directory', () => {
    const multi = runHook({
      tool_name: 'MultiEdit',
      tool_input: { file_path: join(tmp, '.omc', 'ultragoal', 'decisions.jsonl'), edits: [{ old_string: 'a', new_string: 'b' }] },
    });
    expect(decisionOf(multi)).toBe('deny');
    const notebook = runHook({
      tool_name: 'NotebookEdit',
      tool_input: { notebook_path: join(tmp, '.omc', 'ultragoal', 'decisions.jsonl'), new_source: '{}' },
    });
    expect(decisionOf(notebook)).toBe('deny');
  });

  it('denies a write to decisions.jsonl under OMC_STATE_DIR, where the CLI writes it', () => {
    const state = join(tmp, 'state', 'proj-abc', 'ultragoal');
    const legacy = runHook({ tool_name: 'Write', tool_input: { file_path: join(state, 'decisions.jsonl'), content: ROW } });
    expect(decisionOf(legacy)).toBe('deny');
    const planned = runHook({ tool_name: 'Edit', tool_input: { file_path: join(state, 'plans', 'p1', 'decisions.jsonl'), old_string: 'a', new_string: 'b' } });
    expect(decisionOf(planned)).toBe('deny');
  });

  it('decides a command with 60 options at once, and still denies reward apply behind them', () => {
    const options = Array.from({ length: 60 }, (_, index) => `-DOPTION_${index}=1`).join(' ');
    const started = Date.now();
    expectAllowed(bash(`cmake ${options} ..`), 'cmake with 60 options');
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(decisionOf(bash(`omc ${options} ultragoal reward apply --goal-id G001-x --preview-id abc`))).toBe('deny');
  });

  it('denies a Write whose path goes through .. or through a symlink to decisions.jsonl', () => {
    mkdirSync(join(tmp, '.omc', 'ultragoal'), { recursive: true });
    writeFileSync(join(tmp, '.omc', 'ultragoal', 'decisions.jsonl'), '');
    const dotdot = runHook({ tool_name: 'Write', tool_input: { file_path: `${tmp}/.omc/ultragoal/plans/p1/../../decisions.jsonl`, content: '{}' } });
    expect(decisionOf(dotdot)).toBe('deny');
    symlinkSync(join(tmp, '.omc', 'ultragoal', 'decisions.jsonl'), join(tmp, 'link.jsonl'));
    const link = runHook({ tool_name: 'Write', tool_input: { file_path: join(tmp, 'link.jsonl'), content: '{}' } });
    expect(decisionOf(link)).toBe('deny');
  });

  it('refuses the same routes from PowerShell, and does not deny a PowerShell read', () => {
    const shell = (command: string): ReturnType<typeof runHook> => runHook({ tool_name: 'PowerShell', tool_input: { command } });
    expect(decisionOf(shell('omc ultragoal reward apply --preview-id abc'))).toBe('deny');
    expect(decisionOf(shell("Add-Content .omc\\ultragoal\\decisions.jsonl '{}'"))).toBe('deny');
    expect(decisionOf(shell("Set-Content -Path .omc\\ultragoal\\decisions.jsonl -Value '{}'"))).toBe('deny');
    expectAllowed(shell('Get-Content .omc\\ultragoal\\decisions.jsonl'), 'Get-Content');
  });

  it('records the denial under the guard name reward-record-guard when the denial counter is on', () => {
    const result = bash(`echo '${ROW}' >> .omc/ultragoal/decisions.jsonl`, { ...SWITCH_ON, OMC_JEV_DENIAL_COUNTER: '1' });
    expect(decisionOf(result)).toBe('deny');
    expect(testDirMentions('reward-record-guard')).toBe(true);
  });

  it('does not deny writes to the ledger, or to a decisions.jsonl outside an ultragoal directory', () => {
    expectAllowed(runHook({ tool_name: 'Write', tool_input: { file_path: join(tmp, '.omc', 'ultragoal', 'ledger.jsonl'), content: '{}' } }), 'ledger');
    expectAllowed(runHook({ tool_name: 'Write', tool_input: { file_path: join(tmp, 'notes', 'decisions.jsonl'), content: '{}' } }), 'notes');
  });
});
