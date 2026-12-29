import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { provisionStandaloneStateLockBridge, STANDALONE_HOOK_LIB_FILES } from '../installer/index.js';
import { copyHookLibDir } from './helpers/hook-lib.js';
// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { errorSeriesKey } from '../../scripts/lib/jev-failure-signature.mjs';

const NODE = process.execPath;
const REPO_ROOT = resolve(join(__dirname, '..', '..'));
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'post-tool-use-failure.mjs');
const TEMPLATE_ROOT = mkdtempSync(join(tmpdir(), 'omc-post-tool-use-failure-template-'));
const TEMPLATE_HOOKS_ROOT = join(TEMPLATE_ROOT, 'hooks');
copyHookLibDir(join(TEMPLATE_HOOKS_ROOT, 'lib'));
cpSync(join(REPO_ROOT, 'templates', 'hooks'), TEMPLATE_HOOKS_ROOT, { recursive: true });
provisionStandaloneStateLockBridge(REPO_ROOT, join(TEMPLATE_HOOKS_ROOT, 'lib', 'state-lock.mjs'));
const TEMPLATE_SCRIPT_PATH = join(TEMPLATE_HOOKS_ROOT, 'post-tool-use-failure.mjs');
const WINDOWS_SIMULATION = `
  import { createRequire } from 'node:module';
  import { pathToFileURL } from 'node:url';
  const require = createRequire(process.argv[1]);
  require('better-sqlite3');
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  await import(pathToFileURL(process.argv[2]).href);
`;
const TEST_TMP_ROOT = join(REPO_ROOT, '.tmp-post-tool-use-failure-tests');

afterAll(() => {
  rmSync(TEMPLATE_ROOT, { recursive: true, force: true });
});

function runHook(
  input: Record<string, unknown>,
  extraEnv?: Record<string, string>,
  scriptPath = SCRIPT_PATH,
) {
  const raw = execFileSync(NODE, [scriptPath], {
    input: JSON.stringify(input),
    encoding: 'utf-8',
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: REPO_ROOT,
      NODE_ENV: 'test',
      ...extraEnv,
    },
    timeout: 15000,
  }).trim();

  return JSON.parse(raw) as {
    continue: boolean;
    suppressOutput?: boolean;
    hookSpecificOutput?: {
      hookEventName?: string;
      additionalContext?: string;
    };
  };
}

describe('post-tool-use-failure.mjs', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeRepoLocalTempDir() {
    mkdirSync(TEST_TMP_ROOT, { recursive: true });
    const cwd = mkdtempSync(join(TEST_TMP_ROOT, 'case-'));
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
    tempDirs.push(cwd);
    return cwd;
  }

  it('suppresses optional omx startup read method-not-found noise', () => {
    const cwd = makeRepoLocalTempDir();
    const errorPath = join(cwd, '.omc', 'state', 'last-tool-error.json');

    const result = runHook({
      tool_name: 'mcp__omx_state__state_read',
      tool_input: { mode: 'deep-interview' },
      error: 'Method not found',
      cwd,
    });

    expect(result).toEqual({ continue: true, suppressOutput: true });
    expect(existsSync(errorPath)).toBe(false);
  });

  it('preserves real failures for the same optional startup reads', () => {
    const cwd = makeRepoLocalTempDir();
    const errorPath = join(cwd, '.omc', 'state', 'last-tool-error.json');

    const result = runHook({
      tool_name: 'mcp__omx_state__state_read',
      tool_input: { mode: 'deep-interview' },
      error: 'Connection refused',
      cwd,
    });

    expect(result.continue).toBe(true);
    expect(result.suppressOutput).not.toBe(true);
    expect(result.hookSpecificOutput?.hookEventName).toBe('PostToolUseFailure');
    expect(result.hookSpecificOutput?.additionalContext).toContain(
      'Tool "mcp__omx_state__state_read" failed.',
    );

    expect(existsSync(errorPath)).toBe(true);
    const errorState = JSON.parse(readFileSync(errorPath, 'utf-8')) as {
      tool_name: string;
      error: string;
      retry_count: number;
    };
    expect(errorState.tool_name).toBe('mcp__omx_state__state_read');
    expect(errorState.error).toBe('Tool execution failed (details omitted for privacy).');
    expect(errorState.retry_count).toBe(1);
  });

  it.each([
    ['plugin script', SCRIPT_PATH],
    ['installer template', TEMPLATE_SCRIPT_PATH],
  ])('does not persist tool input or error text that may contain secrets (%s)', (_surface, scriptPath) => {
    const cwd = makeRepoLocalTempDir();
    const inputSecret = 'issue-4278-input-password';
    const errorSecret = 'issue-4278-error-bearer-token';
    const errorPath = join(cwd, '.omc', 'state', 'last-tool-error.json');

    const result = runHook(
      {
        tool_name: 'Bash',
        tool_input: { command: `psql postgres://user:${inputSecret}@database.example/app` },
        error: `Request failed: Authorization: Bearer ${errorSecret}`,
        cwd,
      },
      undefined,
      scriptPath,
    );

    const serializedState = readFileSync(errorPath, 'utf-8');
    const state = JSON.parse(serializedState) as Record<string, unknown>;

    expect(serializedState).not.toContain(inputSecret);
    expect(serializedState).not.toContain(errorSecret);
    // The series state adds hashes and flags only; the secrets above stay out of it.
    expect(state).toEqual({
      version: 2,
      tool_name: 'Bash',
      error: 'Tool execution failed (details omitted for privacy).',
      timestamp: expect.any(String),
      retry_count: 1,
      signature_hash: expect.any(String),
      path_hash: null,
      error_key: expect.any(String),
      call_key: expect.any(String),
      package_key: null,
      package_ts: expect.any(Number),
      nudge_sent: 0,
      end_sent: 0,
    });
    expect(JSON.stringify(result)).not.toContain(inputSecret);
    expect(JSON.stringify(result)).not.toContain(errorSecret);
  });

  it.each([
    ['plugin script', SCRIPT_PATH],
    ['installer template', TEMPLATE_SCRIPT_PATH],
  ])('continues retry tracking without retaining failure text (%s)', async (_surface, scriptPath) => {
    const cwd = makeRepoLocalTempDir();
    const errorPath = join(cwd, '.omc', 'state', 'last-tool-error.json');

    // The same error twice, more than the 2 s package gap apart: one series of two for both surfaces.
    for (let i = 0; i < 2; i++) {
      if (i > 0) await new Promise((resolve) => globalThis.setTimeout(resolve, 2100));
      const result = runHook(
        {
          tool_name: 'Bash',
          tool_input: { command: 'npm test' },
          error: 'same failure',
          cwd,
        },
        undefined,
        scriptPath,
      );
      expect(result.hookSpecificOutput?.additionalContext).toContain('Tool "Bash" failed.');
    }

    const state = JSON.parse(readFileSync(errorPath, 'utf-8')) as {
      tool_name: string;
      error: string;
      timestamp: string;
      retry_count: number;
    };
    expect(state.tool_name).toBe('Bash');
    expect(state.error).toBe('Tool execution failed (details omitted for privacy).');
    expect(Number.isFinite(Date.parse(state.timestamp))).toBe(true);
    expect(state.retry_count).toBe(2);
  });

  it('reclaims a stale fallback lock and starts a new failure series (installer template)', () => {
    const scriptPath = TEMPLATE_SCRIPT_PATH;
    const cwd = makeRepoLocalTempDir();
    const sessionId = 'stale-fallback-installer-template';
    const sessionStateDir = join(cwd, '.omc', 'state', 'sessions', sessionId);
    const statePath = join(sessionStateDir, 'last-tool-error-state.json');
    const lockPath = `${statePath}.lock`;
    mkdirSync(sessionStateDir, { recursive: true });
    writeFileSync(statePath, JSON.stringify({
      tool_name: 'Bash',
      error: 'Tool execution failed (details omitted for privacy).',
      timestamp: new Date().toISOString(),
      retry_count: 4,
    }));
    writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));

    const result = runHook({
      tool_name: 'Bash',
      tool_input: { command: 'false' },
      error: 'exit code 1',
      cwd,
      session_id: sessionId,
    }, {
      OMC_STATE_DIR: '',
      OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE: '1',
    }, scriptPath);
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
      tool_name: string;
      retry_count: number;
      error: string;
    };

    // The unversioned state of the old counter has no series: this failure starts one.
    expect(result.hookSpecificOutput?.additionalContext).toContain('Tool "Bash" failed.');
    expect(state).toMatchObject({ version: 2, tool_name: 'Bash', retry_count: 1 });
    expect(existsSync(lockPath)).toBe(false);
  });

  it('reclaims a stale fallback lock and advances the failure series (plugin script)', () => {
    const cwd = makeRepoLocalTempDir();
    const sessionId = 'stale-fallback-plugin-script';
    const sessionStateDir = join(cwd, '.omc', 'state', 'sessions', sessionId);
    const statePath = join(sessionStateDir, 'last-tool-error-state.json');
    const lockPath = `${statePath}.lock`;
    const command = 'false';
    const error = 'exit code 1';
    mkdirSync(sessionStateDir, { recursive: true });
    writeFileSync(statePath, JSON.stringify({
      version: 2,
      tool_name: 'Bash',
      error: 'Tool execution failed (details omitted for privacy).',
      timestamp: new Date().toISOString(),
      retry_count: 4,
      error_key: errorSeriesKey('Bash', { command }, error).key,
      nudge_sent: 1,
      end_sent: 1,
    }));
    writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));

    const result = runHook({
      tool_name: 'Bash',
      tool_input: { command },
      error,
      cwd,
      session_id: sessionId,
    }, {
      OMC_STATE_DIR: '',
      OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE: '1',
    }, SCRIPT_PATH);
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;

    // The series already sent its nudge and final state, so the fifth failure gets the base text.
    expect(result.hookSpecificOutput?.additionalContext).toContain('Tool "Bash" failed.');
    expect(state).toMatchObject({ version: 2, tool_name: 'Bash', retry_count: 5, end_sent: 1 });
    expect(existsSync(lockPath)).toBe(false);
  });

  it.each([
    ['plugin script', SCRIPT_PATH],
    ['installer template', TEMPLATE_SCRIPT_PATH],
  ])('does not write failure state without the exclusive lock (%s)', (_surface, scriptPath) => {
    const cwd = makeRepoLocalTempDir();
    const stateDir = join(cwd, '.omc', 'state');
    const errorPath = join(stateDir, 'last-tool-error.json');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(`${errorPath}.lock`, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));

    const result = runHook({
      tool_name: 'Bash',
      tool_input: { command: 'false' },
      error: 'exit code 1',
      cwd,
    }, undefined, scriptPath);

    expect(result.continue).toBe(true);
    expect(existsSync(errorPath)).toBe(false);
    expect(existsSync(`${errorPath}.lock`)).toBe(true);
  });

  it.skipIf(process.platform !== 'linux')('keeps failure guidance within budget for contended Windows locks', () => {
    for (const [surface, scriptPath] of [['plugin script', SCRIPT_PATH], ['installer template', TEMPLATE_SCRIPT_PATH]]) {
      const cwd = makeRepoLocalTempDir();
      const sessionId = `windows-contention-${surface.replaceAll(' ', '-')}`;
      const stateRoot = join(cwd, '.omc', 'state');
      const sessionStateDir = join(stateRoot, 'sessions', sessionId);
      mkdirSync(sessionStateDir, { recursive: true });
      const statePath = join(sessionStateDir, 'last-tool-error-state.json');
      const lockPath = `${statePath}.lock`;
      const databasePath = join(stateRoot, '.state-mutation-locks.db');
      const probeDirectory = join(cwd, 'fake-bin');
      const probeCountPath = join(probeDirectory, 'calls');
      const slowProbeMarkerPath = join(probeDirectory, 'slow-probe-started');
      mkdirSync(probeDirectory);
      const processStart = 'ticks:638933184000000001';
      const nonce = '123e4567-e89b-12d3-a456-426614174000';
      const setupScript = `
        import Database from 'better-sqlite3';
        import { writeFileSync } from 'node:fs';
        import { resolve } from 'node:path';
        const lockPath = process.argv[1];
        const databasePath = process.argv[2];
        const ownerPid = Number(process.argv[3]);
        const processStart = process.argv[4];
        const nonce = process.argv[5];
        const createdAt = new Date().toISOString();
        const database = new Database(databasePath);
        database.pragma('journal_mode = WAL');
        database.exec('CREATE TABLE IF NOT EXISTS state_mutation_locks (lock_key TEXT PRIMARY KEY, version INTEGER NOT NULL, pid INTEGER NOT NULL, process_start TEXT NOT NULL, created_at TEXT NOT NULL, nonce TEXT NOT NULL)');
        database.prepare('INSERT OR REPLACE INTO state_mutation_locks (lock_key, version, pid, process_start, created_at, nonce) VALUES (?, 1, ?, ?, ?, ?)')
          .run(resolve(lockPath), ownerPid, processStart, createdAt, nonce);
        writeFileSync(lockPath, JSON.stringify({ version: 1, pid: ownerPid, processStart, createdAt, nonce }));
        database.close();
      `;
      execFileSync(NODE, [
        '--input-type=module', '-e', setupScript, lockPath, databasePath, String(process.pid), processStart, nonce,
      ], { encoding: 'utf8', timeout: 10000 });

      const powershellPath = join(probeDirectory, 'powershell');
      writeFileSync(powershellPath, `#!/bin/sh
printf x >> '${probeCountPath}'
if [ ! -f '${slowProbeMarkerPath}' ]; then
  : > '${slowProbeMarkerPath}'
  printf '638933184000000001\\n'
else
  /usr/bin/sleep 3
  printf '638933184000000001\\n'
fi
`);
      chmodSync(powershellPath, 0o755);

      const startedAt = Date.now();
      const raw = execFileSync(NODE, [
        '--input-type=module', '-e', WINDOWS_SIMULATION, join(REPO_ROOT, 'package.json'), scriptPath,
      ], {
        cwd,
        input: JSON.stringify({
          tool_name: 'Bash',
          tool_input: { command: 'false' },
          error: 'exit code 1',
          cwd,
          session_id: sessionId,
        }),
        encoding: 'utf8',
        env: {
          ...process.env,
          CLAUDE_PLUGIN_ROOT: REPO_ROOT,
          NODE_ENV: 'test',
          OMC_STATE_DIR: '',
          OMC_TEST_FLOCK_AVAILABLE: '',
          OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE: '',
          PATH: `${probeDirectory}${delimiter}${process.env.PATH ?? ''}`,
        },
        timeout: 2500,
      }).trim();
      const elapsedMs = Date.now() - startedAt;
      const result = JSON.parse(raw) as {
        continue: boolean;
        hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
      };

      expect(result.continue).toBe(true);
      expect(result.hookSpecificOutput?.hookEventName).toBe('PostToolUseFailure');
      expect(result.hookSpecificOutput?.additionalContext).toContain('Tool "Bash" failed.');
      expect(existsSync(statePath)).toBe(false);
      expect(readFileSync(probeCountPath, 'utf8')).toHaveLength(2);
      expect(elapsedMs).toBeLessThan(2200);
    }
  }, 15000);

  it.skipIf(process.platform !== 'linux')('keeps failure guidance within budget during SQLite writer contention', async () => {
    const cwd = makeRepoLocalTempDir();
    const sessionId = 'windows-contention-sqlite';
    const stateRoot = join(cwd, '.omc', 'state');
    const sessionStateDir = join(stateRoot, 'sessions', sessionId);
    mkdirSync(sessionStateDir, { recursive: true });
    const statePath = join(sessionStateDir, 'last-tool-error-state.json');
    const databasePath = join(stateRoot, '.state-mutation-locks.db');
    const createDatabaseScript = `
      import Database from 'better-sqlite3';
      const database = new Database(process.argv[1]);
      database.pragma('journal_mode = WAL');
      database.exec('CREATE TABLE IF NOT EXISTS state_mutation_locks (lock_key TEXT PRIMARY KEY, version INTEGER NOT NULL, pid INTEGER NOT NULL, process_start TEXT NOT NULL, created_at TEXT NOT NULL, nonce TEXT NOT NULL)');
      database.close();
    `;
    execFileSync(NODE, ['--input-type=module', '-e', createDatabaseScript, databasePath], {
      encoding: 'utf8',
      timeout: 10000,
    });

    const holderScript = `
      import Database from 'better-sqlite3';
      const database = new Database(process.argv[1]);
      database.pragma('journal_mode = WAL');
      database.exec('BEGIN IMMEDIATE');
      process.stdout.write('lock-acquired\\n');
      process.stdin.resume();
      process.stdin.once('end', () => {
        database.exec('ROLLBACK');
        database.close();
      });
    `;
    const holder = spawn(NODE, ['--input-type=module', '-e', holderScript, databasePath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const holderExit = new Promise<void>((resolve) => holder.once('exit', () => resolve()));

    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('SQLite writer did not acquire its lock')), 5000);
        holder.once('error', (error) => {
          clearTimeout(timeout);
          reject(error);
        });
        holder.stdout.on('data', (data) => {
          if (String(data).includes('lock-acquired')) {
            clearTimeout(timeout);
            resolve();
          }
        });
      });

      const startedAt = Date.now();
      const raw = execFileSync(NODE, [
        '--input-type=module', '-e', WINDOWS_SIMULATION, join(REPO_ROOT, 'package.json'), SCRIPT_PATH,
      ], {
        cwd,
        input: JSON.stringify({
          tool_name: 'Bash',
          tool_input: { command: 'false' },
          error: 'exit code 1',
          cwd,
          session_id: sessionId,
        }),
        encoding: 'utf8',
        env: {
          ...process.env,
          CLAUDE_PLUGIN_ROOT: REPO_ROOT,
          NODE_ENV: 'test',
          OMC_STATE_DIR: '',
          OMC_TEST_FLOCK_AVAILABLE: '',
          OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE: '',
        },
        timeout: 2500,
      }).trim();
      const elapsedMs = Date.now() - startedAt;
      const result = JSON.parse(raw) as {
        continue: boolean;
        hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
      };

      expect(result.continue).toBe(true);
      expect(result.hookSpecificOutput?.hookEventName).toBe('PostToolUseFailure');
      expect(result.hookSpecificOutput?.additionalContext).toContain('Tool "Bash" failed.');
      expect(existsSync(statePath)).toBe(false);
      expect(elapsedMs).toBeLessThan(2200);
    } finally {
      holder.stdin.end();
      await holderExit;
    }
  }, 15000);

  it('suppresses broad AGENTS scan permission-denied noise for Bash', () => {
    const cwd = makeRepoLocalTempDir();
    const errorPath = join(cwd, '.omc', 'state', 'last-tool-error.json');

    const result = runHook({
      tool_name: 'Bash',
      tool_input: {
        command: 'pwd && find .. -name AGENTS.md -print',
      },
      error: [
        'find: ../systemd-private-123: Permission denied',
        'find: ../snap-private-tmp: Permission denied',
        'Command failed with exit code 1:',
      ].join('\n'),
      cwd,
    });

    expect(result).toEqual({ continue: true, suppressOutput: true });
    expect(existsSync(errorPath)).toBe(false);
  });

  it('does not suppress Bash permission-denied errors with actionable non-scan content', () => {
    const cwd = makeRepoLocalTempDir();
    const errorPath = join(cwd, '.omc', 'state', 'last-tool-error.json');

    const result = runHook({
      tool_name: 'Bash',
      tool_input: {
        command: 'find .. -name AGENTS.md -print',
      },
      error: [
        'find: ../systemd-private-123: Permission denied',
        'fatal: not a git repository (or any of the parent directories): .git',
      ].join('\n'),
      cwd,
    });

    expect(result.continue).toBe(true);
    expect(result.suppressOutput).not.toBe(true);
    expect(existsSync(errorPath)).toBe(true);
  });

  it('writes to session-scoped path when session_id is provided in payload', () => {
    const cwd = makeRepoLocalTempDir();
    const sessionId = 'abc';
    const sessionPath = join(cwd, '.omc', 'state', 'sessions', sessionId, 'last-tool-error-state.json');
    const legacyPath = join(cwd, '.omc', 'state', 'last-tool-error.json');

    const result = runHook({
      tool_name: 'Bash',
      tool_input: { command: 'false' },
      error: 'exit code 1',
      cwd,
      session_id: sessionId,
    });

    expect(result.continue).toBe(true);
    expect(result.hookSpecificOutput?.hookEventName).toBe('PostToolUseFailure');
    expect(existsSync(sessionPath)).toBe(true);
    expect(existsSync(legacyPath)).toBe(false);

    const state = JSON.parse(readFileSync(sessionPath, 'utf-8')) as {
      tool_name: string;
      error: string;
      retry_count: number;
    };
    expect(state.tool_name).toBe('Bash');
    expect(state.retry_count).toBe(1);
  });

  it('writes to legacy path when no session_id is present (back-compat)', () => {
    const cwd = makeRepoLocalTempDir();
    const legacyPath = join(cwd, '.omc', 'state', 'last-tool-error.json');

    const result = runHook({
      tool_name: 'Bash',
      tool_input: { command: 'false' },
      error: 'exit code 1',
      cwd,
      // no session_id
    });

    expect(result.continue).toBe(true);
    expect(existsSync(legacyPath)).toBe(true);
    // session subdir should NOT be created
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions'))).toBe(false);
  });

  it('uses OMC_SESSION_ID env var as fallback when payload has no session_id', () => {
    const cwd = makeRepoLocalTempDir();
    const sessionId = 'env-session-1';
    const sessionPath = join(cwd, '.omc', 'state', 'sessions', sessionId, 'last-tool-error-state.json');
    const legacyPath = join(cwd, '.omc', 'state', 'last-tool-error.json');

    runHook(
      {
        tool_name: 'Bash',
        tool_input: { command: 'false' },
        error: 'exit code 1',
        cwd,
        // no session_id in payload
      },
      { OMC_SESSION_ID: sessionId },
    );

    expect(existsSync(sessionPath)).toBe(true);
    expect(existsSync(legacyPath)).toBe(false);
  });

  it('payload session_id takes priority over OMC_SESSION_ID env var', () => {
    const cwd = makeRepoLocalTempDir();
    const payloadSessionId = 'payload-session';
    const envSessionId = 'env-session';
    const payloadPath = join(cwd, '.omc', 'state', 'sessions', payloadSessionId, 'last-tool-error-state.json');
    const envPath = join(cwd, '.omc', 'state', 'sessions', envSessionId, 'last-tool-error-state.json');

    runHook(
      {
        tool_name: 'Bash',
        tool_input: { command: 'false' },
        error: 'exit code 1',
        cwd,
        session_id: payloadSessionId,
      },
      { OMC_SESSION_ID: envSessionId },
    );

    expect(existsSync(payloadPath)).toBe(true);
    expect(existsSync(envPath)).toBe(false);
  });

  it('two consecutive invocations with different session_ids write to isolated files', () => {
    const cwd = makeRepoLocalTempDir();
    const sessionA = 'session-alpha';
    const sessionB = 'session-beta';
    const pathA = join(cwd, '.omc', 'state', 'sessions', sessionA, 'last-tool-error-state.json');
    const pathB = join(cwd, '.omc', 'state', 'sessions', sessionB, 'last-tool-error-state.json');

    // First invocation
    runHook({
      tool_name: 'Edit',
      tool_input: { file_path: '/tmp/x' },
      error: 'file not found',
      cwd,
      session_id: sessionA,
    });

    // Second invocation with different session
    runHook({
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
      error: 'command failed',
      cwd,
      session_id: sessionB,
    });

    expect(existsSync(pathA)).toBe(true);
    expect(existsSync(pathB)).toBe(true);

    const stateA = JSON.parse(readFileSync(pathA, 'utf-8')) as { tool_name: string };
    const stateB = JSON.parse(readFileSync(pathB, 'utf-8')) as { tool_name: string };

    expect(stateA.tool_name).toBe('Edit');
    expect(stateB.tool_name).toBe('Bash');

    // Files are independent — different paths, different content
    expect(pathA).not.toBe(pathB);
  });

  describe('skip guards (DISABLE_OMC / OMC_SKIP_HOOKS)', () => {
    const FAILING_INPUT = {
      tool_name: 'Bash',
      tool_input: { command: 'false' },
      error: 'exit code 1',
    };

    function expectSkipped(cwd: string, extraEnv: Record<string, string>) {
      const result = runHook({ ...FAILING_INPUT, cwd }, extraEnv);
      // Skipped hooks emit a bare continue with no guidance injected.
      expect(result).toEqual({ continue: true });
      // No state directory/file is created when the hook no-ops.
      expect(existsSync(join(cwd, '.omc', 'state'))).toBe(false);
    }

    it('no-ops when DISABLE_OMC=1', () => {
      expectSkipped(makeRepoLocalTempDir(), { DISABLE_OMC: '1', OMC_SKIP_HOOKS: '' });
    });

    it('no-ops when DISABLE_OMC=true', () => {
      expectSkipped(makeRepoLocalTempDir(), { DISABLE_OMC: 'true', OMC_SKIP_HOOKS: '' });
    });

    it('no-ops when OMC_SKIP_HOOKS contains post-tool-use-failure', () => {
      expectSkipped(makeRepoLocalTempDir(), {
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: 'post-tool-use-failure',
      });
    });

    it('no-ops when OMC_SKIP_HOOKS contains the post-tool-use compat token', () => {
      expectSkipped(makeRepoLocalTempDir(), {
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: 'post-tool-use',
      });
    });

    it('honors whitespace and commas in OMC_SKIP_HOOKS', () => {
      expectSkipped(makeRepoLocalTempDir(), {
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: ' keyword-detector , post-tool-use-failure ',
      });
    });

    it('injects guidance normally when skip vars are empty', () => {
      const cwd = makeRepoLocalTempDir();
      const legacyPath = join(cwd, '.omc', 'state', 'last-tool-error.json');

      const result = runHook({ ...FAILING_INPUT, cwd }, { DISABLE_OMC: '', OMC_SKIP_HOOKS: '' });

      expect(result.continue).toBe(true);
      expect(result.hookSpecificOutput?.hookEventName).toBe('PostToolUseFailure');
      expect(result.hookSpecificOutput?.additionalContext).toContain('Tool "Bash" failed.');
      expect(existsSync(legacyPath)).toBe(true);
    });

    it('processes normally when DISABLE_OMC=false', () => {
      const cwd = makeRepoLocalTempDir();

      const result = runHook({ ...FAILING_INPUT, cwd }, { DISABLE_OMC: 'false', OMC_SKIP_HOOKS: '' });

      expect(result.hookSpecificOutput?.hookEventName).toBe('PostToolUseFailure');
    });

    it('does not skip for an unrelated OMC_SKIP_HOOKS token', () => {
      const cwd = makeRepoLocalTempDir();

      const result = runHook(
        { ...FAILING_INPUT, cwd },
        { DISABLE_OMC: '', OMC_SKIP_HOOKS: 'keyword-detector' },
      );

      expect(result.hookSpecificOutput?.hookEventName).toBe('PostToolUseFailure');
    });
  });

  describe('blocked WebFetch page recovery hint (OMC_PAGE_RECOVERY)', () => {
    it('adds the recovery hint for a blocked WebFetch error with the switch on', () => {
      const cwd = makeRepoLocalTempDir();

      const result = runHook(
        {
          tool_name: 'WebFetch',
          tool_input: { url: 'https://example.com/a' },
          error: 'Request failed with status code 429',
          cwd,
        },
        { OMC_PAGE_RECOVERY: '1' },
      );

      const context = result.hookSpecificOutput?.additionalContext ?? '';
      expect(context).toContain('blocked-page-recovery/SKILL.md');
      expect(context).toContain('example.com');
      expect(context).not.toContain('${CLAUDE_PLUGIN_ROOT}');
      const skill = /Read (\S+SKILL\.md)/.exec(context)?.[1];
      const recover = /node "([^"]+recover-page\.mjs)"/.exec(context)?.[1];
      expect(skill && isAbsolute(skill) && existsSync(skill)).toBe(true);
      expect(recover && isAbsolute(recover) && existsSync(recover)).toBe(true);
    });

    it('keeps only the generic guidance for a DNS failure', () => {
      const cwd = makeRepoLocalTempDir();

      const result = runHook(
        {
          tool_name: 'WebFetch',
          tool_input: { url: 'https://example.com/a' },
          error: 'getaddrinfo ENOTFOUND example.com',
          cwd,
        },
        { OMC_PAGE_RECOVERY: '1' },
      );

      const context = result.hookSpecificOutput?.additionalContext ?? '';
      expect(context).toContain('Tool "WebFetch" failed.');
      expect(context).not.toContain('blocked-page-recovery');
    });

    it('adds no hint without the switch', () => {
      const cwd = makeRepoLocalTempDir();

      const result = runHook({
        tool_name: 'WebFetch',
        tool_input: { url: 'https://example.com/a' },
        error: 'Request failed with status code 429',
        cwd,
      });

      expect(result.hookSpecificOutput?.additionalContext ?? '').not.toContain('blocked-page-recovery');
    });
  });
});

describe.each([
  ['plugin script', SCRIPT_PATH],
  ['installer template', TEMPLATE_SCRIPT_PATH],
])('failure series contract (%s)', (_surface, scriptPath) => {
  const seriesDirs: string[] = [];
  // The series is on by default: an empty value is not '0'.
  const SERIES_ENV = { OMC_JEV_FAILURE_SERIES: '' };
  const FIVE_MINUTES_MS = 5 * 60 * 1000;

  afterEach(() => {
    while (seriesDirs.length > 0) {
      rmSync(seriesDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeSeriesCwd(): string {
    mkdirSync(TEST_TMP_ROOT, { recursive: true });
    const cwd = mkdtempSync(join(TEST_TMP_ROOT, 'series-'));
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
    seriesDirs.push(cwd);
    return cwd;
  }

  function bashFailure(cwd: string, sessionId: string, command: string, error: string) {
    return { tool_name: 'Bash', tool_input: { command }, error, cwd, session_id: sessionId };
  }

  function seriesStatePath(cwd: string, sessionId: string): string {
    return join(cwd, '.omc', 'state', 'sessions', sessionId, 'last-tool-error-state.json');
  }

  function readSeriesState(cwd: string, sessionId: string): Record<string, any> {
    return JSON.parse(readFileSync(seriesStatePath(cwd, sessionId), 'utf8'));
  }

  // A version 2 state of one series whose last failure was `ageMs` ago. No package key: the time gap decides.
  function seedSeries(cwd: string, sessionId: string, command: string, error: string, ageMs: number, retryCount: number) {
    const at = Date.now() - ageMs;
    mkdirSync(join(cwd, '.omc', 'state', 'sessions', sessionId), { recursive: true });
    writeFileSync(seriesStatePath(cwd, sessionId), JSON.stringify({
      version: 2,
      tool_name: 'Bash',
      error: 'Tool execution failed (details omitted for privacy).',
      timestamp: new Date(at).toISOString(),
      retry_count: retryCount,
      error_key: errorSeriesKey('Bash', { command }, error).key,
      package_key: null,
      package_ts: at,
      nudge_sent: 0,
      end_sent: 0,
    }));
  }

  // The package gap is 2 s: a repeat within it is the same attempt, so repeated runs wait past it.
  const pausePastPackageGap = () => new Promise((resolve) => globalThis.setTimeout(resolve, 2100));

  it('counts the same error five minutes apart as a series of 2', () => {
    const cwd = makeSeriesCwd();
    seedSeries(cwd, 'five-min', 'npm test', 'same failure', FIVE_MINUTES_MS, 1);

    const result = runHook(bashFailure(cwd, 'five-min', 'npm test', 'same failure'), SERIES_ENV, scriptPath);

    expect(readSeriesState(cwd, 'five-min')).toMatchObject({ retry_count: 2 });
    expect(result.hookSpecificOutput?.additionalContext).toContain('Tool "Bash" failed.');
  });

  it('starts a new series after 31 minutes', () => {
    const cwd = makeSeriesCwd();
    seedSeries(cwd, 'thirty-one', 'npm test', 'same failure', 31 * 60 * 1000, 3);

    runHook(bashFailure(cwd, 'thirty-one', 'npm test', 'same failure'), SERIES_ENV, scriptPath);

    expect(readSeriesState(cwd, 'thirty-one')).toMatchObject({ retry_count: 1 });
  });

  it('keeps two different Bash errors of one command in two series', () => {
    const cwd = makeSeriesCwd();
    const command = 'npm test';
    runHook(bashFailure(cwd, 'two-errors', command, 'first failure'), SERIES_ENV, scriptPath);
    const second = runHook(bashFailure(cwd, 'two-errors', command, 'second failure'), SERIES_ENV, scriptPath);

    const state = readSeriesState(cwd, 'two-errors');
    expect(state).toMatchObject({
      retry_count: 1,
      error_key: errorSeriesKey('Bash', { command }, 'second failure').key,
    });
    expect(state.series).toEqual([
      expect.objectContaining({ retry_count: 1, error_key: errorSeriesKey('Bash', { command }, 'first failure').key }),
    ]);
    expect(second.hookSpecificOutput?.additionalContext).toContain('Tool "Bash" failed.');
  });

  it('counts two alternating series each to its own threshold', async () => {
    const cwd = makeSeriesCwd();
    const sessionId = 'alternating';
    const a = ['cat a.txt', 'Error: ENOENT a.txt'];
    const b = ['cat b.txt', 'Error: EACCES b.txt'];
    const outputs: string[] = [];
    for (let i = 0; i < 6; i++) {
      if (i > 0) await pausePastPackageGap();
      const [command, error] = i % 2 === 0 ? a : b;
      const result = runHook(bashFailure(cwd, sessionId, command, error), SERIES_ENV, scriptPath);
      outputs.push(result.hookSpecificOutput?.additionalContext ?? '');
    }

    expect(outputs[3]).toContain('Tool "Bash" failed.');
    expect(outputs[4]).toContain('[OMC FAILURE SERIES] Tool "Bash"');
    expect(outputs[5]).toContain('[OMC FAILURE SERIES] Tool "Bash"');
    const state = readSeriesState(cwd, sessionId);
    expect(state).toMatchObject({ retry_count: 3, error_key: errorSeriesKey('Bash', { command: b[0] }, b[1]).key });
    expect(state.series).toEqual([
      expect.objectContaining({ retry_count: 3, error_key: errorSeriesKey('Bash', { command: a[0] }, a[1]).key }),
    ]);
  }, 40_000);

  it('adds the nudge at the third repeat and the final state at the fourth', async () => {
    const cwd = makeSeriesCwd();
    const outputs: string[] = [];
    for (let i = 0; i < 4; i++) {
      if (i > 0) await pausePastPackageGap();
      const result = runHook(bashFailure(cwd, 'hint-steps', 'npm test', 'same failure'), SERIES_ENV, scriptPath);
      outputs.push(result.hookSpecificOutput?.additionalContext ?? '');
    }

    expect(outputs[0]).toContain('Tool "Bash" failed.');
    expect(outputs[1]).toContain('Tool "Bash" failed.');
    expect(outputs[2]).toContain('[OMC FAILURE SERIES] Tool "Bash"');
    expect(outputs[3]).toContain('[OMC FAILURE SERIES: FINAL] Tool "Bash"');
    expect(readSeriesState(cwd, 'hint-steps')).toMatchObject({ retry_count: 4, nudge_sent: 1, end_sent: 1 });
  }, 40_000);

  it('counts nothing with OMC_JEV_FAILURE_SERIES=0 and keeps the base guidance', () => {
    const cwd = makeSeriesCwd();
    seedSeries(cwd, 'switch-off', 'npm test', 'same failure', FIVE_MINUTES_MS, 3);

    const result = runHook(
      bashFailure(cwd, 'switch-off', 'npm test', 'same failure'),
      { OMC_JEV_FAILURE_SERIES: '0' },
      scriptPath,
    );

    expect(result.hookSpecificOutput?.additionalContext).toContain('Tool "Bash" failed.');
    expect(readSeriesState(cwd, 'switch-off')).toMatchObject({ retry_count: 1 });
    expect(readSeriesState(cwd, 'switch-off')).not.toHaveProperty('version');
  });
});

describe('standalone hook lib list for the failure series', () => {
  it('lists every lib module the template imports and the modules the series module needs', () => {
    const template = readFileSync(join(REPO_ROOT, 'templates', 'hooks', 'post-tool-use-failure.mjs'), 'utf8');
    const templateLibs = [
      ...template.matchAll(/'lib',\s*'([^']+)'/g),
      ...template.matchAll(/'\.\/lib\/([^']+)'/g),
    ].map((m) => m[1]);
    expect(templateLibs.length).toBeGreaterThan(0);

    // The relative imports of the series module, followed transitively. state-lock.mjs is provisioned as a bridge.
    const seriesClosure = new Set<string>();
    const queue = ['failure-series-state.mjs'];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seriesClosure.has(file) || file === 'state-lock.mjs') continue;
      seriesClosure.add(file);
      const source = readFileSync(join(REPO_ROOT, 'scripts', 'lib', file), 'utf8');
      for (const m of source.matchAll(/from '\.\/([^']+)'/g)) queue.push(m[1]);
    }

    const listed = new Set<string>(STANDALONE_HOOK_LIB_FILES);
    for (const file of [...templateLibs, ...seriesClosure]) {
      expect(listed.has(file), file).toBe(true);
    }
    expect(listed.has('jev-failure-series.mjs')).toBe(true);
    expect(listed.has('jev-failure-signature.mjs')).toBe(true);
  });
});
