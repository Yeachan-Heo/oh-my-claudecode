/**
 * Bash intercept of scripts/pre-tool-enforcer.mjs (OMC_BASH_INTERCEPT): refusals (cat, sed, search) and command rewrites
 * (tail, tail-strip, head). Every hook run gets its own temporary home, state and log directories.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const EXPLORE = 'oh-my-claudecode:explore';

let tmp = '';
let homeDir = '';
let projectDir = '';
let stateDir = '';
let logDir = '';
let warnLogPath = '';

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'bash-intercept-'));
  homeDir = join(tmp, 'home');
  projectDir = join(tmp, 'project');
  stateDir = join(tmp, 'state');
  logDir = join(tmp, 'logs');
  warnLogPath = join(logDir, 'bash-intercept.jsonl');
  for (const dir of [join(homeDir, '.claude'), projectDir, stateDir, logDir]) {
    mkdirSync(dir, { recursive: true });
  }
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function hookEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: homeDir,
    USERPROFILE: homeDir,
    CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    OMC_STATE_DIR: stateDir,
    OMC_JEV_LOG_DIR: logDir,
    OMC_JEV_QUIET: '1',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runHook(payload: Record<string, unknown>, extra: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'ses-bash-intercept', cwd: projectDir, ...payload }),
    env: hookEnv(extra),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

// A Bash call with the given environment (OMC_BASH_INTERCEPT and the rest) and extra payload fields.
function bash(command: string, env: Record<string, string | undefined> = {}, payload: Record<string, unknown> = {}) {
  return runHook(
    { tool_name: 'Bash', tool_input: { command }, tool_use_id: `t-${Math.random().toString(36).slice(2, 8)}`, ...payload },
    env,
  );
}

function output(result: ReturnType<typeof runHook>): Record<string, any> {
  expect(result.status, result.stderr).toBe(0);
  const text = result.stdout.trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.split('\n').filter(Boolean).pop() ?? '{}');
  }
}

function denyReason(result: ReturnType<typeof runHook>): string | undefined {
  const hook = output(result).hookSpecificOutput;
  return hook?.permissionDecision === 'deny' ? hook.permissionDecisionReason : undefined;
}

function updatedInput(result: ReturnType<typeof runHook>): Record<string, any> | undefined {
  return output(result).hookSpecificOutput?.updatedInput;
}

function additionalContext(result: ReturnType<typeof runHook>): string {
  return output(result).hookSpecificOutput?.additionalContext ?? '';
}

function warnRows(): Array<Record<string, any>> {
  if (!existsSync(warnLogPath)) return [];
  return readFileSync(warnLogPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('Bash intercept (pre-tool-enforcer.mjs, OMC_BASH_INTERCEPT)', () => {
  it('is off when OMC_BASH_INTERCEPT is unset or empty', () => {
    expect(denyReason(bash('cat src/a.ts', {}))).toBeUndefined();
    expect(denyReason(bash('cat src/a.ts', { OMC_BASH_INTERCEPT: '' }))).toBeUndefined();
    expect(updatedInput(bash('npm test | tail -5', {}))).toBeUndefined();
  });

  describe('cat rule: a single file read goes to the Read tool', () => {
    it('refuses cat of one file', () => {
      expect(denyReason(bash('cat src/a.ts', { OMC_BASH_INTERCEPT: 'cat' }))).toBe('[BASH INTERCEPT] Use the Read tool for src/a.ts.');
    });

    it('refuses head and tail with a count on one file, and names offset and limit', () => {
      for (const command of ['head -n 20 src/a.ts', 'head -20 src/a.ts', 'tail -n 20 src/a.ts', 'tail -20 src/a.ts']) {
        const reason = denyReason(bash(command, { OMC_BASH_INTERCEPT: 'cat' }));
        expect(reason, command).toMatch(/^\[BASH INTERCEPT\] Use the Read tool for src\/a\.ts; .*offset and limit/);
      }
    });

    it('lets through the forms the rule does not read', () => {
      for (const command of ['cat a b', 'cat a | grep x', 'cat /proc/cpuinfo', 'cat /dev/stdin', 'cat -n a.ts', 'cat a.ts > out.txt', 'tail -f log', 'tail -n +5 a.ts']) {
        expect(denyReason(bash(command, { OMC_BASH_INTERCEPT: 'cat' })), command).toBeUndefined();
      }
    });

    it('does nothing when the cat rule is not in the list', () => {
      expect(denyReason(bash('cat src/a.ts', { OMC_BASH_INTERCEPT: 'sed,tail' }))).toBeUndefined();
    });

    it('refuses after the role guard passes, and the role guard refusal keeps its own reason', () => {
      expect(denyReason(bash('cat src/a.ts', { OMC_BASH_INTERCEPT: 'cat', OMC_ROLE_BASH_GUARD: 'deny' }, { agent_type: EXPLORE, agent_id: 'a-1' })))
        .toBe('[BASH INTERCEPT] Use the Read tool for src/a.ts.');
      const sedRefusal = denyReason(bash("sed -i 's/a/b/' f.ts", { OMC_BASH_INTERCEPT: 'sed', OMC_ROLE_BASH_GUARD: 'deny' }, { agent_type: EXPLORE, agent_id: 'a-1' }));
      expect(sedRefusal).toMatch(/^\[ROLE BASH\] /);
    });

    it('a Codex payload (turn_id) is not refused', () => {
      expect(denyReason(bash('cat a.ts', { OMC_BASH_INTERCEPT: 'cat' }, { turn_id: 'turn-1' }))).toBeUndefined();
    });
  });

  describe('sed rule: in-place edits go to the Edit tool', () => {
    it('refuses sed and perl in-place edits, in every spelling', () => {
      for (const command of [
        "sed -i 's/a/b/' f.ts",
        "sed -i.bak 's/a/b/' f.ts",
        "sed --in-place 's/a/b/' f.ts",
        "perl -i -pe 's/a/b/' f.ts",
        'git ls-files | xargs sed -i s/a/b/',
      ]) {
        expect(denyReason(bash(command, { OMC_BASH_INTERCEPT: 'sed' })), command).toMatch(/^\[BASH INTERCEPT\] .*Edit tool/);
      }
    });

    it('lets through a sed that prints', () => {
      expect(denyReason(bash("sed -n '1,5p' f.ts", { OMC_BASH_INTERCEPT: 'sed' }))).toBeUndefined();
    });
  });

  describe('search rule: grep -r, rg and find -name go to Grep and Glob', () => {
    it('refuses a recursive grep and rg, and names the Grep tool', () => {
      expect(denyReason(bash('grep -rn foo src', { OMC_BASH_INTERCEPT: 'search' }))).toMatch(/^\[BASH INTERCEPT\] .*Grep tool/);
      expect(denyReason(bash('grep --recursive foo src', { OMC_BASH_INTERCEPT: 'search' }))).toMatch(/Grep tool/);
      expect(denyReason(bash('rg foo', { OMC_BASH_INTERCEPT: 'search' }))).toMatch(/Grep tool/);
    });

    it('refuses find -name without an action, and names the Glob tool', () => {
      expect(denyReason(bash("find src -name '*.ts'", { OMC_BASH_INTERCEPT: 'search' }))).toMatch(/^\[BASH INTERCEPT\] .*Glob tool/);
    });

    it('lets through a grep without -r, a find with an action, and two segments', () => {
      expect(denyReason(bash('grep foo src/a.ts', { OMC_BASH_INTERCEPT: 'search' }))).toBeUndefined();
      expect(denyReason(bash('find src -name x -delete', { OMC_BASH_INTERCEPT: 'search' }))).toBeUndefined();
      expect(denyReason(bash('git ls-files | grep -r foo', { OMC_BASH_INTERCEPT: 'search' }))).toBeUndefined();
    });

    it('without the rule, grep -rn passes', () => {
      expect(denyReason(bash('grep -rn foo src', { OMC_BASH_INTERCEPT: 'cat,sed,tail' }))).toBeUndefined();
    });
  });

  describe('tail rule: a pipeline ending in tail gets set -o pipefail', () => {
    it('rewrites the command, keeps the other input fields, and adds a note', () => {
      const result = bash('npm test 2>&1 | tail -20', { OMC_BASH_INTERCEPT: 'tail' });
      expect(updatedInput(result)).toEqual({ command: 'set -o pipefail; npm test 2>&1 | tail -20' });
      expect(additionalContext(result)).toContain('"set -o pipefail" added');
      expect(output(result).suppressOutput).toBeUndefined();
    });

    it('keeps the other fields of tool_input', () => {
      const result = runHook(
        { tool_name: 'Bash', tool_input: { command: 'npm test | tail -5', description: 'run tests' } },
        { OMC_BASH_INTERCEPT: 'tail' },
      );
      expect(updatedInput(result)).toEqual({ command: 'set -o pipefail; npm test | tail -5', description: 'run tests' });
    });

    it('two rewrites in one session both carry the note', () => {
      for (const command of ['npm test | tail -5', 'npm run lint | tail -5']) {
        const result = bash(command, { OMC_BASH_INTERCEPT: 'tail' });
        expect(updatedInput(result)?.command).toBe(`set -o pipefail; ${command}`);
        expect(additionalContext(result)).toContain('pipefail');
      }
    });

    it('leaves tail -f, tail -c, a three-segment pipeline, a pipefail and a bare file alone', () => {
      for (const command of ['x | tail -f', 'x | tail -c 100', 'a | b | tail -5', 'set -o pipefail; npm test | tail -5', 'tail -5 f.txt']) {
        expect(updatedInput(bash(command, { OMC_BASH_INTERCEPT: 'tail' })), command).toBeUndefined();
      }
    });

    it('leaves a multi-line command, a substitution, a Monitor call and auto mode alone', () => {
      expect(updatedInput(bash('npm test\nnpm run lint | tail -5', { OMC_BASH_INTERCEPT: 'tail' }))).toBeUndefined();
      expect(updatedInput(bash('echo $(date) | tail -5', { OMC_BASH_INTERCEPT: 'tail' }))).toBeUndefined();
      expect(updatedInput(bash('npm test | tail -5', { OMC_BASH_INTERCEPT: 'tail' }, { permission_mode: 'auto' }))).toBeUndefined();
      expect(updatedInput(runHook({ tool_name: 'Monitor', tool_input: { command: 'npm test | tail -5' } }, { OMC_BASH_INTERCEPT: 'tail' }))).toBeUndefined();
    });

    it('a Codex payload (turn_id) gets no updatedInput', () => {
      expect(updatedInput(bash('npm test | tail -5', { OMC_BASH_INTERCEPT: 'tail' }, { turn_id: 'turn-1' }))).toBeUndefined();
    });

    it('a refusal of an earlier guard leaves no rewrite behind', () => {
      const result = bash('npm test | tail -5', { OMC_BASH_INTERCEPT: 'tail', OMC_ROLE_BASH_GUARD: 'deny' }, { agent_type: EXPLORE, agent_id: 'a-1' });
      expect(denyReason(result)).toMatch(/^\[ROLE BASH\] /);
      expect(updatedInput(result)).toBeUndefined();
      expect(additionalContext(result)).toBe('');
    });
  });

  describe('tail-strip rule: a short trailing tail is removed', () => {
    it('removes the last segment and says so', () => {
      const result = bash('npm test 2>&1 | tail -20', { OMC_BASH_INTERCEPT: 'tail-strip' });
      expect(updatedInput(result)).toEqual({ command: 'npm test 2>&1' });
      expect(additionalContext(result)).toContain('Trailing "| tail" removed: full output is returned.');
    });

    it('removes only the last segment of a longer pipeline', () => {
      expect(updatedInput(bash('tail -n +5 f | tail -3', { OMC_BASH_INTERCEPT: 'tail-strip' }))?.command).toBe('tail -n +5 f');
      expect(updatedInput(bash('a | b | tail -5', { OMC_BASH_INTERCEPT: 'tail-strip' }))?.command).toBe('a | b');
    });

    it('a bare tail counts as ten lines', () => {
      expect(updatedInput(bash('npm test | tail', { OMC_BASH_INTERCEPT: 'tail-strip' }))?.command).toBe('npm test');
    });

    it('leaves a count of 100 or more, a single command and a tail with an option alone', () => {
      expect(updatedInput(bash('x | tail -200', { OMC_BASH_INTERCEPT: 'tail-strip' }))).toBeUndefined();
      expect(updatedInput(bash('x | tail -100', { OMC_BASH_INTERCEPT: 'tail-strip' }))).toBeUndefined();
      expect(updatedInput(bash('tail -5 f.txt', { OMC_BASH_INTERCEPT: 'tail-strip' }))).toBeUndefined();
      expect(updatedInput(bash('x | tail -f', { OMC_BASH_INTERCEPT: 'tail-strip' }))).toBeUndefined();
    });

    it('with tail also listed, tail wins and one warning row is written', () => {
      rmSync(warnLogPath, { force: true });
      const result = bash('npm test 2>&1 | tail -20', { OMC_BASH_INTERCEPT: 'tail,tail-strip' });
      expect(updatedInput(result)?.command).toBe('set -o pipefail; npm test 2>&1 | tail -20');
      expect(additionalContext(result)).not.toContain('Trailing');
      const rows = warnRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ point: 'bash-intercept', decision: 'warn' });
    });

    it('a Codex payload gets no updatedInput', () => {
      expect(updatedInput(bash('npm test 2>&1 | tail -20', { OMC_BASH_INTERCEPT: 'tail-strip' }, { turn_id: 'turn-1' }))).toBeUndefined();
    });
  });

  describe('head rule: a trailing head of 50 lines or more is removed', () => {
    it('removes the last segment for head -N and head -n N', () => {
      const result = bash('npm run build 2>&1 | head -100', { OMC_BASH_INTERCEPT: 'head' });
      expect(updatedInput(result)).toEqual({ command: 'npm run build 2>&1' });
      expect(additionalContext(result)).toContain('Trailing "| head" removed: full output is returned.');
      expect(updatedInput(bash('npm run build | head -n 60', { OMC_BASH_INTERCEPT: 'head' }))?.command).toBe('npm run build');
    });

    it('keeps a head under 50 lines, a producer that ends on a signal, and a follow option', () => {
      for (const command of ['git log | head -5', 'yes | head -5', 'kubectl logs -f x | head -200', 'cat big | head -60', 'tail -f a | head -60', 'git log | head']) {
        expect(updatedInput(bash(command, { OMC_BASH_INTERCEPT: 'head' })), command).toBeUndefined();
      }
    });

    it('a Codex payload gets no updatedInput', () => {
      expect(updatedInput(bash('npm run build | head -100', { OMC_BASH_INTERCEPT: 'head' }, { turn_id: 'turn-1' }))).toBeUndefined();
    });
  });
});
