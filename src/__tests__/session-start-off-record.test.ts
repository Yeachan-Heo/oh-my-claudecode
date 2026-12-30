import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';

const SESSION_START = join(__dirname, '..', '..', 'scripts', 'session-start.mjs');
const SESSION = 'off-record-start';
/** Time for detached children (notification, reply listener) to start. Negative checks are bounded by this. */
const SETTLE_MS = 2000;

/**
 * Detached children (such as the update cache refresh) can still write under the root while it is removed.
 * rmSync's own maxRetries repeats only the rmdir, so a file added meanwhile needs the whole removal again.
 */
async function removeRoot(path: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt >= 25 || !['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
}

/**
 * SessionStart of an off-record session sends nothing: no registry request (update check), no
 * notification child, no reply listener. Everything runs against a local registry and fake plugin files; no test
 * touches the network.
 */
describe('session-start.mjs off-record session', () => {
  let root: string;
  let project: string;
  let claudeDir: string;
  let jevLogDir: string;
  let ghDir: string;
  let pluginRoot: string;
  let notifyMarker: string;
  let replyMarker: string;
  let ghMarker: string;
  let registry: Server | null = null;
  let registryBase = '';
  let registryRequests = 0;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'omc-session-start-off-record-'));
    project = join(root, 'project');
    mkdirSync(join(project, '.git'), { recursive: true });
    claudeDir = join(root, '.claude');
    mkdirSync(join(claudeDir, '.omc'), { recursive: true });
    // Stale update cache: the update check fetches the registry unless the session is off-record.
    writeFileSync(join(claudeDir, '.omc', 'update-check.json'), JSON.stringify({
      timestamp: 0,
      latestVersion: '1.0.0',
      currentVersion: '1.0.0',
      updateAvailable: false,
      source: 'npm',
    }));
    jevLogDir = join(root, 'jev-logs');

    notifyMarker = join(root, 'notify-called');
    replyMarker = join(root, 'reply-started');
    ghMarker = join(root, 'gh-called');
    ghDir = join(root, 'bin');
    mkdirSync(ghDir, { recursive: true });
    writeFileSync(join(ghDir, 'gh'), `#!/bin/sh\n: > "${ghMarker}"\nexit 0\n`);
    chmodSync(join(ghDir, 'gh'), 0o755);

    // Fake plugin root: the notification child and the reply listener each leave a marker when they run.
    pluginRoot = join(root, 'plugin');
    mkdirSync(join(pluginRoot, 'dist', 'notifications'), { recursive: true });
    writeFileSync(join(pluginRoot, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(
      join(pluginRoot, 'dist', 'notifications', 'index.js'),
      `import { writeFileSync } from 'node:fs';\nexport async function notify() { writeFileSync(${JSON.stringify(notifyMarker)}, ''); }\n`,
    );
    writeFileSync(
      join(pluginRoot, 'dist', 'notifications', 'reply-listener.js'),
      `import { writeFileSync } from 'node:fs';\n`
        + `export async function buildDaemonConfig() { return { enabled: true }; }\n`
        + `export function startReplyListener() { writeFileSync(${JSON.stringify(replyMarker)}, ''); }\n`,
    );

    registryRequests = 0;
    const server = createServer((_req, res) => {
      registryRequests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '9.9.9' }));
    });
    registry = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    registryBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    registry?.closeAllConnections();
    registry?.close();
    registry = null;
    await removeRoot(root);
  });

  function hookEnv(switchOn: boolean): NodeJS.ProcessEnv {
    return {
      HOME: root,
      USERPROFILE: root,
      XDG_STATE_HOME: join(root, 'state'),
      CLAUDE_CONFIG_DIR: claudeDir,
      OMC_UPDATE_REGISTRY_BASE: registryBase,
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      OMC_JEV_LOG_DIR: jevLogDir,
      ...(switchOn ? { OMC_OFF_RECORD: '1' } : {}),
      NODE_ENV: 'test',
      OMC_TEST_TOOL_FAILURE_STABILIZATION_MS: '0',
      PATH: [ghDir, process.env.PATH ?? ''].join(delimiter),
    };
  }

  /** Runs the hook without blocking this process, so the local registry can answer it. */
  function runSessionStart(env: NodeJS.ProcessEnv, cwd = project): Promise<{ status: number | null; lastLine: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SESSION_START], { env, stdio: ['pipe', 'pipe', 'ignore'] });
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => { stdout += chunk; });
      child.on('error', reject);
      child.on('close', (status) => {
        const lines = stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
        resolve({ status, lastLine: lines[lines.length - 1] ?? '' });
      });
      child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', session_id: SESSION, cwd, source: 'startup' }));
    });
  }

  function markOffRecord(): void {
    setOffRecord({ sessionId: SESSION, offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jevLogDir });
  }

  function waitForFile(path: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
      const poll = (): void => {
        if (existsSync(path)) return resolve();
        if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${path}`));
        setTimeout(poll, 100);
      };
      poll();
    });
  }

  function waitForRequest(timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
      const poll = (): void => {
        if (registryRequests > 0) return resolve();
        if (Date.now() > deadline) return reject(new Error('timed out waiting for a registry request'));
        setTimeout(poll, 100);
      };
      poll();
    });
  }

  /**
   * The detached refresh child writes the update cache after its registry request, under a lock that it releases last.
   * waitForFile cannot tell the stale cache from the refreshed one, so this waits for the registry field and the released lock.
   * The cache is read before the lock is checked: the field is only written while the lock is held.
   * It assumes one write of claudeCodeCheckedAt: only the Claude Code check writes that field. The fake plugin package.json has no
   * version; it feeds currentVersion only, never this field.
   */
  async function waitForUpdateCacheRefresh(timeoutMs = 15_000): Promise<void> {
    const cachePath = join(claudeDir, '.omc', 'update-check.json');
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (existsSync(cachePath)) {
        const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as { claudeCodeCheckedAt?: number };
        if (typeof cached.claudeCodeCheckedAt === 'number' && !existsSync(`${cachePath}.lock`)) return;
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for the update cache refresh');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  function settle(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  }

  it('an off-record session makes no registry request and starts no star check, notification, or reply listener', async () => {
    markOffRecord();

    const out = await runSessionStart(hookEnv(true));
    expect(out.status).toBe(0);
    expect(JSON.parse(out.lastLine).continue).toBe(true);

    await settle();
    expect(registryRequests).toBe(0);
    expect(existsSync(ghMarker)).toBe(false);
    expect(existsSync(notifyMarker)).toBe(false);
    expect(existsSync(replyMarker)).toBe(false);
  }, 30_000);

  it('a marker that cannot be read counts as off-record', async () => {
    // A dangling symlink: the entry is there, but its target cannot be read, so existsSync reports it absent.
    mkdirSync(join(jevLogDir, 'off-record'), { recursive: true });
    const marker = join(jevLogDir, 'off-record', SESSION);
    symlinkSync(join(root, 'no-such-target'), marker);
    expect(existsSync(marker)).toBe(false);

    const out = await runSessionStart(hookEnv(true));
    expect(out.status).toBe(0);
    expect(JSON.parse(out.lastLine).continue).toBe(true);

    await settle();
    expect(registryRequests).toBe(0);
    expect(existsSync(ghMarker)).toBe(false);
    expect(existsSync(notifyMarker)).toBe(false);
    expect(existsSync(replyMarker)).toBe(false);
  }, 30_000);

  it('control: an on-record session with the switch on runs the update check, notification, and reply listener', async () => {
    const out = await runSessionStart(hookEnv(true));
    expect(out.status).toBe(0);
    expect(JSON.parse(out.lastLine).continue).toBe(true);

    expect(registryRequests).toBeGreaterThan(0);
    await waitForFile(notifyMarker);
    await waitForFile(replyMarker);
  }, 30_000);

  it('without a workspace, an off-record session makes no registry request', async () => {
    // validateCwd walks up from this directory and stops at HOME (the root), so it finds no .git and takes the no-workspace path.
    markOffRecord();
    const loose = join(root, 'loose');
    mkdirSync(loose, { recursive: true });

    const out = await runSessionStart(hookEnv(true), loose);
    expect(out.status).toBe(0);
    expect(JSON.parse(out.lastLine).continue).toBe(true);

    await settle();
    expect(registryRequests).toBe(0);
  }, 30_000);

  it('control: without a workspace and without the marker the update cache refreshes through the registry', async () => {
    const loose = join(root, 'loose');
    mkdirSync(loose, { recursive: true });

    const out = await runSessionStart(hookEnv(true), loose);
    expect(out.status).toBe(0);
    expect(JSON.parse(out.lastLine).continue).toBe(true);

    await waitForRequest();
    await waitForUpdateCacheRefresh();
  }, 30_000);

  it('control: a marker without the switch changes nothing, so the session runs as before', async () => {
    markOffRecord();

    const out = await runSessionStart(hookEnv(false));
    expect(out.status).toBe(0);
    expect(JSON.parse(out.lastLine).continue).toBe(true);

    expect(registryRequests).toBeGreaterThan(0);
    await waitForFile(notifyMarker);
    await waitForFile(replyMarker);
  }, 30_000);
});
