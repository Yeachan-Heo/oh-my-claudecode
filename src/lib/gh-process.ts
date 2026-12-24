/**
 * Bounded gh subprocess execution with whole-tree termination on timeout or output overflow.
 */
import { spawn, type ChildProcess } from 'node:child_process';

export interface GhProcessOptions {
  timeoutMs: number;
  maxBufferBytes: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  killGraceMs?: number;
}

function terminateTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === 'win32') {
    if (child.pid === undefined) return;
    const fallback = (): void => {
      try {
        child.kill(signal);
      } catch {
        // already exited
      }
    };
    try {
      // taskkill /T walks the live tree; killing the root first would orphan descendants.
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', fallback);
      killer.on('exit', (code) => {
        if (code !== 0) fallback();
      });
      killer.unref();
    } catch {
      fallback();
    }
    return;
  }
  if (child.pid !== undefined) {
    try {
      // POSIX children are spawned detached, so a negative PID reaches descendants.
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    }
  }
  try {
    child.kill(signal);
  } catch {
    // already exited
  }
}

const activeChildren = new Set<ChildProcess>();

/** Kill every active gh process group, for the MCP server's shutdown path. */
export function terminateActiveGhProcesses(): void {
  for (const child of activeChildren) terminateTree(child, 'SIGKILL');
}

/** Number of tracked gh child processes; used by regressions to assert cleanup. */
export function activeGhProcessCount(): number {
  return activeChildren.size;
}

export function runGhProcess(args: string[], options: GhProcessOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('gh', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: options.env,
      cwd: options.cwd,
    });
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let settled = false;
    let stopped: 'timeout' | 'output-limit' | undefined;
    const graceMs = options.killGraceMs ?? 200;
    activeChildren.add(child);

    const cleanup = (): void => {
      activeChildren.delete(child);
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const succeed = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(stdout);
    };
    const stop = (reason: 'timeout' | 'output-limit'): void => {
      if (stopped !== undefined || settled) return;
      stopped = reason;
      terminateTree(child, 'SIGTERM');
      // Keep the cleanup bounded: descendants that ignore SIGTERM or keep inherited pipes open are force-killed.
      setTimeout(() => {
        terminateTree(child, 'SIGKILL');
        const label = args.slice(0, 2).join(' ');
        const error = new Error(
          reason === 'timeout'
            ? `gh ${label} timed out after ${options.timeoutMs} ms`
            : `gh ${label} output exceeded ${options.maxBufferBytes} bytes`,
        );
        fail(error);
      }, graceMs);
    };
    const timer = setTimeout(() => stop('timeout'), options.timeoutMs);
    const append = (chunk: string, toStderr: boolean): void => {
      if (stopped !== undefined) return;
      const size = Buffer.byteLength(chunk);
      if (bytes + size > options.maxBufferBytes) {
        stop('output-limit');
        return;
      }
      bytes += size;
      if (toStderr) stderr += chunk;
      else stdout += chunk;
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => append(chunk, false));
    child.stderr?.on('data', (chunk: string) => append(chunk, true));
    child.on('error', (error) => {
      if (stopped === undefined) fail(error);
    });
    child.on('close', (code, signal) => {
      // A stopped child settles only after the kill grace, once descendants have been force-killed as well.
      if (stopped !== undefined) return;
      if (code === 0) {
        succeed();
        return;
      }
      const detail = stderr.trim() || `gh exited with ${code ?? signal ?? 1}`;
      const error = new Error(detail);
      (error as Error & { stderr?: string }).stderr = stderr;
      fail(error);
    });
  });
}
