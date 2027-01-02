// An owner whose Git runs a hook. A helper of that hook has its own session and no GIT_PREFIX, and works in the repository until the owner,
// its Git and the hook have ended. Then it moves to another directory, so nothing but the earlier look at it shows whose it is. There it can
// start a child, in its own session or in a new one.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function startOwnerWithMovingHook(
  root: string, outside: string, env: NodeJS.ProcessEnv, child: 'no child' | 'a child' | 'a detached child' = 'no child',
): { owner: ChildProcess; helperPid: () => number; childPid: () => number; hasMoved: () => boolean } {
  const files = { pid: join(outside, 'helper.pid'), moved: join(outside, 'moved'), child: join(outside, 'child.pid') };
  const script = join(root, 'hook.cjs');
  writeFileSync(script, `
    const fs = require('node:fs');
    if (process.argv[2] !== 'helper') {
      require('node:child_process').spawn(process.execPath, [__filename, 'helper'], { detached: true, stdio: 'ignore' });
      setInterval(() => {}, 1000);
    } else {
      const parent = process.ppid;
      fs.writeFileSync(${JSON.stringify(files.pid)}, String(process.pid));
      const timer = setInterval(() => {
        if (process.ppid === parent) return;
        clearInterval(timer);
        process.chdir(${JSON.stringify(outside)});
        if (${child !== 'no child'}) {
          const started = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
            detached: ${child === 'a detached child'}, stdio: 'ignore',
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
