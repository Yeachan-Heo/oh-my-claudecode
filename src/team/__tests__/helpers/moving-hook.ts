// An owner whose Git runs a hook. A helper of that hook has its own session and no GIT_PREFIX, and works in the repository until the owner,
// its Git and the hook have ended. The hook and Git can also end long before the owner. Then it moves to another directory, so nothing but
// the earlier look at it shows whose it is. There it can start a child, in its own session or in a new one, also one without the marker.
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function startOwnerWithMovingHook(
  root: string, outside: string, env: NodeJS.ProcessEnv,
  child: 'no child' | 'a child' | 'a detached child' | 'a detached child without the marker' = 'no child',
  hook: 'runs' | 'has ended' = 'runs',
): { owner: ChildProcess; helperPid: () => number; childPid: () => number; hasMoved: () => boolean } {
  const files = { owner: join(outside, 'owner.pid'), pid: join(outside, 'helper.pid'), moved: join(outside, 'moved'), child: join(outside, 'child.pid') };
  const script = join(root, 'hook.cjs');
  writeFileSync(script, `
    const fs = require('node:fs');
    if (process.argv[2] !== 'helper') {
      require('node:child_process').spawn(process.execPath, [__filename, 'helper'], { detached: true, stdio: 'ignore' });
      if (${hook === 'runs'}) setInterval(() => {}, 1000);
      else process.exit(0);
    } else {
      const parent = process.ppid;
      const owner = Number(fs.readFileSync(${JSON.stringify(files.owner)}, 'utf8'));
      const waits = () => {
        if (${hook === 'runs'}) return process.ppid === parent;
        try {
          process.kill(owner, 0);
          // A killed owner stays a zombie until the test reads its exit.
          return process.platform !== 'linux' || !/\\) [ZX] /.test(fs.readFileSync('/proc/' + owner + '/stat', 'utf8'));
        } catch {
          return false;
        }
      };
      fs.writeFileSync(${JSON.stringify(files.pid)}, String(process.pid));
      const timer = setInterval(() => {
        if (waits()) return;
        clearInterval(timer);
        process.chdir(${JSON.stringify(outside)});
        if (${child !== 'no child'}) {
          const started = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
            detached: ${child.startsWith('a detached child')}, stdio: 'ignore', ${child.endsWith('without the marker') ? 'env: {},' : ''}
          });
          fs.writeFileSync(${JSON.stringify(files.child)}, String(started.pid));
        }
        fs.writeFileSync(${JSON.stringify(files.moved)}, '');
        setInterval(() => {}, 1000);
      }, 1);
    }
  `);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, env, stdio: 'ignore' });
  git('init');
  git('commit', '--allow-empty', '-m', 'base');
  mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
  writeFileSync(join(root, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\nunset GIT_PREFIX\nexec '${process.execPath}' '${script}'\n`, { mode: 0o755 });
  const owner = spawn(process.execPath, ['-e', `
    require('node:fs').writeFileSync(${JSON.stringify(files.owner)}, String(process.pid));
    require('node:child_process').spawn('git', ['checkout', '-b', 'next'], { stdio: 'ignore' });
    setInterval(() => {}, 1000);
  `], { cwd: root, env, detached: true, stdio: 'ignore' });
  const readPid = (file: string): number => (existsSync(file) ? Number(readFileSync(file, 'utf8').trim()) : 0);
  return {
    owner,
    helperPid: () => readPid(files.pid),
    childPid: () => readPid(files.child),
    hasMoved: () => existsSync(files.moved),
  };
}

/** Whether the process has a child that still runs. */
export function hasChildren(pid: number): boolean {
  const rows = spawnSync('ps', ['-A', '-o', 'ppid=,stat='], { encoding: 'utf8' }).stdout.split('\n').map((row) => row.trim().split(/\s+/));
  return rows.some(([parent, state = 'Z']) => Number(parent) === pid && !state.startsWith('Z'));
}
