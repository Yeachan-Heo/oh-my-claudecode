import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCheckpoint,
  listCheckpoints,
  rollbackToCheckpoint,
} from '../../src/features/checkpoint/index.js';
import { AUTO_CHECKPOINT_TIMEOUT_NOTICE, onPreTool, onTurn } from '../../scripts/lib/auto-checkpoint.mjs';
import { autoCheckpointsOn } from '../../scripts/lib/auto-checkpoint-switch.mjs';
import { bashOnlyReads } from '../../scripts/lib/effect-guard.mjs';

const root = process.cwd();
const KEYWORD_DETECTOR = join(root, 'scripts', 'keyword-detector.mjs');
const PRE_TOOL_ENFORCER = join(root, 'scripts', 'pre-tool-enforcer.mjs');
const SWITCHES = [
  'OMC_AUTO_CHECKPOINT',
  'OMC_AUTO_CHECKPOINT_KEEP',
  'OMC_AUTO_CHECKPOINT_DAYS',
  'OMC_AUTO_COMMIT',
  'OMC_AUTO_COMMIT_DIRTY',
];

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** A repository with one commit; `.omc/` is the hook state directory, so it is ignored by the snapshot. */
function gitRepo(): string {
  const dir = tempDir('omc-auto-cp-');
  git(dir, ['init', '-q']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
  return dir;
}

interface HookResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Sandbox env: HOME and OMC_HOME point at a temp home, so no real ~/.omc is touched. */
function hookEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMC_HOME: join(home, 'omc-home'), ...extra };
  for (const name of SWITCHES) if (!(name in extra)) delete env[name];
  delete env.DISABLE_OMC;
  delete env.OMC_TEAM_WORKER;
  return env;
}

function runHook(script: string, payload: Record<string, unknown>, cwd: string, env: NodeJS.ProcessEnv): Promise<HookResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [script], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

/** One user turn: the prompt, then the tool calls of the turn. */
async function userTurn(cwd: string, home: string, env: NodeJS.ProcessEnv, prompt: string, tools: Array<Record<string, unknown>>): Promise<void> {
  const result = await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt, cwd }, cwd, hookEnv(home, env));
  expect(result.code).toBe(0);
  for (const tool of tools) {
    const hook = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd, ...tool }, cwd, hookEnv(home, env));
    expect(hook.code).toBe(0);
  }
}

const WRITE_A = { tool_name: 'Write', tool_input: { file_path: 'a.txt' } };
const BASH_AG1 = { tool_name: 'Bash', agent_id: 'ag1', tool_input: { command: 'ls' } };

describe('auto checkpoints from the keyword and pre-tool hooks', () => {
  it('writes one checkpoint per turn and none for a later agent whose tree is unchanged, and moves no HEAD', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const headBefore = git(dir, ['rev-parse', 'HEAD']);

    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '1' }, 'fix bug', [WRITE_A, WRITE_A, BASH_AG1]);

    const labels = listCheckpoints(dir).map((entry) => entry.label).sort();
    expect(labels).toEqual(['auto t1 s1/main: fix bug']);
    expect(git(dir, ['rev-parse', 'HEAD'])).toBe(headBefore);
  });

  it('gives a later agent its own point when the tree changed after the main agent wrote', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const env = { OMC_AUTO_CHECKPOINT: '1' };
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
    const main = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, ...WRITE_A }, dir, hookEnv(home, env));
    expect(main.code).toBe(0);
    writeFileSync(join(dir, 'a.txt'), 'agent edit\n');
    const ag1 = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, ...BASH_AG1 }, dir, hookEnv(home, env));
    expect(ag1.code).toBe(0);

    const labels = listCheckpoints(dir).map((entry) => entry.label).sort();
    expect(labels).toEqual(['auto t1 s1/ag1: fix bug', 'auto t1 s1/main: fix bug']);
  });

  it('creates nothing while OMC_AUTO_CHECKPOINT=0', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');

    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '0' }, 'fix bug', [WRITE_A, BASH_AG1]);

    expect(listCheckpoints(dir)).toHaveLength(0);
  });

  it('adds no ref when the next turn finds the tree unchanged', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');

    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '1' }, 'first', [WRITE_A]);
    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '1' }, 'second', [WRITE_A]);

    expect(listCheckpoints(dir)).toHaveLength(1);
  });

  it('keeps only the newest auto checkpoints on the next write, and never prunes other labels', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    createCheckpoint(dir, 'manual');
    createCheckpoint(dir, 'manual two');
    for (let turn = 1; turn <= 60; turn++) {
      writeFileSync(join(dir, 'a.txt'), `turn ${turn}\n`);
      createCheckpoint(dir, `auto t${turn} main: task`);
    }

    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '1' }, 'last', [WRITE_A]);

    const labels = listCheckpoints(dir).map((entry) => entry.label);
    expect(labels.filter((label) => label.startsWith('auto ')).length).toBe(50);
    expect(labels.filter((label) => label === 'manual' || label === 'manual two')).toHaveLength(2);
  }, 180_000);

  it('honours OMC_AUTO_CHECKPOINT_KEEP', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    for (let turn = 1; turn <= 4; turn++) {
      writeFileSync(join(dir, 'a.txt'), `turn ${turn}\n`);
      createCheckpoint(dir, `auto t${turn} main: task`);
    }

    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '1', OMC_AUTO_CHECKPOINT_KEEP: '2' }, 'last', [WRITE_A]);

    expect(listCheckpoints(dir).filter((entry) => entry.label.startsWith('auto '))).toHaveLength(2);
  });
});

describe('automatic checkpoint switch, read-only skip, secrets and undo', () => {
  it('reads OMC_AUTO_CHECKPOINT: 0 turns it off, 1 turns it on outside git, unset is on only in git', () => {
    const repo = gitRepo();
    const plain = tempDir('omc-auto-plain-');
    expect(autoCheckpointsOn(repo, {})).toBe(true);
    expect(autoCheckpointsOn(repo, { OMC_AUTO_CHECKPOINT: '0' })).toBe(false);
    expect(autoCheckpointsOn(plain, {})).toBe(false);
    expect(autoCheckpointsOn(plain, { OMC_AUTO_CHECKPOINT: '1' })).toBe(true);
  });

  it('is on by default in a git repository', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');

    await userTurn(dir, home, {}, 'fix bug', [WRITE_A]);

    expect(listCheckpoints(dir).map((entry) => entry.label)).toEqual(['auto t1 s1/main: fix bug']);
  });

  it('takes no point for a read-only Bash call; the turn takes its point at its first write', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const readOnly = { tool_name: 'Bash', agent_id: 'ag1', tool_input: { command: 'cat a.txt' } };
    const writing = { tool_name: 'Bash', agent_id: 'ag1', tool_input: { command: 'echo x > a.txt' } };

    await userTurn(dir, home, {}, 'look', [readOnly]);
    expect(listCheckpoints(dir)).toHaveLength(0);
    await userTurn(dir, home, {}, 'fix', [readOnly, writing]);

    expect(listCheckpoints(dir).map((entry) => entry.label)).toEqual(['auto t2 s1/ag1: fix']);
  });

  it('matches read-only Bash texts: reads and descriptor redirections only', () => {
    expect(bashOnlyReads('cat a.txt')).toBe(true);
    expect(bashOnlyReads('grep -r foo . 2>/dev/null')).toBe(true);
    expect(bashOnlyReads('cat a.txt > x')).toBe(false);
    expect(bashOnlyReads('ls | sh')).toBe(false);
    expect(bashOnlyReads('echo $(rm x)')).toBe(false);
  });

  it('leaves untracked files that look like secrets out of the snapshot', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    writeFileSync(join(dir, '.env'), 'TOKEN=abc\n');
    writeFileSync(join(dir, 'notes.txt'), 'notes\n');

    await userTurn(dir, home, {}, 'notes', [{ tool_name: 'Write', tool_input: { file_path: 'notes.txt' } }]);

    const [point] = listCheckpoints(dir);
    const files = git(dir, ['ls-tree', '-r', '--name-only', point.id]).split('\n');
    expect(files).toContain('notes.txt');
    expect(files).not.toContain('.env');
  });

  it('gives the timeout notice once per session', async () => {
    const dir = gitRepo();
    const stateDir = tempDir('omc-auto-state-');
    await onTurn({ sessionId: 's1', prompt: 'fix bug', cwd: dir, stateDir });
    const first = await onPreTool({ sessionId: 's1', toolName: 'Write', agentId: 'ag1', cwd: dir, stateDir, timeoutMs: 0 });
    await onTurn({ sessionId: 's1', prompt: 'again', cwd: dir, stateDir });
    const second = await onPreTool({ sessionId: 's1', toolName: 'Write', agentId: 'ag1', cwd: dir, stateDir, timeoutMs: 0 });

    expect(first).toBe(AUTO_CHECKPOINT_TIMEOUT_NOTICE);
    expect(second).toBeUndefined();
  });

  it('undoes a subagent rewrite of a file and keeps a later edit of the user in another file', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    writeFileSync(join(dir, 'b.txt'), 'b original\n');
    git(dir, ['add', 'b.txt']);
    git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'b']);

    await userTurn(dir, home, {}, 'rewrite a.txt', [
      { tool_name: 'Bash', agent_id: 'sub1', tool_input: { command: 'rm -f a.txt && echo "agent" > a.txt' } },
    ]);
    execFileSync('sh', ['-c', 'rm -f a.txt && echo "agent" > a.txt'], { cwd: dir });
    writeFileSync(join(dir, 'b.txt'), 'b edited by the user\n');

    const point = listCheckpoints(dir).find((entry) => entry.label === 'auto t1 s1/sub1: rewrite a.txt');
    expect(point).toBeDefined();
    rollbackToCheckpoint(dir, point!.id, false, { paths: ['a.txt'] });

    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a\n');
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('b edited by the user\n');
  });
});

describe('auto checkpoints outside git (shadow repository)', () => {
  it('snapshots into a shadow repository under the OMC home and leaves the directory without .git', async () => {
    const dir = tempDir('omc-auto-nogit-');
    const home = tempDir('omc-auto-home-');
    writeFileSync(join(dir, 'x.txt'), 'original\n');
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', 'm.js'), 'module\n');

    await userTurn(dir, home, { OMC_AUTO_CHECKPOINT: '1' }, 'fix bug', [{ tool_name: 'Write', tool_input: { file_path: 'x.txt' } }]);

    expect(existsSync(join(dir, '.git'))).toBe(false);
    const shadowRoot = join(home, 'omc-home', 'state', 'checkpoints');
    const shadows = readdirSync(shadowRoot).filter((name) => name.endsWith('.git'));
    expect(shadows).toHaveLength(1);
    const gitDir = join(shadowRoot, shadows[0]);
    const sha = git(dir, ['--git-dir', gitDir, 'for-each-ref', '--format=%(objectname)', 'refs/omc/checkpoints/']);
    const files = git(dir, ['--git-dir', gitDir, 'ls-tree', '-r', '--name-only', sha]).split('\n');
    expect(files).toContain('x.txt');
    expect(files).not.toContain('node_modules/m.js');

    writeFileSync(join(dir, 'x.txt'), 'changed\n');
    const previousHome = process.env.OMC_HOME;
    process.env.OMC_HOME = join(home, 'omc-home');
    try {
      rollbackToCheckpoint(dir, sha.slice(0, 12), true, { shadowFallback: true });
    } finally {
      if (previousHome === undefined) delete process.env.OMC_HOME;
      else process.env.OMC_HOME = previousHome;
    }
    expect(readFileSync(join(dir, 'x.txt'), 'utf8')).toBe('original\n');
  });

  it('creates nothing outside git while the switch is off', async () => {
    const dir = tempDir('omc-auto-nogit-');
    const home = tempDir('omc-auto-home-');
    writeFileSync(join(dir, 'x.txt'), 'original\n');

    await userTurn(dir, home, {}, 'fix bug', [{ tool_name: 'Write', tool_input: { file_path: 'x.txt' } }]);

    expect(existsSync(join(home, 'omc-home', 'state', 'checkpoints'))).toBe(false);
  });
});
