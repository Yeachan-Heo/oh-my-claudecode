import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { ensureLspDaemonConnection, resolveLspDaemonPaths } from '../ensure.js';
import {
  connections,
  hoverTool,
  listenWith,
  pathsIn,
  registerDaemonTestHooks,
  scratch,
  serve,
} from './daemon-harness.js';

registerDaemonTestHooks();

describe('LSP daemon ensure', () => {
  it('a stale socket file of a dead daemon is removed before starting a new one', async () => {
    const paths = pathsIn('stale');
    // Closing the listener unlinks only the path it was bound to, so the hard link stays as a socket nobody answers on.
    const boundPath = path.join(paths.dir, 'dead.sock');
    const stop = await listenWith(boundPath, () => undefined);
    fs.linkSync(boundPath, paths.socketPath);
    await stop();
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: 999999999, startTime: 1, protocol: 1 }));
    let spawns = 0;
    const entryPath = fileURLToPath(import.meta.url);

    const connection = await ensureLspDaemonConnection({
      paths,
      entryPath,
      spawnDaemon: () => {
        spawns += 1;
        void serve(paths, [hoverTool()]);
      },
    });
    connections.push(connection);

    expect(spawns).toBe(1);
    expect(connection.pid).toBe(process.pid);
  });

  it('a pid record marked failed does not block a start while its process is alive', async () => {
    const paths = pathsIn('failed-live');
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: process.pid, failed: true }));
    let spawns = 0;
    const entryPath = fileURLToPath(import.meta.url);

    const connection = await ensureLspDaemonConnection({
      paths,
      entryPath,
      spawnDaemon: () => {
        spawns += 1;
        void serve(paths, [hoverTool()]);
      },
    });
    connections.push(connection);

    expect(spawns).toBe(1);
    expect(connection.pid).toBe(process.pid);
  });

  it('a live pid without the failed mark blocks a start, spawns nothing, and keeps its pid file', async () => {
    const paths = pathsIn('live-unmarked');
    fs.writeFileSync(paths.pidPath, JSON.stringify({ pid: process.pid }));
    let spawns = 0;

    await expect(
      ensureLspDaemonConnection({
        paths,
        entryPath: fileURLToPath(import.meta.url),
        spawnDaemon: () => {
          spawns += 1;
        },
      }),
    ).rejects.toThrow('alive but its socket does not answer');
    expect(spawns).toBe(0);
    expect(fs.existsSync(paths.pidPath)).toBe(true);
  });

  it('the socket path changes with OMC_PYTHON_LSP, so sessions with different Python backends use different daemons', () => {
    delete process.env.OMC_PYTHON_LSP;
    const tyBackend = resolveLspDaemonPaths().socketPath;

    process.env.OMC_PYTHON_LSP = 'basedpyright';
    expect(resolveLspDaemonPaths().socketPath).not.toBe(tyBackend);
  });

  it('the socket path changes with PATH, so sessions with different executable search paths use different daemons', () => {
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = `${originalPath ?? ''}:/opt/venv-a/bin`;
      const first = resolveLspDaemonPaths().socketPath;
      expect(resolveLspDaemonPaths().socketPath).toBe(first);

      process.env.PATH = `${originalPath ?? ''}:/opt/venv-b/bin`;
      expect(resolveLspDaemonPaths().socketPath).not.toBe(first);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it.runIf(process.platform !== 'win32')('resolves relative and empty PATH entries against the caller working directory', () => {
    const originalPath = process.env.PATH;
    const originalCwd = process.cwd();
    const dirA = path.join(scratch, 'path-cwd-a');
    const dirB = path.join(scratch, 'path-cwd-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    try {
      process.env.PATH = 'bin:/usr/bin:/bin';
      process.chdir(dirA);
      const relativeA = resolveLspDaemonPaths().socketPath;
      expect(resolveLspDaemonPaths().socketPath).toBe(relativeA);
      process.chdir(dirB);
      const relativeB = resolveLspDaemonPaths().socketPath;
      expect(relativeB).not.toBe(relativeA);

      process.env.PATH = ':/usr/bin';
      process.chdir(dirA);
      const emptyA = resolveLspDaemonPaths().socketPath;
      process.chdir(dirB);
      const emptyB = resolveLspDaemonPaths().socketPath;
      expect(emptyB).not.toBe(emptyA);

      process.env.PATH = '/opt/tools/bin:/usr/bin:/bin';
      process.chdir(dirA);
      const absoluteA = resolveLspDaemonPaths().socketPath;
      process.chdir(dirB);
      const absoluteB = resolveLspDaemonPaths().socketPath;
      expect(absoluteB).toBe(absoluteA);
    } finally {
      process.chdir(originalCwd);
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });
});
