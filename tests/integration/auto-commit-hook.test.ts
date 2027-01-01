import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listCheckpoints } from '../../src/features/checkpoint/index.js';
import { undoLastAutoCommit } from '../../src/cli/undo.js';

const root = process.cwd();
const KEYWORD_DETECTOR = join(root, 'scripts', 'keyword-detector.mjs');
const PRE_TOOL_ENFORCER = join(root, 'scripts', 'pre-tool-enforcer.mjs');
const AUTO_COMMIT = join(root, 'scripts', 'auto-commit.mjs');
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

function gitRepo(): string {
  const dir = tempDir('omc-auto-commit-');
  git(dir, ['init', '-q']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(dir, 'a.txt'), 'base\n');
  git(dir, ['add', 'a.txt']);
  git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init']);
  return dir;
}

interface HookResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function hookEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  // The turn commits use the git identity of the user; the runner may have none, so the test sets one.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    OMC_HOME: join(home, 'omc-home'),
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
    ...extra,
  };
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

const STOP = (cwd: string) => ({ session_id: 's1', hook_event_name: 'Stop', stop_hook_active: false, cwd });

/**
 * The plan's acceptance scenario: a.txt is committed, the user edits it, the prompt arrives, the agent writes a.txt
 * and creates c.txt, and the turn ends.
 */
async function userEditThenAgentTurn(dir: string, home: string, env: NodeJS.ProcessEnv): Promise<HookResult> {
  writeFileSync(join(dir, 'a.txt'), 'user edit\n');
  const turn = await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
  expect(turn.code).toBe(0);
  const tool = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: 'a.txt' } }, dir, hookEnv(home, env));
  expect(tool.code).toBe(0);
  writeFileSync(join(dir, 'a.txt'), 'agent edit\n');
  writeFileSync(join(dir, 'c.txt'), 'new\n');
  const stop = await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env));
  expect(stop.code).toBe(0);
  return stop;
}

describe('auto commits of a turn', () => {
  it('saves the user edit apart at the first write, then commits the turn with trailers', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');

    await userEditThenAgentTurn(dir, home, { OMC_AUTO_COMMIT: '1' });

    expect(git(dir, ['log', '--format=%s', '-3']).split('\n')).toEqual([
      'chore(omc): fix bug',
      'chore(omc): save uncommitted changes',
      'init',
    ]);
    expect(git(dir, ['show', 'HEAD:a.txt'])).toBe('agent edit');
    expect(git(dir, ['show', 'HEAD:c.txt'])).toBe('new');
    expect(git(dir, ['log', '-1', '--format=%B'])).toContain('OMC-Session: s1');
    expect(git(dir, ['log', '-1', '--format=%B'])).toContain('OMC-Turn: 1');
    expect(git(dir, ['show', 'HEAD~1:a.txt'])).toBe('user edit');
  });

  it.each(['mcp__t__python_repl', 'mcp__plugin_oh-my-claudecode_t__python_repl'])('commits a turn whose only write is the OMC tool %s', async (toolName) => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const env = { OMC_AUTO_COMMIT: '1' };
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'run the script', cwd: dir }, dir, hookEnv(home, env));
    const tool = await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: toolName, tool_input: { code: "open('a.txt','w').write('x')" } }, dir, hookEnv(home, env));
    expect(tool.code).toBe(0);
    writeFileSync(join(dir, 'a.txt'), 'agent edit\n');
    await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env));

    expect(git(dir, ['log', '--format=%s', '-1'])).toBe('chore(omc): run the script');
    expect(git(dir, ['show', 'HEAD:a.txt'])).toBe('agent edit');
  });

  it('makes no turn commit for a turn with no write call, even when the user edited a file during it', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const env = { OMC_AUTO_COMMIT: '1' };
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'explain a.txt', cwd: dir }, dir, hookEnv(home, env));
    writeFileSync(join(dir, 'a.txt'), 'user edit\n');
    await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env));

    expect(git(dir, ['log', '--format=%s']).split('\n')).toEqual(['init']);
    expect(git(dir, ['status', '--porcelain'])).toContain('a.txt');
  });

  it('makes no turn commit at a Stop in another worktree of the repository than the turn started in', async () => {
    const dir = gitRepo();
    const other = join(tempDir('omc-auto-other-'), 'worktree');
    git(dir, ['worktree', 'add', '-q', '-b', 'other', other]);
    const home = tempDir('omc-auto-home-');
    const env = { OMC_AUTO_COMMIT: '1', OMC_STATE_DIR: join(home, 'omc-state') };
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
    await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: 'a.txt' } }, dir, hookEnv(home, env));
    writeFileSync(join(dir, 'a.txt'), 'agent edit\n');
    writeFileSync(join(other, 'a.txt'), 'other edit\n');
    await runHook(AUTO_COMMIT, STOP(other), other, hookEnv(home, env));

    expect(git(dir, ['log', '--format=%s']).split('\n')).toEqual(['init']);
    expect(git(dir, ['status', '--porcelain'])).toContain('a.txt');
    expect(git(other, ['log', '--format=%s']).split('\n')).toEqual(['init']);
    expect(git(other, ['status', '--porcelain'])).toContain('a.txt');
  });

  it('saves a turn-start snapshot failure as no turn commit, and keeps the edits made between the turns out of it', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const env = { OMC_AUTO_COMMIT: '1' };
    await userEditThenAgentTurn(dir, home, env);
    const index = join(dir, '.git', 'index');
    const indexBytes = readFileSync(index);
    // The second turn starts with a corrupt index, so the snapshot of its dirty files fails and the user's key file is not known as such.
    writeFileSync(join(dir, 'mine.pem'), 'user file\n');
    writeFileSync(index, 'not an index');
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'second', cwd: dir }, dir, hookEnv(home, env));
    writeFileSync(index, indexBytes);
    writeFileSync(join(dir, 'a.txt'), 'user edit 2\n');
    await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: 'c.txt' } }, dir, hookEnv(home, env));
    writeFileSync(join(dir, 'c.txt'), 'turn 2\n');
    const stop = await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env));

    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('chore(omc): save uncommitted changes');
    expect(git(dir, ['show', 'HEAD:a.txt'])).toBe('user edit 2');
    expect(git(dir, ['log', '--format=%s']).split('\n')).not.toContain('chore(omc): second');
    expect(JSON.parse(stop.stdout).systemMessage).toMatch(/commit/);
    expect(JSON.parse(stop.stdout).systemMessage).not.toContain('mine.pem');
  });

  it('makes no turn commit and gives the notice when the save of the user files was refused by a git hook', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const hook = join(dir, '.git', 'hooks', 'pre-commit');
    const env = { OMC_AUTO_COMMIT: '1' };
    writeFileSync(join(dir, 'a.txt'), 'user edit\n');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
    await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: 'a.txt' } }, dir, hookEnv(home, env));
    // The hook accepts commits again: the turn commit would now take the user's edit along, so it must not run.
    rmSync(hook);
    writeFileSync(join(dir, 'a.txt'), 'agent edit\n');
    const stop = await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env));

    expect(git(dir, ['log', '--format=%s']).split('\n')).toEqual(['init']);
    expect(JSON.parse(stop.stdout).systemMessage).toMatch(/commit/);
  });

  it('leaves the user edit uncommitted and out of the turn commit when OMC_AUTO_COMMIT_DIRTY=off', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    writeFileSync(join(dir, 'b.txt'), 'b\n');
    git(dir, ['add', 'b.txt']);
    git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'add b']);
    writeFileSync(join(dir, 'b.txt'), 'user b\n');

    const env = { OMC_AUTO_COMMIT: '1', OMC_AUTO_COMMIT_DIRTY: 'off' };
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
    await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: 'a.txt' } }, dir, hookEnv(home, env));
    writeFileSync(join(dir, 'a.txt'), 'agent edit\n');
    await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env));

    expect(git(dir, ['log', '--format=%s', '-1'])).toBe('chore(omc): fix bug');
    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean)).toEqual(['a.txt']);
    expect(git(dir, ['status', '--porcelain'])).toContain('M b.txt');
    expect(git(dir, ['log', '--format=%s']).split('\n')).not.toContain('chore(omc): save uncommitted changes');
  });

  it('creates nothing while OMC_AUTO_COMMIT is off, even with a turn state from OMC_AUTO_CHECKPOINT', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    // The user's dirty tracked file is there before the first write tool: a turn commit would save it apart.
    writeFileSync(join(dir, 'a.txt'), 'user edit\n');
    const env = { OMC_AUTO_CHECKPOINT: '1' };
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
    await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: 'a.txt' } }, dir, hookEnv(home, env));
    writeFileSync(join(dir, 'a.txt'), 'agent edit\n');
    await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env));

    expect(git(dir, ['log', '--format=%s']).split('\n')).toEqual(['init']);
    expect(git(dir, ['status', '--porcelain'])).toContain('a.txt');
  });

  it('saves no user edit and makes no turn commit when OMC_SKIP_HOOKS lists auto-commit', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    writeFileSync(join(dir, 'a.txt'), 'user edit\n');

    const env = { OMC_AUTO_COMMIT: '1', OMC_SKIP_HOOKS: 'auto-commit' };
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
    await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: 'a.txt' } }, dir, hookEnv(home, env));
    writeFileSync(join(dir, 'a.txt'), 'agent edit\n');
    await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env));

    expect(git(dir, ['log', '--format=%s']).split('\n')).toEqual(['init']);
    expect(git(dir, ['status', '--porcelain'])).toContain('a.txt');
  });

  it('names a new file left out for its credential-like name, once, and commits the rest', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const env = { OMC_AUTO_COMMIT: '1' };
    writeFileSync(join(dir, 'mine.pem'), 'user file\n');
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
    await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: 'c.txt' } }, dir, hookEnv(home, env));
    writeFileSync(join(dir, 'c.txt'), 'new\n');
    writeFileSync(join(dir, 'server.key'), 'agent file\n');
    const first = JSON.parse((await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env))).stdout);

    expect(first.systemMessage).toContain('server.key');
    expect(first.systemMessage).not.toContain('mine.pem');
    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean)).toEqual(['c.txt']);

    const second = JSON.parse((await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env))).stdout);
    expect(second.systemMessage).toBeUndefined();

    // From the next turn on the file was there at the start, so it is the user's.
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'go on', cwd: dir }, dir, hookEnv(home, env));
    await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: 'c.txt' } }, dir, hookEnv(home, env));
    writeFileSync(join(dir, 'c.txt'), 'newer\n');
    const third = JSON.parse((await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env))).stdout);
    expect(third.systemMessage).toBeUndefined();
  });

  it('leaves files of secrets out by their name and commits the ones that only sound like it', async () => {
    const secret = [
      '.env', '.env.local', '.envrc', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ed25519.pub', 'certs/server.PEM', 'a.key', 'a.p12', 'a.pfx',
      'a.jks', 'a.keystore', 'a.kdbx', 'a.ppk', 'credentials', 'credentials.json', '.credentials.json', 'config/secrets.yaml', 'secrets.yml',
      'secrets.json', 'secrets.env', 'secrets.toml', '.htpasswd', '.npmrc', '.netrc', '.pypirc', '.pgpass', '.git-credentials', 'a.tfstate',
      'a.tfstate.backup', 'a.tfstate.1700000000.backup', 'infra/prod.tfvars', 'infra/prod.tfvars.json',
    ];
    const ordinary = [
      'design-tokens.json', 'src/theme/tokens.json', 'src/locales/token-list.json', 'service-account-schema.json', 'src/id_rsa_test.ts', 'src/app.ts',
      'src/secrets.ts', 'docs/credentials.md',
    ];
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const env = { OMC_AUTO_COMMIT: '1' };
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
    await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: 'src/app.ts' } }, dir, hookEnv(home, env));
    for (const name of [...secret, ...ordinary]) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), 'x\n');
    }
    await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env));

    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean).sort()).toEqual([...ordinary].sort());
  });

  it('names the left-out file when it is the only change, and together with a refused commit', async () => {
    const env = { OMC_AUTO_COMMIT: '1' };
    for (const refused of [false, true]) {
      const dir = gitRepo();
      const home = tempDir('omc-auto-home-');
      await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
      await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: '.env' } }, dir, hookEnv(home, env));
      writeFileSync(join(dir, '.env'), 'A=1\n');
      if (refused) {
        writeFileSync(join(dir, 'c.txt'), 'new\n');
        const hook = join(dir, '.git', 'hooks', 'pre-commit');
        writeFileSync(hook, '#!/bin/sh\nexit 1\n');
        chmodSync(hook, 0o755);
      }
      const { systemMessage } = JSON.parse((await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env))).stdout);

      expect(systemMessage).toContain('.env');
      if (refused) expect(systemMessage).toContain('auto commit failed');
      else expect(systemMessage).not.toContain('failed');
      expect(git(dir, ['log', '--format=%s']).split('\n')).toEqual(['init']);
    }
  });

  it('names the left-out file in a turn whose save of the user files was refused, and no file that HEAD knows', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const env = { OMC_AUTO_COMMIT: '1' };
    writeFileSync(join(dir, '.env'), 'A=1\n');
    writeFileSync(join(dir, 'known.pem'), 'x\n');
    git(dir, ['add', '.env', 'known.pem']);
    git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'add env']);
    writeFileSync(join(dir, 'a.txt'), 'user edit\n');
    const hook = join(dir, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
    await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: 'b.pem' } }, dir, hookEnv(home, env));
    writeFileSync(join(dir, 'b.pem'), 'agent file\n');
    git(dir, ['rm', '-q', '--cached', '.env', 'known.pem']);
    git(dir, ['add', '-N', 'known.pem']);
    writeFileSync(join(dir, '.env'), 'A=2\n');
    const { systemMessage } = JSON.parse((await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env))).stdout);

    expect(systemMessage).toContain('b.pem');
    expect(systemMessage).not.toContain('.env');
    expect(systemMessage).not.toContain('known.pem');
  });

  it('does not call a file left out that a git hook added to the commit', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const env = { OMC_AUTO_COMMIT: '1' };
    const hook = join(dir, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\ngit add b.pem\n');
    chmodSync(hook, 0o755);
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
    await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: 'b.txt' } }, dir, hookEnv(home, env));
    for (const name of ['b.txt', 'b.pem', 'c.pem', 'd.pem', 'e.pem']) writeFileSync(join(dir, name), 'x\n');
    git(dir, ['add', 'd.pem']);
    git(dir, ['add', '-N', 'e.pem']);
    const { systemMessage } = JSON.parse((await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env))).stdout);

    expect(git(dir, ['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean).sort()).toEqual(['b.pem', 'b.txt']);
    for (const name of ['c.pem', 'd.pem', 'e.pem']) expect(systemMessage).toContain(name);
    expect(systemMessage).not.toContain('b.pem');
  });

  it('names a deleted credential file that the agent made again, at most ten names, and no control characters', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const env = { OMC_AUTO_COMMIT: '1' };
    writeFileSync(join(dir, '.env'), 'A=1\n');
    git(dir, ['add', '.env']);
    git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'add env']);
    rmSync(join(dir, '.env'));
    await runHook(KEYWORD_DETECTOR, { session_id: 's1', prompt: 'fix bug', cwd: dir }, dir, hookEnv(home, env));
    await runHook(PRE_TOOL_ENFORCER, { session_id: 's1', cwd: dir, tool_name: 'Write', tool_input: { file_path: '.env' } }, dir, hookEnv(home, env));
    writeFileSync(join(dir, '.env'), 'A=2\n');
    // A control character is not allowed in a Windows file name.
    const odd = process.platform === 'win32' ? 'a b.pem' : 'a\u001bb.pem';
    writeFileSync(join(dir, odd), 'x\n');
    for (let n = 10; n < 20; n += 1) writeFileSync(join(dir, `k${n}.pem`), 'x\n');
    const { systemMessage } = JSON.parse((await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, env))).stdout);

    expect(systemMessage).toContain('.env, a b.pem, k10.pem');
    expect(systemMessage).toContain('k17.pem and 2 more.');
    expect(systemMessage).not.toContain('k18.pem');
  });

  it('keeps the files dirty when a git hook refuses the commit, and says so once per session', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    const hook = join(dir, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);

    const first = await userEditThenAgentTurn(dir, home, { OMC_AUTO_COMMIT: '1' });
    expect(git(dir, ['log', '--format=%s']).split('\n')).toEqual(['init']);
    expect(git(dir, ['status', '--porcelain'])).toContain('a.txt');
    expect(JSON.parse(first.stdout).systemMessage).toMatch(/commit/);

    const second = await runHook(AUTO_COMMIT, STOP(dir), dir, hookEnv(home, { OMC_AUTO_COMMIT: '1' }));
    expect(JSON.parse(second.stdout).systemMessage).toBeUndefined();
    expect(git(dir, ['log', '--format=%s']).split('\n')).toEqual(['init']);
  });
});

describe('omc undo', () => {
  it('removes the last turn commit and records a pre-undo point', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    await userEditThenAgentTurn(dir, home, { OMC_AUTO_COMMIT: '1' });

    const result = undoLastAutoCommit(dir, { yes: true });

    expect(result.code).toBe(0);
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('chore(omc): save uncommitted changes');
    expect(git(dir, ['show', 'HEAD:a.txt'])).toBe('user edit');
    expect(listCheckpoints(dir).map((entry) => entry.label)).toContain('pre-undo');
  });

  it('refuses a commit that is already in a remote branch', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    await userEditThenAgentTurn(dir, home, { OMC_AUTO_COMMIT: '1' });
    const remote = tempDir('omc-auto-remote-');
    git(remote, ['init', '-q', '--bare']);
    git(dir, ['remote', 'add', 'origin', remote]);
    git(dir, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);

    const result = undoLastAutoCommit(dir, { yes: true });

    expect(result.code).toBe(1);
    expect(result.message).toMatch(/pushed/);
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('chore(omc): fix bug');
  });

  it('refuses a HEAD without the OMC-Session trailer', () => {
    const dir = gitRepo();
    const result = undoLastAutoCommit(dir, { yes: true });
    expect(result.code).toBe(1);
    expect(git(dir, ['log', '--format=%s']).split('\n')).toEqual(['init']);
  });

  it('only previews without --yes', async () => {
    const dir = gitRepo();
    const home = tempDir('omc-auto-home-');
    await userEditThenAgentTurn(dir, home, { OMC_AUTO_COMMIT: '1' });

    const result = undoLastAutoCommit(dir, { yes: false });

    expect(result.code).toBe(0);
    expect(git(dir, ['log', '-1', '--format=%s'])).toBe('chore(omc): fix bug');
  });
});
