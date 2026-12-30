/**
 * CodeGraph subprocess lifecycle: host exit and signal cleanup, the standalone server shutdown ordering, Windows
 * executable lookup hardening and taskkill fallbacks. Uses fake executables and real child processes.
 */
import { spawn } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindCodegraphTool, killActiveCodegraphChildren, runCodegraphCli } from '../codegraph-tools.js';
import { shortenSessionId } from '../python-repl/paths.js';

let projectRoot = '';
let gitProbeEnv: string | undefined;

vi.mock('../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual('../../lib/worktree-paths.js');
  return {
    ...actual,
    getGitTopLevel: vi.fn(() => {
      gitProbeEnv = process.env.NoDefaultCurrentDirectoryInExePath;
      return projectRoot;
    }),
  };
});

const POSIX = process.platform !== 'win32';
const PROJECT_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

let dir: string;
let savedBin: string | undefined;
let savedPath: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-codegraph-lifecycle-'));
  projectRoot = join(dir, 'project');
  gitProbeEnv = undefined;
  mkdirSync(projectRoot);
  savedBin = process.env.OMC_CODEGRAPH_BIN;
  savedPath = process.env.PATH;
  delete process.env.OMC_CODEGRAPH_BIN;
});

afterEach(() => {
  killActiveCodegraphChildren();
  if (savedBin === undefined) delete process.env.OMC_CODEGRAPH_BIN;
  else process.env.OMC_CODEGRAPH_BIN = savedBin;
  process.env.PATH = savedPath;
  rmSync(dir, { recursive: true, force: true });
});

function fakeCli(options: { stdout?: string; stderr?: string; code?: number; sleepMs?: number } = {}): string {
  const file = join(dir, 'codegraph-fake');
  const argvFile = join(dir, 'argv.json');
  writeFileSync(
    file,
    `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
const finish = () => {
  process.stdout.write(${JSON.stringify(options.stdout ?? '')});
  process.stderr.write(${JSON.stringify(options.stderr ?? '')});
  process.exitCode = ${options.code ?? 0};
};
if (${options.sleepMs ?? 0} > 0) setTimeout(finish, ${options.sleepMs ?? 0}); else finish();
`,
  );
  chmodSync(file, 0o755);
  process.env.OMC_CODEGRAPH_BIN = file;
  return argvFile;
}

function launcherCli(label: string): { file: string; launcherPidFile: string; descendantPidFile: string } {
  const file = join(dir, `launcher-${label}`);
  const launcherPidFile = join(dir, `launcher-${label}.launcher.pid`);
  const descendantPidFile = join(dir, `launcher-${label}.descendant.pid`);
  writeFileSync(
    file,
    `#!/usr/bin/env node
const { spawn } = require('child_process');
const fs = require('fs');
const descendant = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
fs.writeFileSync(${JSON.stringify(launcherPidFile)}, String(process.pid));
fs.writeFileSync(${JSON.stringify(descendantPidFile)}, String(descendant.pid));
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`,
  );
  chmodSync(file, 0o755);
  return { file, launcherPidFile, descendantPidFile };
}

/** True while the process exists and is not a zombie (signal 0 still succeeds for a zombie on Linux). */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat[stat.lastIndexOf(')') + 2] !== 'Z';
  } catch {
    // No /proc outside Linux. On Linux the process was reaped after the check above.
    return process.platform !== 'linux';
  }
}

describe.skipIf(!POSIX)('codegraph CLI lifecycle', () => {
  it('kills a running query when the in-process SDK host calls process.exit()', async () => {
    if (!POSIX) return;
    const { file, launcherPidFile, descendantPidFile } = launcherCli('sdk-exit');
    const script = `
      import { existsSync } from 'node:fs';
      import { runCodegraphCli } from './src/tools/codegraph-tools.ts';
      runCodegraphCli(${JSON.stringify(file)}, [], ${JSON.stringify(dir)}).catch(() => {});
      const started = Date.now();
      const timer = setInterval(() => {
        if (existsSync(${JSON.stringify(descendantPidFile)})) {
          clearInterval(timer);
          process.exit(0);
        }
        if (Date.now() - started > 10000) process.exit(2);
      }, 20);
    `;
    const host = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
      cwd: PROJECT_ROOT,
      stdio: 'ignore',
    });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      host.on('error', reject);
      host.on('exit', (code) => resolve(code));
    });
    expect(exitCode).toBe(0);
    const launcherPid = Number(readFileSync(launcherPidFile, 'utf8'));
    const descendantPid = Number(readFileSync(descendantPidFile, 'utf8'));
    try {
      await vi.waitFor(() => expect(processAlive(descendantPid)).toBe(false), { timeout: 3000 });
    } finally {
      for (const pid of [launcherPid, descendantPid]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone when cleanup works.
        }
      }
    }
  });

  it('kills an active query before stalled Python cleanup when the standalone MCP server shuts down', async () => {
    if (!POSIX) return;
    const runtimeRoot = join(dir, 'runtime');
    mkdirSync(runtimeRoot, { mode: 0o700 });
    chmodSync(runtimeRoot, 0o700);
    const { file, launcherPidFile, descendantPidFile } = launcherCli('standalone-shutdown');
    const sessionId = 'codegraph-shutdown-session';
    const bridgeMetaPath = join(runtimeRoot, 'omc', shortenSessionId(sessionId), 'bridge_meta.json');

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', join(PROJECT_ROOT, 'src/mcp/standalone-server.ts')],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...process.env,
          OMC_ENABLE_TOOLS: 'codegraph',
          OMC_DISABLE_TOOLS: '',
          OMC_TASK_LIST: '',
          OMC_CODEGRAPH_BIN: file,
          XDG_RUNTIME_DIR: runtimeRoot,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    let serverExitCode: number | null | undefined;
    child.on('exit', (code) => {
      serverExitCode = code;
    });
    const pending = new Map<number, (message: unknown) => void>();
    let buffer = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (!line) continue;
        let message: { id?: number };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof message.id === 'number') {
          const resolve = pending.get(message.id);
          pending.delete(message.id);
          resolve?.(message);
        }
      }
    });
    const request = (id: number, method: string, params: unknown) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timed out waiting for ${method}; stderr: ${stderr}`));
        }, 20_000);
        pending.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    let bridgePid: number | undefined;
    let launcherPid: number | undefined;
    let descendantPid: number | undefined;
    try {
      const initialized = await request(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'codegraph-shutdown-test', version: '1.0.0' },
      });
      expect(initialized.error).toBeUndefined();
      child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

      const python = await request(2, 'tools/call', {
        name: 'python_repl',
        arguments: { action: 'execute', researchSessionID: sessionId, code: 'print(1)' },
      });
      expect(python.error).toBeUndefined();
      expect(python.result?.isError).not.toBe(true);
      await vi.waitFor(() => expect(existsSync(bridgeMetaPath)).toBe(true), { timeout: 5000 });
      bridgePid = (JSON.parse(readFileSync(bridgeMetaPath, 'utf8')) as { pid: number }).pid;
      process.kill(bridgePid, 'SIGSTOP');

      child.stdin?.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'codegraph', arguments: { op: 'explore', target: 'shutdown' } },
        }) + '\n',
      );
      await vi.waitFor(() => expect(existsSync(descendantPidFile)).toBe(true), { timeout: 5000 });
      launcherPid = Number(readFileSync(launcherPidFile, 'utf8'));
      descendantPid = Number(readFileSync(descendantPidFile, 'utf8'));

      // Closing stdin triggers the real shutdown callback; the stopped bridge keeps Python cleanup pending.
      child.stdin?.end();

      // The CodeGraph tree dies immediately, before the 5 s force-exit fallback.
      await vi.waitFor(
        () => {
          expect(processAlive(descendantPid!)).toBe(false);
          expect(processAlive(launcherPid!)).toBe(false);
        },
        { timeout: 3000 },
      );

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        if (serverExitCode !== undefined) {
          resolve(serverExitCode);
          return;
        }
        const timer = setTimeout(() => reject(new Error(`server did not exit; stderr: ${stderr}`)), 15_000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      expect(exitCode).toBe(1);
      expect(processAlive(descendantPid!)).toBe(false);
    } finally {
      child.kill('SIGKILL');
      for (const pid of [bridgePid, launcherPid, descendantPid]) {
        if (pid === undefined) continue;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
  }, 40_000);

  it('falls back to killing the child when synchronous exit cleanup cannot start taskkill', async () => {
    if (!POSIX) return;
    const pidFile = join(dir, 'win-sync-fallback.pid');
    const file = join(dir, 'win-sync-fallback-cli');
    writeFileSync(
      file,
      `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n`,
    );
    chmodSync(file, 0o755);
    const emptyPath = join(dir, 'empty-path');
    mkdirSync(emptyPath);
    const script = `
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const { existsSync } = await import('node:fs');
      const { runCodegraphCli } = await import('./src/tools/codegraph-tools.ts');
      runCodegraphCli(${JSON.stringify(file)}, [], ${JSON.stringify(dir)}).catch(() => {});
      const started = Date.now();
      const timer = setInterval(() => {
        if (existsSync(${JSON.stringify(pidFile)})) {
          clearInterval(timer);
          process.exit(0);
        }
        if (Date.now() - started > 10000) process.exit(2);
      }, 20);
    `;
    const host = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, PATH: emptyPath },
      stdio: 'ignore',
    });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      host.on('error', reject);
      host.on('exit', (code) => resolve(code));
    });
    expect(exitCode).toBe(0);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    try {
      await vi.waitFor(() => expect(processAlive(pid)).toBe(false), { timeout: 3000 });
    } finally {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone when cleanup works.
      }
    }
  });

  async function runSignalHostCase(
    signal: NodeJS.Signals,
    label: string,
    hostHandler?: 'persistent' | 'once',
  ): Promise<void> {
    const { file, launcherPidFile, descendantPidFile } = launcherCli(`sdk-${label}-${signal}`);
    const handledFile = join(dir, `handled-${label}-${signal}`);
    const handlerScript = !hostHandler
      ? ''
      : hostHandler === 'persistent'
        ? `process.on(${JSON.stringify(signal)}, () => {
             writeFileSync(${JSON.stringify(handledFile)}, 'persistent');
           });
           setInterval(() => {}, 1000);`
        : `process.once(${JSON.stringify(signal)}, () => {
             writeFileSync(${JSON.stringify(handledFile)}, 'once');
             setTimeout(() => process.exit(24), 300);
           });`;
    const script = `
      ${hostHandler ? "import { writeFileSync } from 'node:fs';" : ''}
      import { runCodegraphCli } from './src/tools/codegraph-tools.ts';
      ${handlerScript}
      runCodegraphCli(${JSON.stringify(file)}, [], ${JSON.stringify(dir)}).catch(() => {});
    `;
    const host = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
      cwd: PROJECT_ROOT,
      stdio: 'ignore',
    });
    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`host did not exit after ${signal}`)), 5000);
      host.on('error', reject);
      host.on('exit', (code, exitSignal) => {
        clearTimeout(timer);
        resolve({ code, signal: exitSignal });
      });
    });
    let launcherPid: number | undefined;
    let descendantPid: number | undefined;
    try {
      await vi.waitFor(() => expect(existsSync(descendantPidFile)).toBe(true), { timeout: 5000 });
      launcherPid = Number(readFileSync(launcherPidFile, 'utf8'));
      descendantPid = Number(readFileSync(descendantPidFile, 'utf8'));
      host.kill(signal);
      await vi.waitFor(
        () => {
          expect(processAlive(descendantPid!)).toBe(false);
          expect(processAlive(launcherPid!)).toBe(false);
        },
        { timeout: 3000 },
      );
      if (hostHandler) {
        // The host writes this file from its signal handler, which runs after the child processes are killed, so wait for it.
        await vi.waitFor(() => expect(readFileSync(handledFile, 'utf8')).toBe(hostHandler), { timeout: 3000 });
      }
      if (hostHandler === 'persistent') {
        expect(host.exitCode).toBeNull();
        expect(host.signalCode).toBeNull();
      } else {
        expect(await exitPromise).toEqual(hostHandler ? { code: 24, signal: null } : { code: null, signal });
      }
    } finally {
      host.kill('SIGKILL');
      for (const pid of [launcherPid, descendantPid]) {
        if (pid === undefined) continue;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone when cleanup works.
        }
      }
    }
  }

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'kills a running query and keeps default termination when the SDK host receives %s',
    async (signal) => {
      if (!POSIX) return;
      await runSignalHostCase(signal, 'default');
    },
  );

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'kills a running query and preserves a persistent host handler on %s',
    async (signal) => {
      if (!POSIX) return;
      await runSignalHostCase(signal, 'persistent', 'persistent');
    },
  );

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'kills a running query and preserves a once-only host handler on %s',
    async (signal) => {
      if (!POSIX) return;
      await runSignalHostCase(signal, 'once', 'once');
    },
  );

  it('lets the standalone once-only shutdown handler run when SIGTERM arrives during a query', async () => {
    if (!POSIX) return;
    const { file, launcherPidFile, descendantPidFile } = launcherCli('standalone-sigterm');
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', join(PROJECT_ROOT, 'src/mcp/standalone-server.ts')],
      {
        cwd: PROJECT_ROOT,
        env: {
          ...process.env,
          OMC_ENABLE_TOOLS: 'codegraph',
          OMC_DISABLE_TOOLS: '',
          OMC_TASK_LIST: '',
          OMC_CODEGRAPH_BIN: file,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const pending = new Map<number, (message: unknown) => void>();
    let buffer = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (!line) continue;
        let message: { id?: number };
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof message.id === 'number') {
          const resolve = pending.get(message.id);
          pending.delete(message.id);
          resolve?.(message);
        }
      }
    });
    const request = (id: number, method: string, params: unknown) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timed out waiting for ${method}; stderr: ${stderr}`));
        }, 20_000);
        pending.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    let launcherPid: number | undefined;
    let descendantPid: number | undefined;
    try {
      const initialized = await request(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'standalone-signal-test', version: '1.0.0' },
      });
      expect(initialized.error).toBeUndefined();
      child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      child.stdin?.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'codegraph', arguments: { op: 'explore', target: 'sigterm' } },
        }) + '\n',
      );
      await vi.waitFor(() => expect(existsSync(descendantPidFile)).toBe(true), { timeout: 5000 });
      launcherPid = Number(readFileSync(launcherPidFile, 'utf8'));
      descendantPid = Number(readFileSync(descendantPidFile, 'utf8'));
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`server did not exit; stderr: ${stderr}`)), 15_000);
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });
      child.kill('SIGTERM');
      expect(await exitPromise).toEqual({ code: 0, signal: null });
      await vi.waitFor(
        () => {
          expect(processAlive(descendantPid!)).toBe(false);
          expect(processAlive(launcherPid!)).toBe(false);
        },
        { timeout: 3000 },
      );
    } finally {
      child.kill('SIGKILL');
      for (const pid of [launcherPid, descendantPid]) {
        if (pid === undefined) continue;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
  }, 30_000);

  it('hardens Windows executable lookup before resolving the session root', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const saved = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      fakeCli({
        stdout: JSON.stringify({ initialized: true, projectPath: projectRoot, fileCount: 0, nodeCount: 0, edgeCount: 0 }),
      });
      const result = await bindCodegraphTool(projectRoot).handler({ op: 'status' });
      expect(result.isError).toBeFalsy();
      expect(gitProbeEnv).toBe('1');
    } finally {
      Object.defineProperty(process, 'platform', platform!);
      if (saved === undefined) delete process.env.NoDefaultCurrentDirectoryInExePath;
      else process.env.NoDefaultCurrentDirectoryInExePath = saved;
    }
  });

  it('hardens Windows executable lookup before spawning the CLI', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const envFile = join(dir, 'hardened-env.txt');
    const saved = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    const file = join(dir, 'hardened-cli');
    writeFileSync(
      file,
      `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(envFile)}, String(process.env.NoDefaultCurrentDirectoryInExePath));\nprocess.stdout.write('ok');\n`,
    );
    chmodSync(file, 0o755);
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const result = await runCodegraphCli(file, [], dir);
      expect(result.code).toBe(0);
      expect(readFileSync(envFile, 'utf8')).toBe('1');
      expect(process.env.NoDefaultCurrentDirectoryInExePath).toBe('1');
    } finally {
      Object.defineProperty(process, 'platform', platform!);
      if (saved === undefined) delete process.env.NoDefaultCurrentDirectoryInExePath;
      else process.env.NoDefaultCurrentDirectoryInExePath = saved;
    }
  });

  it('keeps lifecycle hooks while another query remains active', async () => {
    const hookCounts = () => ({
      exit: process.listenerCount('exit'),
      SIGINT: process.listenerCount('SIGINT'),
      SIGTERM: process.listenerCount('SIGTERM'),
    });
    const baseline = hookCounts();
    const { file, launcherPidFile, descendantPidFile } = launcherCli('two-query');
    const quick = join(dir, 'quick-cli');
    writeFileSync(quick, `#!${process.execPath}\nprocess.exit(0);\n`);
    chmodSync(quick, 0o755);
    const running = runCodegraphCli(file, [], dir);
    let launcherPid: number | undefined;
    let descendantPid: number | undefined;
    try {
      await vi.waitFor(() => expect(existsSync(descendantPidFile)).toBe(true), { timeout: 5000 });
      launcherPid = Number(readFileSync(launcherPidFile, 'utf8'));
      descendantPid = Number(readFileSync(descendantPidFile, 'utf8'));
      const withOneActive = hookCounts();
      expect(withOneActive.exit).toBe(baseline.exit + 1);
      expect(withOneActive.SIGINT).toBe(baseline.SIGINT + 1);
      expect(withOneActive.SIGTERM).toBe(baseline.SIGTERM + 1);
      await runCodegraphCli(quick, [], dir);
      expect(hookCounts()).toEqual(withOneActive);
      killActiveCodegraphChildren();
      await running;
      expect(hookCounts()).toEqual(baseline);
      await vi.waitFor(
        () => {
          expect(processAlive(descendantPid!)).toBe(false);
          expect(processAlive(launcherPid!)).toBe(false);
        },
        { timeout: 3000 },
      );
    } finally {
      for (const pid of [launcherPid, descendantPid]) {
        if (pid === undefined) continue;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
      await running.catch(() => undefined);
    }
  });

  it('falls back when Windows taskkill exits nonzero without killing the child', async () => {
    const binDir = join(dir, 'taskkill-exit1');
    mkdirSync(binDir);
    const taskkill = join(binDir, 'taskkill');
    writeFileSync(taskkill, `#!${process.execPath}\nprocess.exit(1);\n`);
    chmodSync(taskkill, 0o755);
    process.env.PATH = binDir;
    const pidFile = join(dir, 'win-taskkill-exit1.pid');
    const file = join(dir, 'win-taskkill-exit1-cli');
    writeFileSync(
      file,
      `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n`,
    );
    chmodSync(file, 0o755);
    const running = runCodegraphCli(file, [], dir);
    let pid: number | undefined;
    try {
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 3000 });
      pid = Number(readFileSync(pidFile, 'utf8'));
      killActiveCodegraphChildren('win32');
      await vi.waitFor(() => expect(processAlive(pid!)).toBe(false), { timeout: 3000 });
    } finally {
      if (pid !== undefined) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
      await running.catch(() => undefined);
    }
  });
});
