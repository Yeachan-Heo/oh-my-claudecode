/* global process, console */
/**
 * Private folder for the geckodriver that the Selenium npm package downloads for the controlled Firefox.
 *
 * When no geckodriver is on PATH or in the Selenium cache, the package saves one into GECKODRIVER_CACHE_DIR. A session points
 * that variable at <root>/run-<pid>. On close, the downloaded program moves into <root> when `--version` exits with 0, so later
 * sessions reuse it. A program that fails the check is removed with its run folder. Run folders of processes that are gone are
 * removed when a session opens.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isAlive } from './browser-session.mjs';

const VERSION_TIMEOUT_MS = 5_000;
const RUN_FOLDER = /^run-(\d+)$/;

function ensurePrivateDir(path) {
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function removeDeadRunFolders(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const match = RUN_FOLDER.exec(entry.name);
    if (!match || !entry.isDirectory() || isAlive(Number(match[1]))) continue;
    rmSync(join(root, entry.name), { recursive: true, force: true });
  }
}

// Moves the program into root when it is still only in the run folder and root has no program yet. Throws when it does not run.
function keepProgram(source, target) {
  if (!existsSync(source) || existsSync(target)) return;
  const probe = spawnSync(source, ['--version'], { timeout: VERSION_TIMEOUT_MS, stdio: 'ignore' });
  if (probe.error) throw probe.error;
  if (probe.status !== 0) throw new Error(`${source} --version exited with ${probe.status ?? probe.signal}`);
  renameSync(source, target);
}

/**
 * Prepares the geckodriver cache for one browser session.
 * Returns { env, close }: env goes to the Selenium package, close ends the session and keeps a working program.
 */
export function openGeckodriverCache({
  root = join(homedir(), '.omc', 'browser', '.geckodriver'),
  pid = process.pid,
  platform = process.platform,
} = {}) {
  ensurePrivateDir(root);
  removeDeadRunFolders(root);

  const program = platform === 'win32' ? 'geckodriver.exe' : 'geckodriver';
  if (existsSync(join(root, program))) return { env: { GECKODRIVER_CACHE_DIR: root }, close() {} };

  const runDir = join(root, `run-${pid}`);
  ensurePrivateDir(runDir);
  return {
    env: { GECKODRIVER_CACHE_DIR: runDir },
    close() {
      try {
        keepProgram(join(runDir, program), join(root, program));
      } catch (error) {
        console.error(`omc-browser: geckodriver was not kept in ${root}: ${error.message}`);
      }
      try {
        rmSync(runDir, { recursive: true, force: true });
      } catch (error) {
        console.error(`omc-browser: could not remove ${runDir}: ${error.message}`);
      }
    },
  };
}
