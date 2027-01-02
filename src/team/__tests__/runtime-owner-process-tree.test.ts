import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { inspectServiceOwnerGroup, ownerTeamTreePaths, terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import { canonicalTeamStatePath, TeamPaths, teamOmcRoot } from '../state-paths.js';
import { sanitizeName } from '../tmux-session.js';

function installFakeWindowsPowerShell(table: string, termination = 'exit 6'): () => void {
  const dir = mkdtempSync(join(tmpdir(), 'omc-fake-powershell-'));
  const tablePath = join(dir, 'table.txt');
  writeFileSync(tablePath, table, 'utf8');
  const script = `#!/bin/sh
case "$*" in
  *Add-Type*) ${termination} ;;
  *Win32_Process*) cat '${tablePath}' ;;
  *) printf '%s\\n' '638000000000000000' ;;
esac
`;
  writeFileSync(join(dir, 'powershell'), script, { mode: 0o755 });
  writeFileSync(join(dir, 'powershell.exe'), script, { mode: 0o755 });
  const previousPath = process.env.PATH ?? '';
  process.env.PATH = `${dir}${delimiter}${previousPath}`;
  return () => {
    if (previousPath === '') delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  };
}

describe('owner process tree path detection', () => {
  const dirs: string[] = [];
  const previousStateDirs: Array<string | undefined> = [];

  afterEach(() => {
    for (const previous of previousStateDirs.splice(0).reverse()) {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it('covers a custom OMC state root and sanitized team name', () => {
    const root = tempDir('omc-owner-paths-');
    const stateDir = join(root, 'centralized-state');
    const cwd = join(root, 'repo');
    previousStateDirs.push(process.env.OMC_STATE_DIR);
    process.env.OMC_STATE_DIR = stateDir;
    const name = 'team:unsafe/name';
    const paths = ownerTeamTreePaths(cwd, { name });
    const teamRoot = join(teamOmcRoot(cwd), 'team', sanitizeName(name));
    expect(teamRoot.startsWith(stateDir)).toBe(true);
    expect(paths).toContain(teamRoot);
    expect(paths).toContain(join(teamRoot, 'worktrees'));
  });

  it.skipIf(process.platform === 'win32')('does not call an owner stopped when Git cannot tell where the leader is checked out', async () => {
    const root = tempDir('omc-owner-leader-checkout-');
    const [repo, leader, bin] = ['repo', 'leader', 'bin'].map((name) => join(root, name)) as [string, string, string];
    const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
    git('init', '-q', repo);
    git('-C', repo, 'commit', '-q', '--allow-empty', '-m', 'base');
    git('-C', repo, 'worktree', 'add', '-q', '-b', 'leader', leader);
    const config = { name: 'leader-checkout', service_descriptor: { leader_branch: 'leader', workspace_root: repo } };
    const owner = [2_147_483_647, 'linux:boot:1', undefined] as const;
    expect(ownerTeamTreePaths(repo, config)).toContain(realpathSync(leader));

    mkdirSync(bin);
    const previousPath = process.env.PATH ?? '';
    const failWith = (message: string, status: number): void => (
      writeFileSync(join(bin, 'git'), `#!/bin/sh\necho '${message}' >&2\nexit ${status}\n`, { mode: 0o755 })
    );
    process.env.PATH = `${bin}${delimiter}${previousPath}`;
    try {
      for (const [message, status] of [['fatal: Input/output error', 128], ['error: cannot fork', 1]] as const) {
        failWith(message, status);
        const paths = ownerTeamTreePaths(repo, config);
        expect(paths).toBeNull();
        expect(inspectServiceOwnerGroup(...owner, paths, 'leader-checkout')).toEqual({ status: 'unknown' });
        await expect(terminateServiceOwnerProcessGroup(...owner, 100, paths, 'leader-checkout')).resolves.toBe('unknown');
      }
      // Without a repository there is no checkout to miss, so cleanup is not blocked for ever.
      failWith('fatal: not a git repository (or any of the parent directories): .git', 128);
      expect(ownerTeamTreePaths(repo, config)).toContain(repo);
      expect(ownerTeamTreePaths(repo, { ...config, service_descriptor: { leader_branch: 'leader', workspace_root: join(root, 'gone') } })).toContain(repo);
    } finally {
      process.env.PATH = previousPath;
    }
  });

  it.skipIf(process.platform === 'win32')(
    'ignores the shutdown process itself when its exited parent names the team',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|1|System|',
        `${process.pid}|2147483641|2000|2000|node.exe|node C:\\team-repo\\scripts`,
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'])).toEqual({
          status: 'stopped',
        });
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'ignores a shutdown ancestor whose exited parent names the team',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|1|System|',
        `${process.pid}|2147483645|3000|3000|node.exe|node runner`,
        '2147483645|2147483646|2000|2000|sh.exe|sh -c hook C:\\team-repo\\.git\\hooks\\post-checkout',
      ].join('\n') + '\n');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        expect(inspectServiceOwnerGroup(2_147_483_647, 'win32:1000', 'win32:1000', ['C:\\team-repo'])).toEqual({
          status: 'stopped',
        });
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    },
  );

  it.skipIf(process.platform === 'win32')('lets the Windows helper resume suspended processes after the deadline', async () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    const resumed = join(tempDir('omc-owner-resume-'), 'resumed');
    const restorePowerShell = installFakeWindowsPowerShell(
      '1|0|1|1|System|\n2147483647|1|1000|1000|node.exe|node owner\n',
      `sleep 1; : > '${resumed}'; exit 5`,
    );
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      await expect(terminateServiceOwnerProcessGroup(2_147_483_647, 'win32:1000', 'win32:1000', 300))
        .resolves.toBe('deadline-exceeded');
      expect(existsSync(resumed)).toBe(true);
    } finally {
      restorePowerShell();
      if (original) Object.defineProperty(process, 'platform', original);
    }
  });

  describe.skipIf(process.platform === 'win32')('children of a Windows owner that exited', () => {
    const owner = 2_147_483_647;
    const ownerRow = `${owner}|1|1000|1000|node.exe|node owner`;
    const child = `2147483640|${owner}|2000|2000|git.exe|git merge`;
    const table = (...rows: string[]): string => `${['1|0|1|1|System|', ...rows].join('\n')}\n`;

    async function onWindows<T>(rows: string, termination: string, run: () => T | Promise<T>): Promise<T> {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell(rows, termination);
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        return await run();
      } finally {
        restorePowerShell();
        if (original) Object.defineProperty(process, 'platform', original);
      }
    }
    const terminate = () => terminateServiceOwnerProcessGroup(owner, 'win32:1000', 'win32:1000', 10_000);
    /** Helper commands that count their calls and leave these rows for the next look at the processes. */
    const leaving = (calls: string, rows: string): string => `echo call >> '${calls}'; printf '%s' '${rows}' > "$(dirname "$0")/table.txt"`;

    it.each([
      ['whose PID is free', table(child)],
      ['whose PID a later process has', table(`${owner}|1|3000|3000|other.exe|other`, child)],
    ])('does not stop a child it cannot tie to an owner %s', async (_name, rows) => {
      const calls = join(tempDir('omc-owner-orphan-'), 'calls');
      const [state, result] = await onWindows(rows, leaving(calls, table()), async () => [
        inspectServiceOwnerGroup(owner, 'win32:1000', 'win32:1000'), await terminate(),
      ] as const);
      expect(state).toEqual({ status: 'unknown', pids: [2_147_483_640] });
      expect(result).toBe('unknown');
      expect(existsSync(calls)).toBe(false);
    });

    it('stops a child it saw under the live owner', async () => {
      const calls = join(tempDir('omc-owner-orphan-'), 'calls');
      const helper = `if [ -e '${calls}' ]; then ${leaving(calls, table())}; else ${leaving(calls, table(child))}; exit 2; fi`;
      expect(await onWindows(table(ownerRow, child), helper, terminate)).toBe('terminated');
      expect(readFileSync(calls, 'utf8')).toBe('call\ncall\n');
    });

    it('does not stop another process that got the PID of a child it saw', async () => {
      const calls = join(tempDir('omc-owner-orphan-'), 'calls');
      const helper = `${leaving(calls, table(child.replace('|2000|2000|', '|2500|2500|')))}; exit 2`;
      expect(await onWindows(table(ownerRow, child), helper, terminate)).toBe('unknown');
      expect(readFileSync(calls, 'utf8')).toBe('call\n');
    });

    describe('after a shutdown that did not end them all', () => {
      const git = `2147483640|${owner}|2000|2000|git.exe|git merge`;
      const helper = '2147483641|2147483640|2001|2001|node.exe|node helper.js';
      const left = { status: 'ours-running', pids: [2_147_483_641], leaderAlive: false };

      /** The records are read from disk each time, as another process would. */
      async function run(termination: (calls: string) => string, steps: (team: {
        calls: string; records: string; look: () => ReturnType<typeof inspectServiceOwnerGroup>; end: () => Promise<string>; show: (...rows: string[]) => void;
      }) => Promise<void>): Promise<void> {
        const cwd = tempDir('omc-owner-unfinished-tree-');
        // Without a repository the state is in the home directory, which these tests share.
        execFileSync('git', ['init', '-q', cwd]);
        const calls = join(cwd, 'calls');
        await onWindows(table(ownerRow, git, helper), termination(calls), () => steps({
          calls,
          records: dirname(canonicalTeamStatePath(cwd, TeamPaths.unfinishedHooks('any'))),
          look: () => inspectServiceOwnerGroup(owner, 'win32:1000', 'win32:1000', [cwd], 'unfinished-tree'),
          end: () => terminateServiceOwnerProcessGroup(owner, 'win32:1000', 'win32:1000', 10_000, [cwd], 'unfinished-tree'),
          show: (...rows) => writeFileSync(join(process.env.PATH!.split(delimiter)[0]!, 'table.txt'), table(...rows)),
        }));
      }
      const interrupted = (calls: string): string => `if [ -e '${calls}' ]; then ${leaving(calls, table())}; else ${leaving(calls, table(helper))}; exit 5; fi`;

      it('still knows a helper that names no team path, and the next shutdown ends it', async () => {
        await run(interrupted, async ({ calls, records, look, end }) => {
          expect(await end()).toBe('deadline-exceeded');
          expect(look()).toEqual(left);
          expect(await end()).toBe('terminated');
          expect(readFileSync(calls, 'utf8')).toBe('call\ncall\n');
          expect(look()).toEqual({ status: 'stopped' });
          expect(readdirSync(records)).toEqual([]);
        });
      });

      it('knows a child of that helper that only an inspection saw', async () => {
        await run(interrupted, async ({ look, end, show }) => {
          await end();
          const child = '2147483642|2147483641|2002|2002|node.exe|node child.js';
          show(helper, child);
          expect(look()).toEqual({ ...left, pids: [2_147_483_641, 2_147_483_642] });
          show(child);
          expect(look()).toEqual({ ...left, pids: [2_147_483_642] });
        });
      });

      it('does not take another process with the PID of that helper for it', async () => {
        await run(interrupted, async ({ calls, records, look, end, show }) => {
          await end();
          show(helper.replace('|2001|2001|', '|2500|2500|'));
          expect(look()).toEqual({ status: 'stopped' });
          expect(await end()).toBe('already-dead');
          expect(readFileSync(calls, 'utf8')).toBe('call\n');
          expect(readdirSync(records)).toEqual([]);
        });
      });

      it.each(['{', '{"boot":null,"processes":["2147483641"]}', '{"boot":null,"hooks":[]}'])('answers unknown with the record %s', async (content) => {
        await run(interrupted, async ({ calls, records, look, end }) => {
          await end();
          writeFileSync(join(records, readdirSync(records)[0]!), content);
          expect(look()).toEqual({ status: 'unknown' });
          expect(await end()).toBe('unknown');
          expect(readFileSync(calls, 'utf8')).toBe('call\n');
        });
      });

      it('ends nothing when it cannot write the record', async () => {
        await run(interrupted, async ({ calls, records, end }) => {
          mkdirSync(join(records, '..'), { recursive: true });
          writeFileSync(records, '');
          expect(await end()).toBe('unknown');
          expect(existsSync(calls)).toBe(false);
        });
      });
    });

    it('ignores the shutdown process when its parent had the PID of the owner', async () => {
      const rows = table(`${process.pid}|${owner}|2000|2000|node.exe|node shutdown`);
      expect(await onWindows(rows, 'exit 6', () => inspectServiceOwnerGroup(owner, 'win32:1000', 'win32:1000')))
        .toEqual({ status: 'stopped' });
    });
  });
});
