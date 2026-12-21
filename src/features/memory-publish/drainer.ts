/**
 * Starts the publish drain in a detached process, as the reply listener starts its daemon. Hook processes are short, so the drain cannot
 * live in them. One drain runs per project: a pid file names the running drain, and a drain that finds a live pid does nothing.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { isProcessAlive } from '../../platform/index.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { resolveDaemonModulePath } from '../../utils/daemon-module-path.js';
import { childEnv } from '../../utils/windows-search.js';

const here = fileURLToPath(import.meta.url);

/** The pid file of the drain of a project. */
export function drainPidFile(project: string): string {
  return join(getOmcRoot(project), 'state', 'memory-publish', 'drain.pid');
}

function livePid(file: string): number | null {
  let pid: number;
  try {
    pid = Number(readFileSync(file, 'utf8').trim());
  } catch {
    return null;
  }
  return Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid) ? pid : null;
}

/** Takes the drain role for this process. False when another drain of the project is alive. */
export function claimDrain(project: string): boolean {
  const file = drainPidFile(project);
  const other = livePid(file);
  if (other !== null && other !== process.pid) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${process.pid}\n`);
  return true;
}

/** Gives the drain role back when this process still holds it. */
export function releaseDrain(project: string): void {
  const file = drainPidFile(project);
  if (livePid(file) === process.pid) rmSync(file, { force: true });
}

/** The environment the drain process gets: its PATH and home, plus every OMC_* variable. */
function drainEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const forwarded: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'SystemRoot']) {
    if (env[key] !== undefined) forwarded[key] = env[key];
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith('OMC_') && env[key] !== undefined) forwarded[key] = env[key];
  }
  return forwarded;
}

/** Starts a detached drain of the project unless one is alive. Start failures are logged; the caller's write has already happened. */
export function startPublishDrain(project: string, env: NodeJS.ProcessEnv = process.env): void {
  if (livePid(drainPidFile(project)) !== null) return;
  try {
    const modulePath = resolveDaemonModulePath(here, ['features', 'memory-publish', 'run.js']);
    const script = `import(${JSON.stringify(pathToFileURL(modulePath).href)})`
      + `.then(m => m.runMemoryPublishDrainProcess(${JSON.stringify(project)}))`
      + `.catch(error => { console.error('[memory-publish] drain failed:', error instanceof Error ? error.message : 'unknown error'); process.exit(1); });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      detached: true,
      stdio: 'ignore',
      cwd: project,
      env: childEnv(drainEnv(env)),
      windowsHide: true,
    });
    child.on('error', error => {
      console.error(`[memory-publish] could not start the drain: ${error.message}`);
    });
    child.unref();
  } catch (error) {
    console.error(`[memory-publish] could not start the drain: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}
