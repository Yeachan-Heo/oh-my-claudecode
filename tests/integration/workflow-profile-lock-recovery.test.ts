import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { getProcessStartIdentitySync } from '../../src/platform/process-utils.js';
import { provisionStandaloneStateLockBridge } from '../../src/installer/index.js';
import { copyHookLibDir } from '../../src/__tests__/helpers/hook-lib.js';




const root = process.cwd();
const created: string[] = [];
const installedHooks = mkdtempSync(join(tmpdir(), 'omc-lock-installed-hooks-'));
copyHookLibDir(join(installedHooks, 'lib'));
cpSync(join(root, 'templates', 'hooks'), installedHooks, { recursive: true });
provisionStandaloneStateLockBridge(root, join(installedHooks, 'lib', 'state-lock.mjs'));
const modules = [
  join(root, 'scripts', 'lib', 'atomic-write.mjs'),
  join(installedHooks, 'lib', 'atomic-write.mjs'),
];
afterAll(() => rmSync(installedHooks, { recursive: true, force: true }));

function processStart(pid = process.pid): string {
  const identity = getProcessStartIdentitySync(pid);
  if (identity === null) throw new Error(`unable to determine process start identity for pid ${pid}`);
  return identity;
}

function owner(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    pid: process.pid,
    processStart: processStart(),
    createdAt: new Date().toISOString(),
    nonce: randomUUID(),
    ...overrides,
  };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'workflow-lock-'));
  created.push(dir);
  const statePath = join(dir, 'state', 'autopilot-state.json');
  mkdirSync(join(dir, 'state'), { recursive: true });
  return { dir, statePath, lockPath: `${statePath}.mutation.lock` };
}

/**
 * Run the recovery of a state file in a child process, so that a journal at a pipe that made it wait would end the child at the
 * timeout instead of hanging the run. Returns the status (null when the timeout ended the child), the output and the reason of a failure.
 */
function recoverInChild(modulePath: string, statePath: string): { status: number | null; stdout: string; detail: string } {
  const journalPath = `${statePath}.emergency-journal.json`;
  const script =
    `const { existsSync } = await import('node:fs');\n` +
    `const { recoverEmergencyStateFile } = await import(${JSON.stringify(pathToFileURL(modulePath).href)});\n` +
    `const recovered = recoverEmergencyStateFile(${JSON.stringify(statePath)});\n` +
    `process.stdout.write(JSON.stringify({ recovered, journalLeft: existsSync(${JSON.stringify(journalPath)}) }));`;
  const run = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    timeout: 30000,
  });
  return { status: run.status, stdout: run.stdout, detail: run.error?.message ?? run.stderr };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true });
  delete process.env.OMC_TEST_FLOCK_AVAILABLE;
  delete process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE;
});

describe.each(modules)('recoverable workflow mutation lock (%s)', (modulePath) => {
  async function api() {
    return import(`${pathToFileURL(modulePath).href}?test=${randomUUID()}`) as Promise<{
      acquireStateFileLockSync(path: string, attempts?: number): { fd: number; lockPath: string; owner: ReturnType<typeof owner> } | null;
      releaseStateFileLockSync(lock: unknown): void;
      recoverEmergencyStateFile(path: string): boolean;
    }>;
  }

  it('reclaims a valid abandoned owner and PID-reuse identity', async () => {
    const { statePath, lockPath } = fixture();
    const lockApi = await api();
    writeFileSync(lockPath, JSON.stringify(owner({ pid: 999999999, processStart: '1' })));
    const abandoned = lockApi.acquireStateFileLockSync(statePath, 2);
    expect(abandoned).not.toBeNull();
    lockApi.releaseStateFileLockSync(abandoned);

    writeFileSync(lockPath, JSON.stringify(owner({ processStart: String(Number(processStart()) + 1) })));
    const reused = lockApi.acquireStateFileLockSync(statePath, 2);
    expect(reused).not.toBeNull();
    lockApi.releaseStateFileLockSync(reused);
  });

  it('never reclaims a verifiably live holder', async () => {
    const { statePath, lockPath } = fixture();
    const lockApi = await api();
    const live = owner();
    writeFileSync(lockPath, JSON.stringify(live));
    expect(lockApi.acquireStateFileLockSync(statePath, 2)).toBeNull();
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toEqual(live);
  });

  it('fails closed with deterministic diagnostics for corrupt metadata', async () => {
    const { statePath, lockPath } = fixture();
    const lockApi = await api();
    writeFileSync(lockPath, 'corrupt');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(lockApi.acquireStateFileLockSync(statePath, 2)).toBeNull();
    expect(error).toHaveBeenCalledWith(`[omc-lock] state_mutation_lock_unverifiable: ${lockPath}`);
    expect(readFileSync(lockPath, 'utf8')).toBe('corrupt');
  });

  it('does not let an old owner release a replacement lock', async () => {
    const { statePath, lockPath } = fixture();
    const lockApi = await api();
    const old = lockApi.acquireStateFileLockSync(statePath, 2)!;
    unlinkSync(lockPath);
    const replacement = owner();
    writeFileSync(lockPath, JSON.stringify(replacement));
    lockApi.releaseStateFileLockSync(old);
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toEqual(replacement);
  });

  it('serializes concurrent reclaimers without removing a live replacement', async () => {
    const { statePath, lockPath } = fixture();
    process.env.NODE_ENV = 'test';
    process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE = '1';
    writeFileSync(lockPath, JSON.stringify(owner({ pid: 999999999, processStart: '1' })));
    const logPath = `${statePath}.critical.log`;
    const childScript = String.raw`
      import { appendFileSync } from 'node:fs';
      const [modulePath, statePath, logPath, id] = process.argv.slice(1);
      const api = await import(modulePath);
      const lock = api.acquireStateFileLockSync(statePath, 100);
      if (!lock) {
        process.stderr.write(id + ': ' + (api.getStateFileLockFailureMessage() ?? api.getStateFileLockDiagnostic() ?? 'no diagnostic') + '\n');
        process.exit(2);
      }
      appendFileSync(logPath, id + ':start\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      appendFileSync(logPath, id + ':end\n');
      api.releaseStateFileLockSync(lock);
    `;
    const run = (id: string) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, pathToFileURL(modulePath).href, statePath, logPath, id], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let diagnostic = '';
      child.stderr?.on('data', chunk => {
        diagnostic += String(chunk);
      });
      child.once('error', reject);
      child.once('close', code =>
        code === 0
          ? resolve()
          : reject(new Error(`reclaimer ${id} exited ${code}${diagnostic ? ` — ${diagnostic.trim()}` : ''}`)),
      );
    });

    await Promise.all([run('a'), run('b')]);
    const lines = readFileSync(logPath, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0].endsWith(':start')).toBe(true);
    expect(lines[1]).toBe(`${lines[0][0]}:end`);
    expect(lines[2].endsWith(':start')).toBe(true);
    expect(lines[3]).toBe(`${lines[2][0]}:end`);
  });

  it('releases its own lock without external flock', async () => {
    const { statePath, lockPath } = fixture();
    const lockApi = await api();
    process.env.NODE_ENV = 'test';
    process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
    const first = lockApi.acquireStateFileLockSync(statePath, 2);
    expect(first).not.toBeNull();
    lockApi.releaseStateFileLockSync(first);
    expect(existsSync(lockPath)).toBe(false);
    const second = lockApi.acquireStateFileLockSync(statePath, 2);
    expect(second).not.toBeNull();
    lockApi.releaseStateFileLockSync(second);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('uses the shipped owner-file fallback when better-sqlite3 cannot load', async () => {
    const { statePath, lockPath } = fixture();
    process.env.NODE_ENV = 'test';
    process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE = '1';
    const lockApi = await import(`${pathToFileURL(join(root, 'scripts', 'lib', 'state-lock.mjs')).href}?unavailable=${randomUUID()}`) as {
      acquireStateFileLockSync(path: string, attempts?: number): unknown;
      getStateFileLockDiagnostic(): string | null;
      releaseStateFileLockSync(lock: unknown): boolean;
    };

    const lock = lockApi.acquireStateFileLockSync(statePath, 3);
    expect(lock).not.toBeNull();
    expect(lockApi.getStateFileLockDiagnostic()).toContain('better_sqlite3.node');
    expect(existsSync(join(dirname(statePath), '.state-mutation-locks.db'))).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
    expect(lockApi.releaseStateFileLockSync(lock)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });
});

describe.each(modules)('guarded emergency recovery claim (%s)', (modulePath) => {
  async function api() {
    return import(`${pathToFileURL(modulePath).href}?recovery=${randomUUID()}`) as Promise<{
      recoverEmergencyStateFile(path: string): boolean;
    }>;
  }

  function writeDeadJournal(statePath: string, raw: string): void {
    const transactionId = randomUUID();
    const quarantinePath = `${statePath}.emergency-quarantine.${transactionId}`;
    const next = JSON.stringify({ active: false, run: 'recovered' });
    writeFileSync(`${quarantinePath}.payload`, next);
    writeFileSync(`${statePath}.emergency-journal.json`, JSON.stringify({
      version: 1,
      transactionId,
      owner: { pid: 999999999, processStart: '1', nonce: randomUUID() },
      originalDigest: createHash('sha256').update(raw).digest('hex'),
      intendedDigest: createHash('sha256').update(next).digest('hex'),
      intent: 'publish',
      quarantinePath,
      phase: 'prepared',
    }));
  }

  it('serializes stale-claim recovery and releases the exact claim before reacquisition', async () => {
    const { statePath } = fixture();
    const recovery = await api();
    const raw = JSON.stringify({ active: true, run: 'original' });
    const claimPath = `${statePath}.emergency-recovery.claim`;
    writeFileSync(statePath, raw);
    writeDeadJournal(statePath, raw);
    writeFileSync(claimPath, JSON.stringify(owner({ pid: 999999999, processStart: '1' })));

    expect(recovery.recoverEmergencyStateFile(statePath)).toBe(true);
    expect(existsSync(claimPath)).toBe(false);
    writeFileSync(statePath, raw);
    writeDeadJournal(statePath, raw);
    expect(recovery.recoverEmergencyStateFile(statePath)).toBe(true);
    expect(existsSync(claimPath)).toBe(false);
  });

  it('reclaims a proven stale recovery claim using SQLite without flock', async () => {
    const { statePath } = fixture();
    const recovery = await api();
    const raw = JSON.stringify({ active: true, run: 'original' });
    const claimPath = `${statePath}.emergency-recovery.claim`;
    const stale = owner({ pid: 999999999, processStart: '1' });
    writeFileSync(statePath, raw);
    writeDeadJournal(statePath, raw);
    writeFileSync(claimPath, JSON.stringify(stale));
    process.env.NODE_ENV = 'test';
    process.env.OMC_TEST_FLOCK_AVAILABLE = '0';

    expect(recovery.recoverEmergencyStateFile(statePath)).toBe(true);
    expect(existsSync(claimPath)).toBe(false);
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual({ active: false, run: 'recovered' });
  });

  it.skipIf(process.platform === 'win32')('a journal at a named pipe is read as no journal, without waiting for a writer, as a corrupt regular journal is', () => {
    const { statePath } = fixture();
    const raw = JSON.stringify({ active: true, run: 'original' });
    writeFileSync(statePath, raw);
    execFileSync('mkfifo', [`${statePath}.emergency-journal.json`]);
    const run = recoverInChild(modulePath, statePath);
    expect(run.status, `the recovery returns (a read that waits for a writer never ends): ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ recovered: true, journalLeft: false });
    expect(readFileSync(statePath, 'utf8')).toBe(raw);
  });

  it('a corrupt regular journal is read as no journal and removed, the state file is kept (control)', () => {
    const { statePath } = fixture();
    const raw = JSON.stringify({ active: true, run: 'original' });
    writeFileSync(statePath, raw);
    writeFileSync(`${statePath}.emergency-journal.json`, 'not json', 'utf8');
    const run = recoverInChild(modulePath, statePath);
    expect(run.status, `the recovery returns: ${run.detail}`).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ recovered: true, journalLeft: false });
    expect(readFileSync(statePath, 'utf8')).toBe(raw);
  });
});
