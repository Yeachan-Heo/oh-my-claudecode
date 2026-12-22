// Behaviour of scripts/hook-probe.mjs: it runs one hook command with a sample event on stdin and reports the exit class, the
// JSON answer, the timeout and warnings. Each hook is a small node script in a temp directory, run as a child process.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const PROBE = join(REPO, 'scripts', 'hook-probe.mjs');

interface ProbeReport {
  exitCode: number | null;
  class: 'allow' | 'block' | 'non_blocking_error';
  timedOut: boolean;
  signal: string | null;
  durationMs: number;
  stdout: string;
  stderr: string;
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

  it('kills a hook that runs past --timeout and reports timedOut inside the limit', () => {
    const cmd = hook('sleep.mjs', 'setTimeout(() => {}, 5000);\n');
    const started = Date.now();
    const report = probe([...PRE_TOOL_BASH, '--timeout', '1', '--', ...cmd]);
    expect(report.timedOut).toBe(true);
    expect(report.durationMs).toBeLessThan(3000);
    expect(Date.now() - started).toBeLessThan(3000);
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
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 5000);\n`,
    );
    const report = runProbeAsWindows([...PRE_TOOL_BASH, '--timeout', '1', '--', ...cmd], systemRoot);
    expect(report.timedOut).toBe(true);
    expect(readFileSync(log, 'utf8').trim()).toBe(`/PID ${readFileSync(pidFile, 'utf8')} /T /F`);
  });

  it.skipIf(process.platform === 'win32')('still kills the hook directly when taskkill fails', () => {
    const systemRoot = join(dir, 'SystemRoot');
    fakeTaskkill(systemRoot, join(dir, 'taskkill.log'), 1);
    const cmd = hook('win-fail-sleep.mjs', 'setTimeout(() => {}, 5000);\n');
    const report = runProbeAsWindows([...PRE_TOOL_BASH, '--timeout', '1', '--', ...cmd], systemRoot);
    expect(report.timedOut).toBe(true);
    expect(report.signal).toBe('SIGKILL');
  });
});
