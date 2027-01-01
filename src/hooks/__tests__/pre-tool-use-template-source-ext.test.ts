import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { isAllowedPath, isTempOrScratchpadPath } from '../omc-orchestrator/index.js';
import { copyHookLibDir } from '../../__tests__/helpers/hook-lib.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// The standalone template imports ./lib/ at load time; the installer provides that
// directory from scripts/lib, so the fixture mirrors the installed layout.
const STANDALONE_ROOT = mkdtempSync(join(tmpdir(), 'omc-pre-tool-standalone-'));
copyHookLibDir(join(STANDALONE_ROOT, 'lib'));
copyFileSync(resolve(__dirname, '../../../templates/hooks/pre-tool-use.mjs'), join(STANDALONE_ROOT, 'pre-tool-use.mjs'));
afterAll(() => rmSync(STANDALONE_ROOT, { recursive: true, force: true }));
const hookScript = join(STANDALONE_ROOT, 'pre-tool-use.mjs');

type PreToolUseOutput = Record<string, unknown> & {
  hookSpecificOutput?: {
    permissionDecision?: string;
    permissionDecisionReason?: string;
    additionalContext?: string;
  };
};

function runPreToolUseHookRaw(
  tool_name: string,
  tool_input: Record<string, unknown>,
  cwd: string | null = process.cwd(),
  env: Record<string, string | undefined> = {},
) {
  const payload = {
    tool_name,
    tool_input,
    ...(cwd ? { cwd } : {}),
  };

  const result = spawnSync('node', [hookScript], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env: { ...process.env, ...env },
  });

  expect(result.status).toBe(0);
  expect(result.stdout).toBeTruthy();
  return JSON.parse(result.stdout.trim()) as PreToolUseOutput;
}

function runPreToolUseHook(command: string, cwd = process.cwd()) {
  return runPreToolUseHookRaw('Bash', { command }, cwd);
}

function hasDelegationNotice(output: Record<string, unknown>): boolean {
  const hookSpecificOutput = output.hookSpecificOutput;
  return Boolean(
    hookSpecificOutput &&
      typeof hookSpecificOutput === 'object' &&
      'additionalContext' in hookSpecificOutput,
  );
}

const RETIRED_SKILL_NAMES = [
  'ultrawork', 'ultraqa', 'ccg', 'deep-dive', 'sciomc', 'learner', 'mcp-setup', 'merge-readiness',
  'omc-reference', 'omc-teams', 'writer-memory',
];

// Each run gets a git repository and an isolated home under one temp root. The hook then writes its state inside that
// root, where the assertions look; without the isolation it wrote to the real ~/.omc and the test searched an empty directory.
function makeSkillFixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-retired-skill-')));
  const project = join(root, 'project');
  const home = join(root, 'home');
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
  return {
    root,
    project,
    env: { HOME: home, USERPROFILE: home, OMC_STATE_DIR: join(root, 'omc-state') },
  };
}

function invokeSkill(skill: string, cwd: string, env: Record<string, string>, sessionId = 'retired-skill-template-test') {
  const result = spawnSync('node', [hookScript], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Skill',
      tool_input: { skill },
      session_id: sessionId,
      cwd,
    }),
    encoding: 'utf-8',
    env: { ...process.env, ...env },
  });
  expect(result.status).toBe(0);
}

function skillStateFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return skillStateFiles(path);
    return entry.name === 'skill-active-state.json' ? [path] : [];
  });
}

describe('pre-tool-use template Monitor commands', () => {
  const worker = { OMC_TEAM_WORKER: 'demo-team/worker-1' };

  it('blocks a team worker Monitor command the same way as the same Bash command', () => {
    const output = runPreToolUseHookRaw('Monitor', { command: 'tmux split-window -h' }, process.cwd(), worker);
    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it.each([
    'tmux -L work new-session -d',
    'echo ok && tmux join-pane -s 1',
    'echo $(tmux split-window)',
    'TMUX= tmux new-session -d',
    '/usr/bin/tmux split-window',
    'command tmux split-window',
    'exec tmux new-window',
    'nohup tmux new-session -d',
    '{ tmux split-window; }',
    'if true; then tmux new-window; fi',
    'timeout 5 tmux new-session',
    'timeout -s KILL 5 tmux split-window',
    "bash -c 'tmux split-window'",
    'sh -c "tmux split-window -h"',
    'eval "tmux split-window"',
    'eval tmux split-window',
    'echo "$(tmux split-window)"',
    'timeout 30s tmux split-window',
    'env -u TMUX tmux new-session -d',
    "timeout 5 bash -c 'tmux split-window'",
    "TMUX= bash -c 'tmux split-window'",
    "bash -euo pipefail -c 'tmux split-window'",
    'sudo -u x tmux split-window',
    'nice -n 10 tmux split-window',
    'sudo -n tmux split-window',
    'case "$x" in a) tmux split-window ;; esac',
    'setsid tmux new-session -d',
    'stdbuf -oL tmux split-window',
    'xargs tmux new-window',
    "# don't stop\ntmux split-window\necho 'ok'",
    "echo can\\'t; tmux split-window; echo 'x'",
    "cat > n.md <<'EOF'\ndon't\nEOF\ntmux split-window -P -F '#{pane_id}'",
    '/usr/bin/env tmux split-window',
    '/bin/env tmux split-window',
    '/usr/bin/timeout 5 tmux split-window',
    'nohup /usr/bin/env tmux split-window',
    '$(/usr/bin/env tmux split-window)',
    '\\tmux split-window',
    'env -S "tmux split-window"',
    'tmux -f /tmp/conf split-window',
    'tmux splitw -h',
    'tmux neww',
    'tmux new',
    'env tmux neww',
    'FOO=1 BAR=2 tmux joinp -t 1',
    'ls /usr/bin/tmux new',
    "printf '%s' 'env tmux neww'",
    'echo "tmux split-window -h"',
    'echo tmux split-window',
    'echo "x; tmux split-window"',
    "echo 'x; tmux new-session -d'",
    'echo "a && tmux new-window"',
    'echo "tmux split-window"',
    'rg \'tmux split-window\' src',
    'git log --grep="tmux new-window"',
    'env -S tmux split-window',
    'env -S "echo tmux split-window"',
    'env -iS "tmux split-window"',
    'env -S "-i tmux split-window"',
    'env --split-string=tmux split-window',
    'env --split-string="tmux split-window"',
    'find . -maxdepth 0 -exec tmux split-window \\;',
    'flock /tmp/l tmux split-window',
    'su -c "tmux new-window"',
    'coproc tmux new-session -d',
    '>/dev/null tmux split-window',
    'bash <<< "tmux split-window"',
    'echo "tmux split-window" | bash',
    "bash -c $'tmux split-window'",
    '"/usr/bin/env" tmux split-window',
    'watch tmux split-window',
    'ionice tmux split-window',
    '/usr/bin/env -i tmux new-window',
    'command \\tmux new-window',
    'command \\\\tmux new-window',
  ])('denies the worker tmux command %s without stopping the turn', (command) => {
    const output = runPreToolUseHookRaw('Bash', { command }, process.cwd(), worker);
    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it.each([
    'echo \'tmux\' split-window',
    "cat <<'EOF' > n.md\ndon't\nEOF",
    'sudo -n grep tmux new.log',
    'grep tmux new.log',
    'tmux list-panes',
    'tmux capture-pane -t x -p',
    'tmux -f /tmp/c list-panes',
    'cat docs/tmux.md',
    'tmux send-keys -t x "new" Enter',
  ])('lets the plain text %s through the worker tmux guard', (command) => {
    const output = runPreToolUseHookRaw('Bash', { command }, process.cwd(), worker);
    expect(output.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('keeps a long run of env wrappers fast and lets it through', () => {
    const started = performance.now();
    const output = runPreToolUseHookRaw('Bash', { command: `${'env -i '.repeat(40)}ls` }, process.cwd(), worker);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(output.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('decides a 20 000-character worker command within the time limit', () => {
    for (const unit of ['tmux -a b ', 'tmux -a ']) {
      const command = unit.repeat(Math.ceil(20000 / unit.length));
      const started = performance.now();
      const output = runPreToolUseHookRaw('Bash', { command }, process.cwd(), worker);
      expect(performance.now() - started).toBeLessThan(3000);
      expect(output.hookSpecificOutput?.permissionDecision).not.toBe('deny');
    }
  });

  it('lets a worker-safe Monitor command through the worker guard', () => {
    const output = runPreToolUseHookRaw('Monitor', { command: 'omc team api claim-task --input \'{"team_name":"demo-team","task_id":"1","worker":"worker-1"}\' --json' }, process.cwd(), worker);
    expect(output.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('lets a Monitor without a command through the worker guard', () => {
    const output = runPreToolUseHookRaw('Monitor', { description: 'watch the build' }, process.cwd(), worker);
    expect(output.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('asks before a destructive Monitor command in careful mode, and gives no decision for a harmless one', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-monitor-careful-')));
    try {
      const sid = 'monitor-careful-template';
      const stateFile = join(dir, 'state', 'sessions', sid, 'guard-state.json');
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileSync(stateFile, JSON.stringify({ careful: true, freeze: null, since: '2026-12-18T00:00:00.000Z' }));
      const decisionFor = (toolInput: Record<string, unknown>) => {
        const result = spawnSync('node', [hookScript], {
          input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Monitor', tool_input: toolInput, session_id: sid, cwd: dir }),
          encoding: 'utf-8',
          env: { ...process.env, OMC_SESSION_GUARD: '1', OMC_STATE_DIR: dir, OMC_TEAM_WORKER: '' },
        });
        expect(result.status).toBe(0);
        const output = JSON.parse(result.stdout.trim()) as { hookSpecificOutput?: { permissionDecision?: string } };
        return output.hookSpecificOutput?.permissionDecision;
      };
      expect(decisionFor({ command: 'rm -rf build' })).toBe('ask');
      expect(decisionFor({ command: 'tail -f build.log' })).toBeUndefined();
      expect(decisionFor({ description: 'watch the build' })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('pre-tool-use template team-worker delegation', () => {
  const worker = { OMC_TEAM_WORKER: 'demo-team/worker-1' };
  const call = { subagent_type: 'general-purpose', description: 'Nested spawn', prompt: 'Do the subtask on your own' };

  // Claude Code reports a subagent call as Agent; Task is the older name. Both must hit the worker deny.
  it.each(['Task', 'task', 'Agent', 'agent'])('denies a team worker %s call', (toolName) => {
    const output = runPreToolUseHookRaw(toolName, call, process.cwd(), worker);
    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(output.hookSpecificOutput?.permissionDecisionReason).toContain('cannot spawn/delegate');
  });

  it('does not refuse the same Agent call outside a team worker', () => {
    const output = runPreToolUseHookRaw('Agent', call, process.cwd(), { OMC_TEAM_WORKER: '', OMX_TEAM_WORKER: '' });
    expect(output.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });
});

describe('team api text form', () => {
  const worker = { OMC_TEAM_WORKER: 'demo-team/worker-1' };
  const input = '{"team_name":"demo-team","from_worker":"worker-1","to_worker":"leader-fixed"}';
  const head = `omc team api send-message --input '${input}' --text-stdin body <<'OMC_TEXT'`;
  const textForm = (text: string) => `${head}\n${text}\nOMC_TEXT`;

  it.each([
    ['tmux, omc team and $team words', 'use tmux split-window, omc team 3:executor and $team'],
    ['command substitution, backticks, an apostrophe and a backslash', "$(touch pwned) `id` it's \\bfoo"],
  ])('lets a text form through when the body holds %s', (_name, text) => {
    const output = runPreToolUseHookRaw('Bash', { command: textForm(text) }, process.cwd(), worker);
    expect(output.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it('lets a text form with --json through when the body holds a tmux command', () => {
    const command = `omc team api send-message --input '${input}' --text-stdin body --json <<'OMC_TEXT'\nuse tmux split-window\nOMC_TEXT`;
    const output = runPreToolUseHookRaw('Bash', { command }, process.cwd(), worker);
    expect(output.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });

  it.each([
    ['a tmux command on the line after the closing marker', `${textForm('hello')}\ntmux split-window -h`],
    ['an unquoted marker with tmux in the body', `omc team api send-message --input '${input}' --text-stdin body <<OMC_TEXT\nuse tmux split-window\nOMC_TEXT`],
    ['a team spawn after a semicolon on the command line', `omc team api send-message --input '${input}' --text-stdin body; omc team 3:executor x <<'OMC_TEXT'\nhello\nOMC_TEXT`],
    ['$team in the JSON on the command line', `omc team api send-message --input '{"team_name":"demo-team","to_worker":"$team"}' --text-stdin body <<'OMC_TEXT'\nhello\nOMC_TEXT`],
  ])('denies %s without stopping the turn', (_name, command) => {
    const output = runPreToolUseHookRaw('Bash', { command }, process.cwd(), worker);
    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('denies a command with a NUL byte, which the shell would drop', () => {
    const output = runPreToolUseHookRaw('Bash', { command: 't\u0000mux split-window -h' }, process.cwd(), worker);
    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('denies a text form whose body holds a NUL byte', () => {
    const output = runPreToolUseHookRaw('Bash', { command: textForm('hello\u0000') }, process.cwd(), worker);
    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput?.permissionDecision).toBe('deny');
  });

  it('reads the body of a broadcast or cleanup text form in full, and lets the same body through send-message', () => {
    const text = 'use tmux split-window';
    for (const verb of ['broadcast', 'cleanup']) {
      const command = `omc team api ${verb} --input '${input}' --text-stdin body <<'OMC_TEXT'\n${text}\nOMC_TEXT`;
      const output = runPreToolUseHookRaw('Bash', { command }, process.cwd(), worker);
      expect(output.hookSpecificOutput?.permissionDecision, verb).toBe('deny');
    }

    const output = runPreToolUseHookRaw('Bash', { command: textForm(text) }, process.cwd(), worker);
    expect(output.hookSpecificOutput?.permissionDecision).not.toBe('deny');
  });
});

describe('pre-tool-use template retired skill names', () => {
  it.each(RETIRED_SKILL_NAMES)('writes no skill state when the retired %s is invoked', (skill) => {
    const { root, project, env } = makeSkillFixture();
    try {
      invokeSkill(skill, project, env);
      expect(skillStateFiles(root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('still writes skill state for a live medium-protection skill', () => {
    const { root, project, env } = makeSkillFixture();
    try {
      invokeSkill('plan', project, env);
      expect(skillStateFiles(root)).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('pre-tool-use template ultragoal confirmation', () => {
  it('clears awaiting_confirmation of the invoking session and leaves other state alone', () => {
    const { root, project, env } = makeSkillFixture();
    try {
      const own = 'ultragoal-confirm-own';
      const other = 'ultragoal-confirm-other';
      // The first call creates the session's state directory, where its skill-active record sits.
      invokeSkill('ultragoal', project, env, own);
      const records = skillStateFiles(root);
      expect(records).toHaveLength(1);
      const ownDir = dirname(records[0]);
      const ownPath = join(ownDir, 'ultragoal-state.json');
      const otherDir = join(dirname(ownDir), other);
      const otherPath = join(otherDir, 'ultragoal-state.json');
      // The shared state file sits beside the sessions directory and may hold the state of another session.
      const sharedPath = join(dirname(dirname(ownDir)), 'ultragoal-state.json');
      mkdirSync(otherDir, { recursive: true });
      writeFileSync(ownPath, JSON.stringify({ active: true, session_id: own, awaiting_confirmation: true }));
      const otherText = JSON.stringify({ active: true, session_id: other, awaiting_confirmation: true });
      const sharedText = JSON.stringify({ active: true, session_id: other, awaiting_confirmation: true });
      writeFileSync(otherPath, otherText);
      writeFileSync(sharedPath, sharedText);

      invokeSkill('ultragoal', project, env, own);

      expect(JSON.parse(readFileSync(ownPath, 'utf-8'))).toEqual({ active: true, session_id: own });
      expect(readFileSync(otherPath, 'utf-8')).toBe(otherText);
      expect(readFileSync(sharedPath, 'utf-8')).toBe(sharedText);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['ralph', 'oh-my-claudecode:ralph', 'omc:ralph'])('clears awaiting_confirmation for the OMC form %s', (skill) => {
    const { root, project, env } = makeSkillFixture();
    try {
      const own = 'ralph-confirm-forms';
      // The first call creates the session's state directory, where its skill-active record sits.
      invokeSkill('plan', project, env, own);
      const [record] = skillStateFiles(root);
      const ownPath = join(dirname(record), 'ralph-state.json');
      writeFileSync(ownPath, JSON.stringify({ active: true, session_id: own, awaiting_confirmation: true }));

      invokeSkill(skill, project, env, own);

      expect(JSON.parse(readFileSync(ownPath, 'utf-8'))).toEqual({ active: true, session_id: own });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['inna-wtyczka:ralph', 'ralph'],
    ['inna-wtyczka:ultragoal', 'ultragoal'],
  ])('leaves state alone for the foreign plugin skill %s', (skill, mode) => {
    const { root, project, env } = makeSkillFixture();
    try {
      const own = 'foreign-skill-confirm';
      // The first call creates the session's state directory and its own skill-active record.
      invokeSkill('plan', project, env, own);
      const records = skillStateFiles(root);
      expect(records).toHaveLength(1);
      const [slotPath] = records;
      const slotText = readFileSync(slotPath, 'utf-8');
      const ownPath = join(dirname(slotPath), `${mode}-state.json`);
      const ownText = JSON.stringify({ active: true, session_id: own, awaiting_confirmation: true });
      writeFileSync(ownPath, ownText);

      invokeSkill(skill, project, env, own);

      expect(readFileSync(ownPath, 'utf-8')).toBe(ownText);
      expect(readFileSync(slotPath, 'utf-8')).toBe(slotText);
      expect(skillStateFiles(root)).toEqual(records);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('pre-tool-use template awaiting_confirmation write', () => {
  it.skipIf(process.platform === 'win32')('does not write through a link left at the temporary path', () => {
    const { root, project, env } = makeSkillFixture();
    try {
      const session = 'ralplan-confirm-link';
      // The first call creates the session's state directory, where its skill-active record sits.
      invokeSkill('ralplan', project, env, session);
      const records = skillStateFiles(root);
      expect(records).toHaveLength(1);
      const statePath = join(dirname(records[0]), 'ralplan-state.json');
      const victim = join(root, 'victim.json');
      const victimText = JSON.stringify({ hooks: {} });
      writeFileSync(victim, victimText);
      writeFileSync(statePath, JSON.stringify({ active: true, session_id: session, awaiting_confirmation: true }));
      symlinkSync(victim, `${statePath}.tmp`);

      invokeSkill('ralplan', project, env, session);

      expect(JSON.parse(readFileSync(statePath, 'utf-8'))).toEqual({ active: true, session_id: session });
      expect(readFileSync(victim, 'utf-8')).toBe(victimText);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('pre-tool-use template skill-active state write', () => {
  it('writes the skill-active record in place with no temporary file left behind', () => {
    const { root, project, env } = makeSkillFixture();
    try {
      const session = 'skill-active-plain-write';
      invokeSkill('plan', project, env, session);
      const records = skillStateFiles(root);
      expect(records).toHaveLength(1);
      expect(JSON.parse(readFileSync(records[0], 'utf-8'))).toMatchObject({
        active: true,
        skill_name: 'plan',
        session_id: session,
        reinforcement_count: 0,
        max_reinforcements: 5,
      });
      expect(readdirSync(dirname(records[0])).filter((name) => name.includes('.tmp'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('does not write through a link left at the temporary path', () => {
    const { root, project, env } = makeSkillFixture();
    try {
      const session = 'skill-active-tmp-link';
      // The first call creates the session's state directory, where its skill-active record sits.
      invokeSkill('plan', project, env, session);
      const records = skillStateFiles(root);
      expect(records).toHaveLength(1);
      const victim = join(root, 'victim.json');
      const victimText = JSON.stringify({ hooks: {} });
      writeFileSync(victim, victimText);
      symlinkSync(victim, `${records[0]}.tmp`);

      invokeSkill('plan', project, env, session);

      expect(readFileSync(victim, 'utf-8')).toBe(victimText);
      expect(JSON.parse(readFileSync(records[0], 'utf-8'))).toMatchObject({ active: true, skill_name: 'plan', session_id: session });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('does not write through a link left at the state path', () => {
    const { root, project, env } = makeSkillFixture();
    try {
      const session = 'skill-active-state-link';
      invokeSkill('plan', project, env, session);
      const records = skillStateFiles(root);
      expect(records).toHaveLength(1);
      const victim = join(root, 'victim.json');
      const victimText = JSON.stringify({ hooks: {} });
      writeFileSync(victim, victimText);
      rmSync(records[0]);
      symlinkSync(victim, records[0]);

      invokeSkill('plan', project, env, session);

      expect(readFileSync(victim, 'utf-8')).toBe(victimText);
      expect(lstatSync(records[0]).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('pre-tool-use template source extension detection', () => {
  it('does not warn for .json with stderr redirect', () => {
    const output = runPreToolUseHook(
      'cat ~/.claude/settings.json 2>/dev/null | python3 -m json.tool',
    );

    expect(output.continue).toBe(true);
    expect(output.suppressOutput).toBe(true);
    expect(hasDelegationNotice(output)).toBe(false);
  });

  it('still warns for real source files with redirection target', () => {
    const output = runPreToolUseHook('cat fragment.txt > src/app.js');
    const hookSpecificOutput = output.hookSpecificOutput as
      | { additionalContext?: string }
      | undefined;

    expect(output.continue).toBe(true);
    expect(hasDelegationNotice(output)).toBe(true);
    expect(hookSpecificOutput?.additionalContext).toContain('Bash command may modify source files');
  });

  describe('read-only commands and non-source redirect targets stay quiet', () => {
    it.each([
      ['grep over source files with a stderr redirect', 'grep -n foo *.mjs 2>/dev/null | head'],
      ['cat of a source file with a stderr redirect', 'cat src/app.mjs 2>/dev/null | head -20'],
      ['cat of a source file redirected to non-source log/txt', 'cat src/app.js > /tmp/out.txt'],
      ['executing .sh script with stdout redirect to log and stderr redirect', 'nohup bash batch-verify.sh 123 456 > batch-run.log 2>&1'],
      ['python script execution redirected to log', 'python3 scripts/measure.py > results.txt 2>&1'],
      ['node command piped to tee writing log', 'node build.js 2>&1 | tee build.log'],
      ['find for source files with a stderr redirect', 'ls -la; find . -name "*.mjs" 2>/dev/null'],
      ['write and source mention in different segments', 'echo hi > notes.txt; grep -n pattern app.ts'],
      ['non-source write followed by a source read', 'printf "%s" x > README.md && node --check hooks/run.mjs'],
    ])('does not warn: %s', (_label, command) => {
      const output = runPreToolUseHook(command);

      expect(output.continue).toBe(true);
      expect(hasDelegationNotice(output)).toBe(false);
    });
  });

  describe('throwaway scratchpad and temporary file writes stay quiet (Class 1)', () => {
    it.each([
      ['Write to macOS session scratchpad fixture', 'Write', { file_path: '/private/tmp/claude-501/project/session/scratchpad/corpus-fixture/tests/test_pairs.py' }],
      ['Edit to linux scratchpad fixture', 'Edit', { file_path: '/tmp/claude-user/project/session/scratchpad/test.js' }],
      ['Write to generic tmp path', 'Write', { file_path: '/tmp/test-fixture.ts' }],
      ['Edit to var tmp path', 'Edit', { file_path: '/var/tmp/run.sh' }],
    ])('does not warn for %s', (_label, toolName, input) => {
      const output = runPreToolUseHookRaw(toolName, input);

      expect(output.continue).toBe(true);
      expect(hasDelegationNotice(output)).toBe(false);
    });

    it('still warns for in-project source file writes', () => {
      const output = runPreToolUseHookRaw('Write', { file_path: 'src/app.ts' });
      const hookSpecificOutput = output.hookSpecificOutput as
        | { additionalContext?: string }
        | undefined;

      expect(output.continue).toBe(true);
      expect(hasDelegationNotice(output)).toBe(true);
      expect(hookSpecificOutput?.additionalContext).toContain('Direct Write on source file');
    });
  });

  describe('bounded path allowance agrees with the TypeScript helper', () => {
    it.each([
      ['/tmp/omc-fixture.ts', '/home/project', true],
      ['/tmp/project/src/app.ts', '/tmp/project', false],
      ['/tmp/project2/src/app.ts', '/tmp/project', true],
      ['/tmpfoo/src/app.ts', '/home/project', false],
      ['scratchpad/src/app.ts', '/home/project', false],
      ['C:\\Windows\\Temp\\fixture.ts', '/home/project', process.platform === 'win32'],
      ['C:\\Users\\alice\\AppData\\Local\\Temp\\fixture.ts', '/home/project', process.platform === 'win32'],
      ['\\\\server\\share\\fixture.ts', '/home/project', false],
    ] as const)('matches for %s from %s', (filePath, cwd, expected) => {
      expect(isAllowedPath(filePath, cwd)).toBe(expected);
      expect(isTempOrScratchpadPath(filePath, cwd)).toBe(expected && !filePath.startsWith('scratchpad'));

      const output = runPreToolUseHookRaw('Write', { file_path: filePath }, cwd);
      expect(hasDelegationNotice(output)).toBe(!expected);
    });

    it('allows an explicitly configured UNC temp root but not an arbitrary UNC share', () => {
      const hostIsWindows = process.platform === 'win32';
      const env = { TMP: '\\\\server\\share\\Temp' };
      const allowed = '\\\\server\\share\\Temp\\fixture.ts';
      const rejected = '\\\\server\\share\\Other\\fixture.ts';
      const previousTmp = process.env.TMP;
      process.env.TMP = env.TMP;
      try {
        expect(isAllowedPath(allowed, '/home/project')).toBe(hostIsWindows);
        expect(isAllowedPath(rejected, '/home/project')).toBe(false);
      } finally {
        if (previousTmp === undefined) delete process.env.TMP;
        else process.env.TMP = previousTmp;
      }

      const output = runPreToolUseHookRaw('Write', { file_path: allowed }, '/home/project', env);
      expect(hasDelegationNotice(output)).toBe(!hostIsWindows);
      expect(hasDelegationNotice(runPreToolUseHookRaw('Write', { file_path: rejected }, '/home/project', env))).toBe(true);
    });

    describe('skill curator lock', () => {
      // A learned skill under a throwaway OMC_HOME, with its usage record locked or unlocked.
      function learnedSkillWithUsage(locked: boolean): { home: string; skill: string } {
        const home = mkdtempSync(join(tmpdir(), 'omc-pre-tool-curator-'));
        const skill = join(home, 'learned.md');
        writeFileSync(skill, '---\nid: learned\nname: learned\ndescription: d\ntriggers: [x]\nsource: extracted\n---\n\n# learned\n');
        const curatorDir = join(home, 'omc-home', 'state', 'skill-curator');
        mkdirSync(curatorDir, { recursive: true });
        writeFileSync(join(curatorDir, 'usage.json'), JSON.stringify({
          [skill]: { injections: 1, firstSeen: 1, lastInjected: 1, pinned: false, locked, adopted: false, state: 'active' },
        }));
        return { home, skill };
      }

      function curatorDecision(output: Record<string, unknown>): { decision?: string; reason?: string } {
        const hookSpecificOutput = output.hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string } | undefined;
        return { decision: hookSpecificOutput?.permissionDecision, reason: hookSpecificOutput?.permissionDecisionReason };
      }

      it.each(['Edit', 'Write'])('denies %s on a locked learned skill in the standalone template', (tool) => {
        const { home, skill } = learnedSkillWithUsage(true);
        try {
          const decision = curatorDecision(runPreToolUseHookRaw(
            tool,
            { file_path: skill, old_string: 'a', new_string: 'b', content: 'c' },
            home,
            { OMC_HOME: join(home, 'omc-home'), OMC_SKILL_CURATOR: '1' },
          ));

          expect(decision.decision).toBe('deny');
          expect(decision.reason).toContain('is a locked learned skill');
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      });

      it('passes an unlocked learned skill when OMC_SKILL_CURATOR=1', () => {
        const { home, skill } = learnedSkillWithUsage(false);
        try {
          const decision = curatorDecision(runPreToolUseHookRaw(
            'Edit',
            { file_path: skill, old_string: 'a', new_string: 'b' },
            home,
            { OMC_HOME: join(home, 'omc-home'), OMC_SKILL_CURATOR: '1' },
          ));

          expect(decision.decision).not.toBe('deny');
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      });

      it('passes a locked learned skill when OMC_SKILL_CURATOR is unset', () => {
        const { home, skill } = learnedSkillWithUsage(true);
        try {
          const decision = curatorDecision(runPreToolUseHookRaw(
            'Edit',
            { file_path: skill, old_string: 'a', new_string: 'b' },
            home,
            { OMC_HOME: join(home, 'omc-home'), OMC_SKILL_CURATOR: undefined },
          ));

          expect(decision.decision).not.toBe('deny');
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      });
    });

    it('keeps absolute project metadata and CLAUDE_CONFIG_DIR decisions in parity', () => {
      const project = mkdtempSync(join(tmpdir(), 'omc-parity-project-'));
      const config = mkdtempSync(join(tmpdir(), 'omc-parity-config-'));
      const previousConfig = process.env.CLAUDE_CONFIG_DIR;
      process.env.CLAUDE_CONFIG_DIR = config;
      try {
        for (const target of [join(project, '.omc', 'state.ts'), join(config, 'agents', 'worker.ts')]) {
          expect(isAllowedPath(target, project)).toBe(true);
          expect(hasDelegationNotice(runPreToolUseHookRaw('Write', { file_path: target }, project, { CLAUDE_CONFIG_DIR: config }))).toBe(false);
        }
      } finally {
        if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
        else process.env.CLAUDE_CONFIG_DIR = previousConfig;
        rmSync(project, { recursive: true, force: true });
        rmSync(config, { recursive: true, force: true });
      }
    });
  });

  describe('canonical project and nested-repository rejection', () => {
    it('rejects a temp-looking project path even when the project is rooted under /tmp', () => {
      const project = mkdtempSync(join(tmpdir(), 'omc-project-'));
      try {
        const target = join(project, 'src', 'app.ts');
        expect(isTempOrScratchpadPath(target, project)).toBe(false);
        expect(isAllowedPath(target, project)).toBe(false);
        expect(hasDelegationNotice(runPreToolUseHookRaw('Write', { file_path: target }, project))).toBe(true);
      } finally {
        rmSync(project, { recursive: true, force: true });
      }
    });

    it('uses a nested tool-input cwd when the top-level hook cwd is absent', () => {
      const project = mkdtempSync(join(tmpdir(), 'omc-nested-cwd-'));
      try {
        const target = join(project, 'src', 'app.ts');
        const output = runPreToolUseHookRaw('Write', { file_path: target, cwd: project }, null);
        expect(hasDelegationNotice(output)).toBe(true);
      } finally {
        rmSync(project, { recursive: true, force: true });
      }
    });

    it('rejects a nearest-existing-parent symlink that resolves into the project', () => {
      const root = mkdtempSync(join(tmpdir(), 'omc-symlink-'));
      const project = join(root, 'project');
      const alias = join(root, 'temp-alias');
      mkdirSync(join(project, 'src'), { recursive: true });
      try {
        try {
          symlinkSync(project, alias, 'dir');
        } catch {
          return;
        }
        const target = join(alias, 'src', 'app.ts');
        expect(isTempOrScratchpadPath(target, project)).toBe(false);
        expect(isAllowedPath(target, project)).toBe(false);
        expect(hasDelegationNotice(runPreToolUseHookRaw('Write', { file_path: target }, project))).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('rejects symlink-plus-parent traversal that escapes the lexical temp root', () => {
      const root = mkdtempSync(join(tmpdir(), 'omc-symlink-parent-'));
      const alias = join(root, 'alias');
      try {
        try {
          symlinkSync('/opt', alias, 'dir');
        } catch {
          return;
        }
        const target = `${alias}/../etc/app.ts`;
        expect(isTempOrScratchpadPath(target, '/home/project')).toBe(false);
        expect(isAllowedPath(target, '/home/project')).toBe(false);
        expect(hasDelegationNotice(runPreToolUseHookRaw('Write', { file_path: target }, '/home/project'))).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('resolves GIT_DIR and GIT_WORK_TREE when cwd is a project subdirectory', () => {
      const root = mkdtempSync(join(tmpdir(), 'omc-git-env-'));
      const project = join(root, 'project');
      const subdir = join(project, 'nested');
      const gitDir = join(root, 'repo.git');
      mkdirSync(subdir, { recursive: true });
      try {
        execFileSync('git', ['init', '--bare', '--quiet', gitDir]);
        const target = join(project, 'src', 'app.ts');
        const env = { GIT_DIR: gitDir, GIT_WORK_TREE: project };
        const previousGitDir = process.env.GIT_DIR;
        const previousGitWorkTree = process.env.GIT_WORK_TREE;
        process.env.GIT_DIR = gitDir;
        process.env.GIT_WORK_TREE = project;
        try {
          expect(isAllowedPath(target, subdir)).toBe(false);
        } finally {
          if (previousGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = previousGitDir;
          if (previousGitWorkTree === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = previousGitWorkTree;
        }
        expect(hasDelegationNotice(runPreToolUseHookRaw('Write', { file_path: target }, subdir, env))).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('rejects a source target inside a nested temporary git repository', () => {
      const root = mkdtempSync(join(tmpdir(), 'omc-nested-git-'));
      const project = join(root, 'project');
      const nested = join(root, 'nested-repo');
      mkdirSync(project, { recursive: true });
      mkdirSync(nested, { recursive: true });
      try {
        execFileSync('git', ['init', '--quiet'], { cwd: nested });
        const target = join(nested, 'src', 'app.ts');
        expect(isTempOrScratchpadPath(target, project)).toBe(false);
        expect(hasDelegationNotice(runPreToolUseHookRaw('Write', { file_path: target }, project))).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('notice payload is bounded', () => {
    it('truncates a long command and reports its real length', () => {
      const filler = 'x'.repeat(500);
      const command = `sed -i "s/${filler}/y/" src/app.ts`;
      const output = runPreToolUseHook(command);
      const additionalContext = (
        output.hookSpecificOutput as { additionalContext?: string } | undefined
      )?.additionalContext;

      expect(hasDelegationNotice(output)).toBe(true);
      expect(additionalContext).toContain('Bash command may modify source files');
      expect(additionalContext).toContain(`(${command.length} chars)`);
      expect(additionalContext).not.toContain(filler);
    });

    it('leaves a short command intact', () => {
      const command = 'sed -i s/a/b/ src/app.ts';
      const additionalContext = (
        runPreToolUseHook(command).hookSpecificOutput as
          | { additionalContext?: string }
          | undefined
      )?.additionalContext;

      expect(hasDelegationNotice(runPreToolUseHook(command))).toBe(true);
      expect(additionalContext).not.toContain('chars)');
    });
  });

  describe('real source writes still warn', () => {
    it.each([
      ['in-place sed', 'sed -i s/a/b/ src/app.ts'],
      ['redirect into a source file', 'echo "x" > lib/util.js'],
      ['append into a source file', 'cat fragment.txt >> src/index.mjs'],
      ['tee into a source file', 'curl https://example.com/file.js | tee src/vendor.js'],
      ['source write after a read-only segment', 'ls -la | head; sed -i s/x/y/ src/main.py'],
    ])('warns: %s', (_label, command) => {
      const output = runPreToolUseHook(command);
      const hookSpecificOutput = output.hookSpecificOutput as
        | { additionalContext?: string }
        | undefined;

      expect(output.continue).toBe(true);
      expect(hasDelegationNotice(output)).toBe(true);
      expect(hookSpecificOutput?.additionalContext).toContain('Bash command may modify source files');
    });
  });

  describe('quote-aware Bash mutation matrix', () => {
    it.each([
      ['quoted redirect operator', "printf '%s' 'echo x > src/app.ts'", false],
      ['escaped redirect operator', 'echo x \\> src/app.ts', false],
      ['quoted source input redirect', 'cat < src/app.ts', false],
      ['stderr redirect only', 'cat src/app.ts 2>/dev/null', false],
      ['script stdout and stderr to logs', 'bash verify.sh > results.txt 2> errors.log', false],
      ['pipeline to a non-source tee destination', 'cat src/app.ts | tee build.log', false],
      ['tee dash-prefixed log after end-of-options', 'printf x | tee -- -build.log', false],
      ['tee multiple non-source operands after end-of-options', 'printf x | tee -- build.log -notes.txt', false],
      ['compound source read after log write', 'echo x > notes.txt; grep app.ts src/app.ts', false],
      ['subshell log write', '(echo x > output.txt)', false],
      ['shell -c log write', "bash -c 'echo x > /tmp/inner.log'", false],
      ['eval log write', "eval 'echo x > results.txt'", false],
      ['timeout wrapper with literal script log write', 'timeout 30 bash verify.sh > results.txt', false],
      ['sudo wrapper with literal script log write', 'sudo -n bash verify.sh > results.txt', false],
      ['sudo preserve-env list wrapping a source read', 'sudo --preserve-env=PATH cat src/app.ts', false],
      ['env wrapper with literal script log write', 'env -i bash verify.sh > results.txt', false],
      ['copy source into a log file', 'cp src/input.ts results.txt', false],
      ['install source into a log file', 'install src/input.ts results.txt', false],
      ['copy source into an explicit temp target directory', 'cp -t /tmp src/app.ts', false],
      ['install source into an explicit temp target directory', 'install --target-directory=/tmp src/app.ts', false],
      ['copy suffix option value is not a source operand', 'cp --suffix x.ts README.md build/', false],
      ['mv suffix option value is not a source operand', 'mv --suffix fake.ts README.md build/', false],
      ['touch reference operand is read-only', 'touch -r src/app.ts build.log', false],
      ['truncate reference operand is read-only', 'truncate -r src/app.ts build.log', false],
      ['truncate long reference operand is read-only', 'truncate --reference src/app.ts build.log', false],
      ['truncate equals reference operand is read-only', 'truncate --reference=src/app.ts build.log', false],
      ['pipeline stdin program writing only a log', "printf '%s\\n' 'echo x > build.log' | bash", false],
      ['pipeline stdin program is data for -c', "printf '%s\\n' 'echo x > src/app.ts' | bash -c 'true'", false],
      ['pipeline stdin program is data for a script operand', "printf '%s\\n' 'echo x > src/app.ts' | bash verify.sh", false],
      ['literal producer piped to a non-shell is data', "printf '%s\\n' 'echo x > src/app.ts' | cat", false],
      ['touch long reference operand is read-only', 'touch --reference src/app.ts build.log', false],
      ['non-in-place perl read', "perl -e 'print' src/input.ts", false],
      ['Perl include path is not in-place editing', "perl -Ilib -ne 'print' src/app.ts", false],
      ['read-only sed with --quiet', "sed --quiet -e '/foo/p' src/app.ts", false],
      ['read-only sed with --silent', "sed --silent -e '/foo/p' src/app.ts", false],
      ['read-only sed with -n', "sed -n -e 's/foo/bar/p' src/app.ts", false],
      ['comment containing redirect syntax', 'printf x > build.log # > src/app.ts', false],
      ['heredoc body containing redirect syntax', "cat <<'EOF' > build.log\n> src/app.ts\nEOF", false],
      ['shell script heredoc is data, not a program', "bash verify.sh <<'EOF'\nrm src/app.ts\nEOF", false],
      ['shell command-string heredoc is data, not a program', "bash -c 'cat >/dev/null' <<'EOF'\nrm src/app.ts\nEOF", false],
      ['non-stdin fd heredoc is data, not a program', "bash 3<<'EOF'\nrm src/app.ts\nEOF", false],
      ['shell script operand ending in a digit keeps heredoc as data', "bash verify3<<'EOF'\nrm src/app.ts\nEOF", false],
      ['digit-prefixed quoted heredoc is data', "cat <<'123' > build.log\necho x > src/app.ts\n123", false],
      ['digit-prefixed unquoted heredoc is data', "cat <<123 > build.log\necho x > src/app.ts\n123", false],
      ['overridden first stdin heredoc is not the program', "bash <<'ONE' <<'TWO'\necho x > src/app.ts\nONE\ntrue\nTWO", false],
      ['concatenated quoted heredoc word stays data', "cat <<'1'23 > build.log\ndata\n123\necho done", false],
      ['backslash-newline continues unquoted heredoc delimiter', "cat <<EO\\\nF > build.log\necho x > src/app.ts\nEOF", false],
      ['later file redirect overrides fd0 heredoc', "bash <<'EOF' </dev/null\necho x > src/app.ts\nEOF", false],
      ['later here-string overrides fd0 heredoc', "bash <<'EOF' <<<'true'\necho x > src/app.ts\nEOF", false],
      ['printf %b \\c stops remaining format arguments', "printf '%b%s' 'true\\c' 'echo x > src/app.ts' | bash", false],
      ['spaced IO number is a command not a redirect', '2 > build.log rm src/app.ts', false],
      ['redirected cat is not a pipeline passthrough', "printf '%s\\n' 'echo x > src/app.ts' | cat > build.log | bash", false],
      ['quoted IO number is a command not a redirect', "'2'> build.log rm src/app.ts", false],
      ['ampersand redirect does not take an IO prefix', '2&> build.log rm src/app.ts', false],
      ['escaped IO number is a command not a redirect', '\\2>build.log rm src/app.ts', false],
      ['env printf format \\c uses GNU stop', "env printf 'true\\n\\cecho x > src/app.ts\\n' | bash", false],
      ['printf -v writes no pipeline stdout', "printf -v var '%s\\n' 'echo x > src/app.ts' | bash", false],
      ['gnu printf format \\c stops remaining output', "/usr/bin/printf 'true\\n\\cecho x > src/app.ts\\n' | bash", false],
      ['unknown printf format escape keeps the backslash', "printf 'echo x \\> src/app.ts\\n' | bash", false],
      ['echo -- is data not end-of-options', "echo -- 'rm src/app.ts' | bash", false],
      ['single-quoted backslash does not hide a later data heredoc', "printf '%s' '\\' > build.log; cat <<EOF > build.log\necho x > src/app.ts\nEOF", false],
      ['unrecognized echo option stays output data', 'echo -x rm src/app.ts | bash', false],
      ['unsupported ANSI-C escape keeps the backslash', "echo $'echo x \\> src/app.ts' | bash", false],
      ['double-quoted nonspecial backslash is not a source path', 'rm "src/app.\\ts"', false],
      ['NUL-truncated empty -c argument is not the next word', "bash -c $'\\c@junk' 'rm src/app.ts'", false],
      ['empty quoted redirect target is invalid not a source write', "echo x > '' rm src/app.ts", false],
      ['printf %b doubled backslash keeps escaped redirect', "printf '%b' 'echo x \\\\> src/app.ts\\n' | bash", false],
      ['gnu printf invalid \\U is not a reconstructed rm', "/usr/bin/printf '\\UFFFFFFFFrm src/app.ts\\n' | bash", false],
      ['builtin printf over-max \\U is not a reconstructed rm', "printf '\\U00110000rm src/app.ts\\n' | bash", false],
      ['command -v does not unwrap rm', 'command -v rm src/app.ts', false],
      ['command -V does not unwrap rm', 'command -V rm src/app.ts', false],
      ['invalid printf option produces no stdout program', "printf -x 'rm src/app.ts' | bash", false],
      ['echo -E does not expand escapes into a stdin program', "echo -E 'true\\nrm src/app.ts' | bash", false],
      ['invalid plus option after -c is not a program', "bash -c +z 'rm src/app.ts'", false],
      ['plus-D after -c dumps strings and does not run the command', "bash -c +D 'rm src/app.ts'", false],
      ['bash -n -c does not execute the command string', "bash -n -c 'rm src/app.ts'", false],
      ['bash -o noexec -c does not execute the command string', "bash -o noexec -c 'rm src/app.ts'", false],
      ['builtin rm is not a shell builtin', 'builtin rm src/app.ts', false],
      ['path-qualified printf is not a shell builtin', "builtin /usr/bin/printf '%s\\n' 'rm src/app.ts' | bash", false],
      ['invalid -O argument aborts before -c', "bash -O -n -c 'rm src/app.ts'", false],
      ['script operand then -c is not a command string', "bash /dev/null -c 'rm src/app.ts'", false],
      ['cat -n -- - is not a byte-preserving passthrough', "printf '%s\\n' 'rm src/app.ts' | cat -n -- - | bash", false],
      ['second -- after option delimiter is a cat filename', "printf '%s\\n' 'rm src/app.ts' | cat -- -- | bash", false],
      ['cat -u with stdin redirect is not pipeline passthrough', "printf '%s\\n' 'rm src/app.ts' | cat -u < /etc/hosts | bash", false],
      ['prefix file before stdin operand is not a transparent cat', "printf '%s\\n' 'rm src/app.ts' | cat /etc/hosts - | bash", false],
      ['suffix file after stdin operand is not a transparent cat', "printf '%s' 'rm src/app.ts' | cat - /etc/hosts | bash", false],
      ['later missing file after stdin operand is not modeled as passthrough', "printf '%s\\n' 'rm src/app.ts' | cat - -- -- | bash", false],
      ['here-string then stdin redirect is not the effective program', "cat <<< 'rm src/app.ts' < /dev/null | bash", false],
      ['direct-shell here-string then stdin redirect is not the program', "bash <<< 'rm src/app.ts' < /dev/null", false],
      ['named coprocess writing only a log', 'coproc worker bash verify.sh > results.log', false],
    ] as const)('stays quiet: %s', (_label, command, expectedWarning) => {
      expect(hasDelegationNotice(runPreToolUseHook(command))).toBe(expectedWarning);
    });

    it.each([
      ['quoted source redirect target', "echo x > 'src/app.ts'", true],
      ['escaped source redirect target', 'echo x > src/app\\.ts', true],
      ['escaped-space source redirect target', 'echo x > src/foo\\ bar.ts', true],
      ['multiple redirects with a source target', 'echo x > notes.txt > src/app.ts', true],
      ['pipeline tee source target', 'printf x | tee src/app.ts', true],
      ['tee unquoted dash-prefixed source after end-of-options', 'printf x | tee -- -generated.ts', true],
      ['tee quoted dash-prefixed source after end-of-options', "printf x | tee -- '-generated.ts'", true],
      ['tee multiple operands including dash-prefixed source', 'printf x | tee -- build.log -generated.ts notes.txt', true],
      ['tee supported option before dash-prefixed source', 'printf x | tee -a -- -generated.ts', true],
      ['tee ambiguous dynamic option', 'printf x | tee "$TEE_OPTION" build.log', true],
      ['compound source write', 'echo x > notes.txt; echo y > src/app.ts', true],
      ['conditional reserved-word source write', 'if true; then sed -i s/a/b/ src/app.ts; fi', true],
      ['loop reserved-word source write', 'while true; do rm src/app.ts; done', true],
      ['coprocess reserved-word source write', 'coproc rm -f src/app.ts', true],
      ['named coprocess source write', 'coproc worker rm -f src/app.ts', true],
      ['subshell source write', '(echo x > src/app.ts)', true],
      ['shell -c source write', "bash -c 'echo x > src/app.ts'", true],
      ['shell heredoc program source write', "bash <<'EOF'\necho hacked > src/app.ts\nEOF", true],
      ['final stdin heredoc is the program', "bash <<'ONE' <<'TWO'\ntrue\nONE\necho hacked > src/app.ts\nTWO", true],
      ['digit-prefixed quoted shell heredoc is a program', "bash <<'123'\necho hacked > src/app.ts\n123", true],
      ['stdin heredoc is scoped to its command', "bash <<'ONE'; cat <<'TWO'\necho hacked > src/app.ts\nONE\ntrue\nTWO", true],
      ['printf format assembles pipeline stdin program', "printf 'echo x > %s\\n' src/app.ts | bash", true],
      ['printf width-qualified conversion assembles stdin program', "printf '%1s\\n' 'echo x > src/app.ts' | bash", true],
      ['printf format octal escape with conversion assembles stdin program', "printf '%s\\012' 'echo x > src/app.ts' | bash", true],
      ['printf format hex escape with conversion assembles stdin program', "printf '%s\\x0a' 'echo x > src/app.ts' | bash", true],
      ['printf precision selects redirect from argument', "printf 'echo x %.1s src/app.ts\\n' '>ignored' | bash", true],
      ['printf unicode format escape assembles redirect', "printf 'echo x \\u003e %s\\n' src/app.ts | bash", true],
      ['printf long unicode format escape assembles redirect', "printf 'echo x \\U0000003e %s\\n' src/app.ts | bash", true],
      ['heredoc producer piped into a stdin shell', "cat <<'EOF' | bash\necho x > src/app.ts\nEOF", true],
      ['nonzero heredoc duplicated onto stdin is a program', "bash 3<<'EOF' 0<&3\necho x > src/app.ts\nEOF", true],
      ['spaced dup source fd still transfers stdin', "bash 3<<'EOF' 0<& 3\necho x > src/app.ts\nEOF", true],
      ['printf %b expands argument escapes into a stdin program', "printf '%b' 'true\\necho x > src/app.ts\\n' | bash", true],
      ['printf %b expands octal argument escapes into a stdin program', "printf '%b' 'true\\012echo x > src/app.ts\\012' | bash", true],
      ['printf %b expands hex argument escapes into a stdin program', "printf '%b' 'true\\x0aecho x > src/app.ts\\x0a' | bash", true],
      ['printf reuses format for remaining stdin program args', "printf '%s\\n' true 'echo x > src/app.ts' | bash", true],
      ['duplicate-text stdin heredoc owners stay distinct', "bash <<'EOF';bash <<'EOF'\necho hacked > src/app.ts\nEOF\ntrue\nEOF", true],
      ['concatenated quoted heredoc word does not swallow following writes', "cat <<'1'23 > build.log\ndata\n123\necho hacked > src/app.ts\necho done", true],
      ['pipeline stdin shell program source write', "printf '%s\\n' 'echo x > src/app.ts' | bash", true],
      ['leading IO number is not the executable', '2>/dev/null sed -i s/a/b/ src/app.ts', true],
      ['arithmetic shift is not a heredoc', '(( x = 1 << 2 )); echo x > src/app.ts', true],
      ['escaped quote in double-quoted heredoc delimiter', "cat <<\"E\\\"OF\" > build.log\ndata\nE\"OF\necho x > src/app.ts", true],
      ['bash printf format \\\\c does not stop output', "printf 'true\\n\\cecho x > src/app.ts\\n' | bash", true],
      ['nonspecial backslash in double-quoted heredoc delimiter', "cat <<\"E\\qOF\" > build.log\ndata\nE\\qOF\necho x > src/app.ts", true],
      ['stderr-only cat redirect still forwards stdin', "printf '%s\\n' 'echo x > src/app.ts' | cat 2> build.log | bash", true],
      ['stderr close on cat still forwards stdin', "printf '%s\\n' 'echo x > src/app.ts' | cat 2>&- | bash", true],
      ['arg suffix is not a destination fd for stdin dup', "bash 4<<'EOF' -s arg3<&4\necho x > src/app.ts\nEOF", true],
      ['heredoc dup after a long preceding command', "printf '%s' 123456789012345678901234567890 > build.log; bash 3<<'EOF' 0<&3\necho x > src/app.ts\nEOF", true],
      ['literal program through an intermediary cat stage', "printf '%s\\n' 'echo x > src/app.ts' | cat | bash", true],
      ['echo pipeline stdin shell program source write', "echo 'echo x > src/app.ts' | bash", true],
      ['echo joins arguments with spaces for recursive scan', 'echo rm src/app.ts | bash', true],
      ['ANSI-C apostrophe in command substitution still scans rm', "echo \"$(printf '%s' $'x\\')' \\'; rm src/app.ts)\" > build.log", true],
      ['ANSI-C quoted text is not a heredoc marker', "printf '%s' $'x\\' <<EOF' \\' > build.log\nrm src/app.ts", true],
      ['explicit stdin pipeline shell program source write', "printf '%s\\n' 'echo x > src/app.ts' | bash -s", true],
      ['ANSI-C quoted heredoc delimiter is decoded', "cat <<$'EOF' > build.log\ndata\nEOF\nrm src/app.ts", true],
      ['ANSI-C encoded operand still deletes the source file', "rm $'src/app.\\x74s'", true],
      ['ANSI-C encoded redirect in echo program', "echo $'echo x \\x3e src/app.ts' | bash", true],
      ['short ANSI-C \\u escape decodes a redirect', "echo $'echo x \\u3e src/app.ts' | bash", true],
      ['out-of-range ANSI-C \\U does not abort later rm', "printf '%s' $'\\UFFFFFFFF' > build.log; rm src/app.ts", true],
      ['ANSI-C \\cJ inserts a newline into a pipeline program', "echo $'true\\cJrm src/app.ts' | bash", true],
      ['ANSI-C NUL from \\c@ truncates the operand', "rm $'src/app.ts\\c@junk'", true],
      ['NUL-truncated ANSI-C heredoc delimiter still terminates', "cat <<$'EOF\\c@junk' > build.log\ndata\nEOF\nrm src/app.ts", true],
      ['invalid printf \\U does not abort later rm', "printf '\\UFFFFFFFF'; rm src/app.ts", true],
      ['quoted heredoc body backslash is not a line continuation', "cat <<'EOF' > build.log\ndata\\\nEOF\nrm src/app.ts", true],
      ['bash -c then -x still executes the command string', "bash -c -x 'rm src/app.ts'", true],
      ['head -n 1 heredoc still forwards stdin to bash', "head -n 1 <<'EOF' | bash\nrm src/app.ts\ntrue\nEOF", true],
      ['here-string is a shell stdin program', "bash <<< 'rm src/app.ts'", true],
      ['echo -e expands newline into a stdin program', "echo -e 'true\\nrm src/app.ts' | bash", true],
      ['escaped backtick does not close command substitution', "echo \"`echo \\\\\\`; rm src/app.ts`\" > build.log", true],
      ['locale-quoted heredoc delimiter still terminates', 'cat <<$"EOF" > build.log\ndata\nEOF\nrm src/app.ts', true],
      ['ANSI-C quote inside backticks does not close substitution', "echo \"`printf '%s' $'x\\''; rm src/app.ts`\" > build.log", true],
      ['echo -e \\c stops further output', "echo -e 'rm src/app.ts\\c junk' | bash", true],
      ['echo -e short \\u decodes a redirect', "echo -e 'echo x \\u3e src/app.ts' | bash", true],
      ['echo -e Unicode NUL does not hide following rm', "echo -e '\\u0rm src/app.ts' | bash", true],
      ['bash -c plus-option still executes the command string', "bash -c +x 'rm src/app.ts'", true],
      ['unexpanded dollar-paren heredoc delimiter still terminates', "cat <<$(printf EOF) > build.log\ndata\n$(printf EOF)\nrm src/app.ts", true],
      ['nested parameter expansion in dollar-paren delimiter still terminates', "cat <<$(echo ${x-)}) > build.log\ndata\n$(echo ${x-)})\nrm src/app.ts", true],
      ['literal brace in parameter default does not swallow delimiter', "cat <<$(echo ${x:-{}) > build.log\ndata\n$(echo ${x:-{})\nrm src/app.ts", true],
      ['bash -c plus-i still executes the command string', "bash -c +i 'rm src/app.ts'", true],
      ['valid plus option still reads stdin program', "printf '%s\\n' 'rm src/app.ts' | bash +x", true],
      ['builtin printf pipeline producer is inspected', "builtin printf '%s\\n' 'rm src/app.ts' | bash", true],
      ['builtin echo pipeline producer is inspected', "builtin echo 'rm src/app.ts' | bash", true],
      ['trailing -n after -c command is $0 not noexec', "bash -c 'rm src/app.ts' -n", true],
      ['builtin command still invokes rm', 'builtin command rm src/app.ts', true],
      ['dash-prefixed rcfile is a filename operand', "bash --rcfile -foo -c 'rm src/app.ts'", true],
      ['later +n clears noexec', "bash -n +n -c 'rm src/app.ts'", true],
      ['cat -- - is a stdin passthrough', "printf '%s\\n' 'rm src/app.ts' | cat -- - | bash", true],
      ['cat -u -- - is a byte-preserving passthrough', "printf '%s\\n' 'rm src/app.ts' | cat -u -- - | bash", true],
      ['no-op 0<&0 keeps pipeline stdin on cat', "printf '%s\\n' 'rm src/app.ts' | cat -u 0<&0 | bash", true],
      ['head -c slices stdin before the shell program', "head -c 13 <<'EOF' | bash\nrm src/app.tsJUNK\nEOF", true],
      ['cat here-string feeds a pipeline program', "cat <<< 'rm src/app.ts' | bash", true],
      ['tail attached +count still transforms stdin', "tail -n+2 <<'EOF' | bash\n#\nrm src/app.ts\nEOF", true],
      ['byte-neutral /dev/null cat operand still forwards stdin', "printf '%s\\n' 'rm src/app.ts' | cat - /dev/null | bash", true],
      ['later here-string overrides earlier stdin redirect', "cat < /dev/null <<< 'rm src/app.ts' | bash", true],
      ['here-string survives fd-zero self-duplication', "cat <<< 'rm src/app.ts' 0<&0 | bash", true],
      ['here-string restored through fd duplication', "cat <<< 'rm src/app.ts' 3<&0 0<&3 | bash", true],
      ['direct-shell later here-string overrides stdin redirect', "bash < /dev/null <<< 'rm src/app.ts'", true],
      ['saved pipeline stdin restored after here-string', "printf '%s\\n' 'rm src/app.ts' | cat 3<&0 <<< 'echo safe' 0<&3 | bash", true],
      ['saved pipeline stdin restored by moving fd', "printf '%s\\n' 'rm src/app.ts' | cat 3<&0 <<< 'echo safe' 0<&3- | bash", true],
      ['self-move 0<&0- keeps a here-string', "cat <<< 'rm src/app.ts' 0<&0- | bash", true],
      ['dynamic duplication target is scanned conservatively', "fd=0; cat <<< 'rm src/app.ts' 0<&$fd | bash", true],
      ['executing long option --noediting still runs -c', "bash --noediting -c 'rm src/app.ts'", true],
      ['stdin -n +n clears noexec', "printf '%s\\n' 'rm src/app.ts' | bash -n +n", true],
      ['lone dash is bash stdin like --', "bash - <<'EOF'\nrm src/app.ts\nEOF", true],
      ['pipeline into lone dash bash', "printf '%s\\n' 'rm src/app.ts' | bash -", true],
      ['explicit stdin shell heredoc source write', "bash -s <<'EOF'\necho hacked > src/app.ts\nEOF", true],
      ['explicit fd zero shell heredoc source write', "bash 0<<'EOF'\necho hacked > src/app.ts\nEOF", true],
      ['shell rcfile option still reads heredoc program', "bash --rcfile /tmp/rc <<'EOF'\necho hacked > src/app.ts\nEOF", true],
      ['shell shopt option still reads heredoc program', "bash -O extglob <<'EOF'\necho hacked > src/app.ts\nEOF", true],
      ['shell option value still reads heredoc program', "bash -o posix <<'EOF'\necho hacked > src/app.ts\nEOF", true],
      ['shell stdin program with digit-suffixed argument still recurses', "bash -s arg3<<'EOF'\necho hacked > src/app.ts\nEOF", true],
      ['shell stdin program with escaped-space digit argument still recurses', "bash -s arg\\ 3<<'EOF'\necho hacked > src/app.ts\nEOF", true],
      ['shell -c option terminator source write', "bash -c -- 'echo x > src/app.ts'", true],
      ['shell -c dynamic code', 'bash -c "$CODE"', true],
      ['shell dynamic option before quoted code', "bash $FLAG 'echo x > src/app.ts'", true],
      ['dynamic shell executable', "$SHELL -c 'echo x > src/app.ts'", true],
      ['eval source write', "eval 'echo x > src/app.ts'", true],
      ['eval dynamic code', 'eval "$CODE"', true],
      ['timeout wrapper source mutation', 'timeout 30 sed -i s/a/b/ src/app.ts', true],
      ['sudo wrapper source mutation', 'sudo -n sed -i s/a/b/ src/app.ts', true],
      ['env wrapper source mutation', 'env -i sed -i s/a/b/ src/app.ts', true],
      ['environment output target', 'echo x > "$OUT"', true],
      ['command substitution output target', 'echo x > $(printf src/app.ts)', true],
      ['process substitution output target', 'echo x > >(tee src/app.ts)', true],
      ['process substitution nested source write', 'cat < <(echo x > src/app.ts)', true],
      ['rm source target', 'rm -f src/app.ts', true],
      ['rm dash-prefixed source after end-of-options', 'rm -- -generated.ts', true],
      ['mv source target', 'mv src/app.ts results.txt', true],
      ['cp source destination', 'cp src/input.txt src/app.ts', true],
      ['cp target-directory source operand', 'cp -t src generated.ts', true],
      ['cp joined target-directory source path', 'cp --target-directory=src/app.ts input.txt', true],
      ['cp dynamic joined target-directory', 'cp --target-directory="$DEST" input.txt', true],
      ['install long target-directory source operand', 'install --target-directory=src generated.ts', true],
      ['install joined target-directory source path', 'install --target-directory=src/app.ts input.txt', true],
      ['install dynamic joined target-directory', 'install --target-directory="$DEST" input.txt', true],
      ['install source destination', 'install src/input.txt src/app.ts', true],
      ['touch source target', 'touch src/app.ts', true],
      ['touch dash-prefixed source after end-of-options', 'touch -- -generated.ts', true],
      ['truncate source target', 'truncate -s 0 src/app.ts', true],
      ['in-place sed source target', 'sed -i s/a/b/ src/app.ts', true],
      ['in-place sed dash-prefixed source after end-of-options', 'sed -i s/a/b/ -- -generated.ts', true],
      ['in-place sed attached backup suffix', "sed -ibak 's/a/b/' src/app.ts", true],
      ['in-place sed dotted backup suffix', "sed -i.bak 's/a/b/' src/app.ts", true],
      ['in-place sed long backup suffix', "sed --in-place=bak 's/a/b/' src/app.ts", true],
      ['in-place sed dynamic option', 'FLAGS=-i; sed "$FLAGS" s/a/b/ src/app.ts', true],
      ['BSD in-place sed option', "sed -I.bak 's/a/b/' src/app.ts", true],
      ['in-place perl source target', "perl -pi -e 's/a/b/' src/app.ts", true],
      ['redirect glob-expanded source target', 'printf x > src/*.ts', true],
      ['redirect brace-expanded source target', 'printf x > src/{a,b}.ts', true],
      ['rm glob-expanded source target', 'rm src/*.ts', true],
      ['mv brace-expanded source target', 'mv generated.ts src/{a,b}.ts', true],
      ['sed glob-expanded source target', 'sed -i s/a/b/ src/*.ts', true],
      ['tee glob-expanded source target', 'printf x | tee src/*.ts', true],
      ['cp brace-expanded source destination', 'cp generated.txt src/{a,b}.ts', true],
      ['install glob-expanded source destination', 'install generated.txt src/*.ts', true],
      ['touch brace-expanded source target', 'touch src/{a,b}.ts', true],
      ['commented heredoc marker cannot hide following mutation', ': # <<EOF\nrm src/app.ts', true],
    ] as const)('warns: %s', (_label, command, expectedWarning) => {
      expect(hasDelegationNotice(runPreToolUseHook(command))).toBe(expectedWarning);
    });

    it.each(['cp', 'install'])('warns when %s writes a source basename into an existing directory', command => {
      const project = mkdtempSync(join(tmpdir(), `omc-${command}-directory-`));
      mkdirSync(join(project, 'build'), { recursive: true });
      try {
        expect(hasDelegationNotice(runPreToolUseHook(`${command} src/input.ts build/`, project))).toBe(true);
      } finally {
        rmSync(project, { recursive: true, force: true });
      }
    });
  });
});
