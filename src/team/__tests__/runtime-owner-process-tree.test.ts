import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { inspectServiceOwnerGroup, ownerTeamTreePaths, terminateServiceOwnerProcessGroup } from '../runtime-owner-process-tree.js';
import { teamOmcRoot } from '../state-paths.js';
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

  it.skipIf(process.platform === 'win32')(
    'ignores the shutdown process itself when its exited parent names the team',
    () => {
      const original = Object.getOwnPropertyDescriptor(process, 'platform');
      const restorePowerShell = installFakeWindowsPowerShell([
        '1|0|1|System|',
        `${process.pid}|2147483641|2000|node.exe|node C:\\team-repo\\scripts`,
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
        '1|0|1|System|',
        `${process.pid}|2147483645|3000|node.exe|node runner`,
        '2147483645|2147483646|2000|sh.exe|sh -c hook C:\\team-repo\\.git\\hooks\\post-checkout',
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
      '1|0|1|System|\n2147483647|1|1000|node.exe|node owner\n',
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
});
