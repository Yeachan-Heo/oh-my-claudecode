// Behaviour of scripts/hook-probe.mjs: it runs one hook command with a sample event on stdin and reports the exit class, the
// JSON answer, the timeout and warnings. Each hook is a small node script in a temp directory, run as a child process.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const PROBE = join(REPO, 'scripts', 'hook-probe.mjs');

interface ProbeReport {
  exitCode: number | null;
  class: 'allow' | 'block' | 'non_blocking_error';
  timedOut: boolean;
  signal: string | null;
  spawnError: string | null;
  durationMs: number;
  stdout: string;
  stdoutTruncated: boolean;
  stderr: string;
  stderrTruncated: boolean;
  stdoutJson: boolean;
  recognizedFields: string[];
  warnings: string[];
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hook-probe-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Writes a hook script and returns the argv that runs it with node (the part after the probe's `--`). */
function hook(name: string, body: string): string[] {
  const file = join(dir, name);
  writeFileSync(file, body);
  return [process.execPath, file];
}

function runProbe(args: string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [PROBE, ...args], { encoding: 'utf8', timeout: 30000 });
}

/**
 * Runs the probe as if on Windows: a preload sets process.platform before the probe starts, so the probe takes its Windows
 * kill path. SystemRoot points at a fake System32 whose taskkill.exe is a shell stub.
 */
function runProbeAsWindows(args: string[], systemRoot: string): ProbeReport {
  const preload = join(dir, 'fake-win32.mjs');
  writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });\n");
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, PROBE, ...args], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, SystemRoot: systemRoot },
  });
  return JSON.parse(result.stdout) as ProbeReport;
}

/** A fake taskkill.exe under SystemRoot/System32: it logs its arguments to `log` and ends the pid it is given, unless exitCode is set. */
function fakeTaskkill(systemRoot: string, log: string, exitCode?: number): void {
  mkdirSync(join(systemRoot, 'System32'), { recursive: true });
  const body = exitCode === undefined
    ? `#!/bin/sh\necho "$@" > "${log}"\nkill -KILL "$2"\n`
    : `#!/bin/sh\necho "$@" > "${log}"\nexit ${exitCode}\n`;
  writeFileSync(join(systemRoot, 'System32', 'taskkill.exe'), body, { mode: 0o755 });
}

/** The probe's JSON report for a run; throws when stdout is not JSON, which fails the test with the stdout in the error. */
function probe(args: string[]): ProbeReport {
  return JSON.parse(runProbe(args).stdout) as ProbeReport;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Whether a pid still runs; a killed process that waits as a zombie for its parent to reap it has ended. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch (error) {
    // No /proc outside Linux: the kill probe above already showed that the process exists.
    if (process.platform !== 'linux') return true;
    // On Linux a missing entry means the process was reaped after the kill probe. Any other read error proves nothing about the process.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return false;
    throw error;
  }
}

/** A process seen dead once is dead: a second look can race with its parent reaping it, and would call it alive. */
async function waitUntilDead(pid: number): Promise<boolean> {
  const deadline = Date.now() + 5000;
  while (isAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await sleep(20);
  }
  return true;
}

/** Reads the pids a hook wrote to `file`, retrying while the hook is still writing it. */
async function waitForPids(file: string): Promise<{ hook: number; child: number }> {
  const deadline = Date.now() + 20000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as { hook: number; child: number };
    } catch (error) {
      lastError = error;
      await sleep(50);
    }
  }
  throw lastError;
}

const PRE_TOOL_BASH = ['--event', 'PreToolUse', '--tool', 'Bash', '--input', '{"command":"rm -rf /"}'];

describe('hook-probe: exit codes map to a class', () => {
  it('reports exit 2 as block and keeps the stderr reason', () => {
    const cmd = hook('block.mjs', "process.stderr.write('use Read instead of cat'); process.exitCode = 2;\n");
    const report = probe([...PRE_TOOL_BASH, '--', ...cmd]);
    expect(report.exitCode).toBe(2);
    expect(report.class).toBe('block');
    expect(report.stderr).toContain('use Read instead of cat');
  });

  it('reports exit 0 with a deny answer as allow and lists the recognized permissionDecision field', () => {
    const cmd = hook(
      'deny.mjs',
      "process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny' } })); process.exitCode = 0;\n",
    );
    const report = probe([...PRE_TOOL_BASH, '--', ...cmd]);
    expect(report.exitCode).toBe(0);
    expect(report.class).toBe('allow');
    expect(report.stdoutJson).toBe(true);
    expect(report.recognizedFields).toContain('permissionDecision');
  });

  it('warns when exit 2 is paired with JSON on stdout, because the host ignores that JSON', () => {
    const cmd = hook(
      'block-json.mjs',
      "process.stdout.write(JSON.stringify({ decision: 'block' })); process.stderr.write('no'); process.exitCode = 2;\n",
    );
    const report = probe([...PRE_TOOL_BASH, '--', ...cmd]);
    expect(report.class).toBe('block');
    expect(report.warnings.join('\n')).toMatch(/exit 2.*JSON/);
  });

  it('warns when exit 0 prints text that is not JSON', () => {
    const cmd = hook('text.mjs', "process.stdout.write('hello'); process.exitCode = 0;\n");
    const report = probe([...PRE_TOOL_BASH, '--', ...cmd]);
    expect(report.class).toBe('allow');
    expect(report.stdoutJson).toBe(false);
    expect(report.warnings.join('\n')).toMatch(/not JSON/);
  });

  it('warns that exit 2 blocks only on events that can block', () => {
    const cmd = hook('block-event.mjs', "process.stderr.write('no'); process.exitCode = 2;\n");
    const report = probe([...PRE_TOOL_BASH, '--', ...cmd]);
    expect(report.class).toBe('block');
    expect(report.warnings.join('\n')).toMatch(/exit 2.*events that can block/);
  });

  it('recognizes the PermissionRequest decision object and does not warn about it', () => {
    const cmd = hook(
      'permission.mjs',
      "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny' } } })); process.exitCode = 0;\n",
    );
    const report = probe(['--event', 'PermissionRequest', '--tool', 'Bash', '--input', '{"command":"rm -rf /"}', '--', ...cmd]);
    expect(report.recognizedFields).toContain('decision');
    expect(report.warnings.join('\n')).not.toMatch(/hookSpecificOutput field decision/);
  });

  it.each(['watchPaths', 'sessionTitle', 'retry', 'initialUserMessage', 'updatedMCPToolOutput'])(
    'recognizes the host hookSpecificOutput field %s and does not warn about it',
    (field) => {
      const cmd = hook('field.mjs', `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', ${field}: 'x' } })); process.exitCode = 0;\n`);
      const report = probe(['--event', 'SessionStart', '--', ...cmd]);
      expect(report.recognizedFields).toContain(field);
      expect(report.warnings.join('\n')).not.toMatch(new RegExp(`hookSpecificOutput field ${field}`));
    },
  );

  it('does not claim the host ignores a field the probe merely does not know', () => {
    const cmd = hook('unknown-field.mjs', "process.stdout.write(JSON.stringify({ bogusField: 1 })); process.exitCode = 0;\n");
    const report = probe([...PRE_TOOL_BASH, '--', ...cmd]);
    const warnings = report.warnings.join('\n');
    expect(warnings).toMatch(/bogusField.*not in the probe's known list/);
    expect(warnings).not.toMatch(/host ignores/);
  });

  it('reports another non-zero exit as non_blocking_error', () => {
    const cmd = hook('fail.mjs', "process.stderr.write('oops'); process.exitCode = 1;\n");
    const report = probe([...PRE_TOOL_BASH, '--', ...cmd]);
    expect(report.exitCode).toBe(1);
    expect(report.class).toBe('non_blocking_error');
  });
});

describe('hook-probe: the event, the timeout and usage errors', () => {
  it('runs when it is started through a symlink', () => {
    const link = join(dir, 'hook-probe-link.mjs');
    symlinkSync(PROBE, link);
    const cmd = hook('ok-link.mjs', 'process.exitCode = 0;\n');
    const result = spawnSync(process.execPath, [link, ...PRE_TOOL_BASH, '--', ...cmd], { encoding: 'utf8', timeout: 30000 });
    expect(JSON.parse(result.stdout).class).toBe('allow');
  });

  it('sends the sample event on stdin and the hook sees the tool name', () => {
    const cmd = hook(
      'echo.mjs',
      "let raw = ''; process.stdin.on('data', (chunk) => { raw += chunk; }); process.stdin.on('end', () => { process.stdout.write(JSON.parse(raw).tool_name); });\n",
    );
    const report = probe([...PRE_TOOL_BASH, '--', ...cmd]);
    expect(report.stdout).toContain('Bash');
  });

  it('kills a hook that runs past --timeout and reports timedOut long before the hook would end', () => {
    const cmd = hook('sleep.mjs', 'setTimeout(() => {}, 60000);\n');
    const started = Date.now();
    const report = probe([...PRE_TOOL_BASH, '--timeout', '1', '--', ...cmd]);
    expect(report.timedOut).toBe(true);
    expect(report.durationMs).toBeLessThan(10000);
    expect(Date.now() - started).toBeLessThan(20000);
  });

  it('settles when the hook exits but a child it spawned keeps the output pipes open', () => {
    const cmd = hook(
      'leak.mjs',
      [
        "import { spawn } from 'node:child_process';",
        "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit' });",
        'child.unref();',
        "process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow' } }));",
      ].join('\n'),
    );
    const report = probe([...PRE_TOOL_BASH, '--timeout', '10', '--', ...cmd]);
    expect(report.timedOut).toBe(false);
    expect(report.class).toBe('allow');
    expect(report.stdoutJson).toBe(true);
    expect(report.durationMs).toBeLessThan(5000);
  });

  it('refuses a call without --event or with input that is not JSON', () => {
    const cmd = hook('ok.mjs', 'process.exitCode = 0;\n');
    expect(runProbe(['--', ...cmd]).status).toBe(2);
    expect(runProbe(['--event', 'PreToolUse', '--tool', 'Bash', '--input', '{not json', '--', ...cmd]).status).toBe(2);
  });

  it('refuses a --timeout above 2147483 seconds as a usage error', () => {
    const cmd = hook('ok-long.mjs', 'process.exitCode = 0;\n');
    const result = runProbe([...PRE_TOOL_BASH, '--timeout', '3000000', '--', ...cmd]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/--timeout must be at most 2147483 seconds/);
  });

  it('accepts a --timeout of exactly 2147483 seconds', () => {
    const cmd = hook('ok-max.mjs', 'process.exitCode = 0;\n');
    const report = probe([...PRE_TOOL_BASH, '--timeout', '2147483', '--', ...cmd]);
    expect(report.class).toBe('allow');
    expect(report.timedOut).toBe(false);
  });

  it('reports a spawn that throws synchronously as spawnError in the report', () => {
    const preload = join(dir, 'spawn-throws.mjs');
    writeFileSync(
      preload,
      [
        "import { createRequire, syncBuiltinESMExports } from 'node:module';",
        "const childProcess = createRequire(import.meta.url)('node:child_process');",
        "childProcess.spawn = () => { throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' }); };",
        'syncBuiltinESMExports();',
      ].join('\n'),
    );
    const result = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(preload).href, PROBE, ...PRE_TOOL_BASH, '--', process.execPath],
      { encoding: 'utf8', timeout: 30000 },
    );
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout) as ProbeReport;
    expect(report.spawnError).toBe('spawn EINVAL');
    expect(report.class).toBe('non_blocking_error');
    expect(report.exitCode).toBeNull();
    expect(report.warnings.join('\n')).toMatch(/could not start/);
  });
});

describe('hook-probe: output and signals', () => {
  it('cuts a large stdout and stderr at 64 KiB and says so in the report', () => {
    const cmd = hook(
      'big.mjs',
      "process.stdout.write('o'.repeat(200000)); process.stderr.write('e'.repeat(200000)); process.exitCode = 0;\n",
    );
    const report = probe([...PRE_TOOL_BASH, '--', ...cmd]);
    expect(report.class).toBe('allow');
    expect(Buffer.byteLength(report.stdout)).toBe(64 * 1024);
    expect(Buffer.byteLength(report.stderr)).toBe(64 * 1024);
    expect(report.stdoutTruncated).toBe(true);
    expect(report.stderrTruncated).toBe(true);
    expect(report.warnings.join('\n')).toMatch(/stdout cut at 65536 bytes/);
    expect(report.warnings.join('\n')).toMatch(/stderr cut at 65536 bytes/);
  });

  it('does not mark a small output as cut', () => {
    const cmd = hook('small.mjs', "process.stdout.write('ok'); process.exitCode = 0;\n");
    const report = probe([...PRE_TOOL_BASH, '--', ...cmd]);
    expect(report.stdout).toBe('ok');
    expect(report.stdoutTruncated).toBe(false);
    expect(report.stderrTruncated).toBe(false);
  });

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    it.skipIf(process.platform === 'win32')(`ends the hook and its child when the probe gets ${signal}`, async () => {
      const pidFile = join(dir, `${signal}.pid`);
      const cmd = hook(
        `${signal}-sleep.mjs`,
        [
          "import { spawn } from 'node:child_process';",
          "import { writeFileSync } from 'node:fs';",
          "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });",
          `writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ hook: process.pid, child: child.pid }));`,
          'setTimeout(() => {}, 60000);',
        ].join('\n'),
      );
      const probeRun = spawn(process.execPath, [PROBE, ...PRE_TOOL_BASH, '--timeout', '60', '--', ...cmd], { stdio: 'ignore' });
      const exited = new Promise<number | null>((resolve) => probeRun.on('exit', (code) => resolve(code)));
      const pids = await waitForPids(pidFile);
      probeRun.kill(signal);
      expect(await exited).toBe(128 + osConstants.signals[signal]);
      expect(await waitUntilDead(pids.hook)).toBe(true);
      expect(await waitUntilDead(pids.child)).toBe(true);
    }, 30000);
  }
});

describe('hook-probe: the timeout on Windows', () => {
  // The stub taskkill is a POSIX shell script, so these run only where /bin/sh exists.
  it.skipIf(process.platform === 'win32')('ends the hook through taskkill /T /F for its pid', () => {
    const systemRoot = join(dir, 'SystemRoot');
    const log = join(dir, 'taskkill.log');
    const pidFile = join(dir, 'hook.pid');
    fakeTaskkill(systemRoot, log);
    const cmd = hook(
      'win-sleep.mjs',
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 60000);\n`,
    );
    const report = runProbeAsWindows([...PRE_TOOL_BASH, '--timeout', '5', '--', ...cmd], systemRoot);
    expect(report.timedOut).toBe(true);
    expect(readFileSync(log, 'utf8').trim()).toBe(`/PID ${readFileSync(pidFile, 'utf8')} /T /F`);
  }, 30000);

  it.skipIf(process.platform === 'win32')('still kills the hook directly when taskkill fails', () => {
    const systemRoot = join(dir, 'SystemRoot');
    fakeTaskkill(systemRoot, join(dir, 'taskkill.log'), 1);
    const cmd = hook('win-fail-sleep.mjs', 'setTimeout(() => {}, 60000);\n');
    const report = runProbeAsWindows([...PRE_TOOL_BASH, '--timeout', '5', '--', ...cmd], systemRoot);
    expect(report.timedOut).toBe(true);
    expect(report.signal).toBe('SIGKILL');
  }, 30000);

  it.skipIf(process.platform === 'win32')('warns that children of a hook that already exited may still run', () => {
    const systemRoot = join(dir, 'SystemRoot');
    fakeTaskkill(systemRoot, join(dir, 'taskkill.log'), 1);
    const pidFile = join(dir, 'leftover.pid');
    const cmd = hook(
      'win-leftover.mjs',
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });",
        'child.unref();',
        `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        "process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow' } }));",
      ].join('\n'),
    );
    try {
      const report = runProbeAsWindows([...PRE_TOOL_BASH, '--', ...cmd], systemRoot);
      expect(report.timedOut).toBe(false);
      expect(report.class).toBe('allow');
      expect(report.warnings.join('\n')).toMatch(/child processes may still be running/);
    } finally {
      try {
        process.kill(Number(readFileSync(pidFile, 'utf8')));
      } catch {
        // the child never started, or it is already gone
      }
    }
  }, 30000);
});
