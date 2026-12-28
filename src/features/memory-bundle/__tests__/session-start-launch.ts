import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './test-helpers.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

/**
 * Runs scripts/session-start.mjs from a copy of scripts/ whose bridge/cli.cjs only records its arguments, and returns the arguments of
 * the memory job the hook launched. The copy needs no build: the bridge is replaced by the recording stub.
 */
export async function sessionStartLaunchArgs(input: { cwd: string; session_id: string }, env: Record<string, string>): Promise<string[]> {
  const pkg = tempDir('omc-session-start-pkg-');
  cpSync(join(REPO_ROOT, 'scripts'), join(pkg, 'scripts'), { recursive: true });
  mkdirSync(join(pkg, 'bridge'));
  writeFileSync(
    join(pkg, 'bridge', 'cli.cjs'),
    "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'argv.json'), JSON.stringify(process.argv.slice(2)));\n",
  );
  const home = tempDir('omc-session-start-home-');
  execFileSync(process.execPath, [join(pkg, 'scripts', 'session-start.mjs')], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', ...input }),
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, OMC_NOTIFY: '0', ...env },
    timeout: 20000,
  });
  // The job is a detached child of the recording stub, so the test waits for the file it writes.
  const argvFile = join(pkg, 'bridge', 'argv.json');
  const deadline = Date.now() + 30_000;
  while (!existsSync(argvFile)) {
    if (Date.now() > deadline) throw new Error('session start did not launch the memory job');
    await new Promise((done) => setTimeout(done, 200));
  }
  return JSON.parse(readFileSync(argvFile, 'utf8')) as string[];
}
