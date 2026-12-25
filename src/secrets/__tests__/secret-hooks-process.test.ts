/**
 * The PostToolUse and the PostToolUseFailure hook run as processes with a stored secret: the value sits in the command and in the error
 * of a call, and nothing under the sandbox HOME keeps it (the state files, the shell history, the registry). The store is the only file
 * that holds the value. Each opt-in switch that writes call text gets its own case, so a sink that loses its masking fails its case.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as store from '../../../scripts/lib/secret-store.mjs';

// A made-up value that matches no credential pattern: only the stored-literal masking can hide it.
const VALUE = 'SEKRET-PROCES-5d1c0b7e';
const POST = join(import.meta.dirname, '../../../scripts/post-tool-verifier.mjs');
const FAILURE = join(import.meta.dirname, '../../../scripts/post-tool-use-failure.mjs');
const OBSERVATION = join(import.meta.dirname, '../../../scripts/observation-capture.mjs');
const IS_WINDOWS = process.platform === 'win32';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'secret-hooks-process-'));
  store.setSecret(join(home, 'omc', 'secrets'), { name: 'HOOK_KEY', kind: 'env', value: VALUE, allowedHosts: [] });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

// A fake `op` on PATH that fails every read, and the service token that the 1Password reads need (mode 0600), set up as in
// secret-op.test.ts. Returns the PATH that finds the fake first.
function failingOpPath(): string {
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  const op = join(bin, 'op');
  writeFileSync(op, `#!${process.execPath}\nprocess.exit(2);\n`);
  chmodSync(op, 0o755);
  const tokenFile = join(home, 'omc', 'secrets', 'op-token');
  writeFileSync(tokenFile, 'ops_test_service_token\n');
  chmodSync(tokenFile, 0o600);
  return `${bin}${delimiter}${process.env.PATH ?? ''}`;
}

// Every file under a directory, at any depth.
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]));
}

// The files under the sandbox HOME that hold the value, the secret store excepted.
function filesHoldingValue(): string[] {
  const storeDir = join(home, 'omc', 'secrets');
  return filesUnder(home).filter((file) => !file.startsWith(storeDir) && readFileSync(file, 'utf8').includes(VALUE));
}

// The text of the files under the sandbox HOME that match, joined. A case expects its sink file to exist.
function textOfFiles(match: (file: string) => boolean): string {
  const files = filesUnder(home).filter(match);
  expect(files.length).toBeGreaterThan(0);
  return files.map((file) => readFileSync(file, 'utf8')).join('\n');
}

// One hook process on the payload, with the sandbox HOME, the secrets group on, the Jev registry point on and the opt-in switches of `env`.
function runHook(script: string, payload: Record<string, unknown>, env: Record<string, string> = {}): string {
  return execFileSync('node', [script], {
    cwd: home,
    input: JSON.stringify({ session_id: 'sess-process', cwd: home, ...payload }),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      OMC_HOME: join(home, 'omc'),
      OMC_STATE_DIR: '',
      CLAUDE_PLUGIN_ROOT: '',
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
      OMC_ENABLE_TOOLS: 'secrets',
      OMC_JEV: 'compaction:active',
      OMC_JEV_ENDPOINT: 'http://127.0.0.1:1',
      ...env,
    },
    timeout: 20_000,
  });
}

describe('the hooks as processes with a stored secret', () => {
  it('keeps the value out of the registry and the shell history when a command and its output carry it', () => {
    const out = runHook(POST, {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: `git commit -m "note ${VALUE}"` },
      tool_response: { stdout: `committed ${VALUE}`, stderr: '', interrupted: false, isImage: false },
    });
    expect(out).not.toContain(VALUE);
    expect(filesHoldingValue()).toEqual([]);
    expect(readFileSync(join(home, '.bash_history'), 'utf8')).toContain('git commit -m "note [REDACTED]"');
    expect(filesUnder(home).some((file) => file.includes('compaction-registry'))).toBe(true);
  });

  it('keeps the value out of the registry when the error and the command of a failed call carry it', () => {
    const out = runHook(FAILURE, {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: `curl -H "X-Key: ${VALUE}" https://x.test` },
      error: `auth failed for ${VALUE}`,
    });
    expect(out).not.toContain(VALUE);
    expect(filesHoldingValue()).toEqual([]);
    const registry = filesUnder(home).filter((file) => file.endsWith('.jsonl') && file.includes('compaction-registry'));
    expect(registry.length).toBeGreaterThan(0);
    expect(readFileSync(registry[0], 'utf8')).toContain('auth failed for [REDACTED]');
  });

  it('closes the open error of a call when the same call succeeds, with the value in its file path', () => {
    const file = `/x/${VALUE}.ts`;
    runHook(FAILURE, { hook_event_name: 'PostToolUseFailure', tool_name: 'Edit', tool_input: { file_path: file }, error: 'write failed' });
    const open = () => filesUnder(home).filter((name) => name.endsWith('.open-error.json'));
    expect(open()).toHaveLength(1);
    runHook(POST, { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: file }, tool_response: 'ok' });
    expect(open()).toEqual([]);
    expect(filesHoldingValue()).toEqual([]);
  });

  it('says in the guidance that the secret store cannot be read, and masks nothing', () => {
    const storeFile = join(home, 'omc', 'secrets', 'store.json');
    // beforeEach wrote the store through setSecret into OMC_HOME/secrets: the hooks read that same file.
    expect(readFileSync(storeFile, 'utf8')).toContain(VALUE);
    writeFileSync(storeFile, '{ not json');
    expect(() => store.loadEntries(join(home, 'omc', 'secrets'))).toThrow('secret store is not valid JSON');
    const out = runHook(FAILURE, { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'ls' }, error: 'boom' });
    expect(out).toContain('the secret store cannot be read');
  });

  it('OMC_COMPACT_STATE: the session journal keeps the masked command and error of both hooks', () => {
    runHook(POST, {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: `git commit -m ${VALUE}` },
      tool_response: { stdout: 'committed', stderr: '', interrupted: false, isImage: false },
    }, { OMC_COMPACT_STATE: '1' });
    runHook(FAILURE, {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: `curl -H "X-Key: ${VALUE}" https://x.test` },
      error: `auth failed for ${VALUE}`,
    }, { OMC_COMPACT_STATE: '1' });
    const journal = textOfFiles((file) => file.includes('session-journal') && file.endsWith('.jsonl'));
    expect(journal).toContain('git commit -m [REDACTED]');
    expect(journal).toContain('auth failed for [REDACTED]');
    expect(filesHoldingValue()).toEqual([]);
  });

  it('OMC_SHELL_CHECKS: keeps the value out of errors.jsonl when the result of a shell call carries it', () => {
    runHook(POST, {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: `git status ${VALUE}` },
      tool_response: { stdout: '', stderr: `spawn ENAMETOOLONG ${VALUE}`, interrupted: false, isImage: false },
    }, { OMC_SHELL_CHECKS: '1' });
    expect(textOfFiles((file) => file.endsWith('errors.jsonl'))).toContain('spawn ENAMETOOLONG [REDACTED]');
    expect(filesHoldingValue()).toEqual([]);
  });

  it('OMC_SHELL_CHECKS: keeps the value out of errors.jsonl when the error of a shell call carries it', () => {
    runHook(FAILURE, {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: `echo ${VALUE}` },
      error: `spawn ENAMETOOLONG ${VALUE}`,
    }, { OMC_SHELL_CHECKS: '1' });
    expect(textOfFiles((file) => file.endsWith('errors.jsonl'))).toContain('spawn ENAMETOOLONG [REDACTED]');
    expect(filesHoldingValue()).toEqual([]);
  });

  it('OMC_TOOL_ERROR_TRACE: keeps the value out of the session trace when the error of a call carries it', () => {
    runHook(FAILURE, {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      error: `auth failed for ${VALUE}`,
    }, { OMC_TOOL_ERROR_TRACE: '1' });
    expect(textOfFiles((file) => readFileSync(file, 'utf8').includes('"tool_error"'))).toContain('auth failed for [REDACTED]');
    expect(filesHoldingValue()).toEqual([]);
  });

  it('OMC_PROBE_TOOL_RESPONSE: keeps the value out of the probe file when the result of a call carries it', () => {
    const probe = join(home, 'probe.jsonl');
    runHook(POST, {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: `echo ${VALUE}` },
      tool_response: { stdout: `committed ${VALUE}`, stderr: '', interrupted: false, isImage: false },
    }, { OMC_PROBE_TOOL_RESPONSE: probe });
    expect(readFileSync(probe, 'utf8')).toContain('committed [REDACTED]');
    expect(filesHoldingValue()).toEqual([]);
  });

  it('OMC_TDD_GUARD: keeps the value out of the stored command of a test run in the background', () => {
    runHook(POST, {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: `npx vitest run ${VALUE}`, run_in_background: true },
      tool_response: `Command running in background with ID: bg-5874h. Output is being written to: ${join(home, 'bg-5874h.output')}`,
    }, { OMC_TDD_GUARD: '1' });
    expect(textOfFiles((file) => file.endsWith('tdd-guard.json'))).toContain('"command": "npx vitest run [REDACTED]"');
    expect(filesHoldingValue()).toEqual([]);
  });

  it('OMC_PLAN_REMINDER: keeps the value out of the plan pointer when the plan file of the call carries it', () => {
    const plan = join(home, `plan-${VALUE}.md`);
    runHook(POST, {
      hook_event_name: 'PostToolUse',
      tool_name: 'ExitPlanMode',
      tool_input: { planFilePath: plan },
      tool_response: { filePath: plan },
    }, { OMC_PLAN_REMINDER: '1' });
    expect(textOfFiles((file) => file.endsWith('plan-pointer.jsonl'))).toContain('plan-[REDACTED].md');
    expect(filesHoldingValue()).toEqual([]);
  });

  it.skipIf(IS_WINDOWS)('withholds the output of a command whose 1Password value cannot be read, and keeps the env value of the command out of every file', () => {
    const binPath = failingOpPath();
    store.setOpItem(join(home, 'omc', 'secrets'), { name: 'OTHER', ref: 'op://V/I/missing', policy: 'auto' });
    const out = runHook(POST, {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: `omc secret get OTHER --nonce abc; echo ${VALUE}` },
      tool_response: { stdout: `out ${VALUE}`, stderr: '' },
    }, { PATH: binPath });
    expect(out).not.toContain(VALUE);
    expect(JSON.parse(out).hookSpecificOutput.additionalContext).toMatch(/OTHER \(\w+\) could not be read to mask it/);
    expect(filesHoldingValue()).toEqual([]);
  });

  it.skipIf(IS_WINDOWS)('tells the model in the guidance of a failed call that its error could not be masked, and keeps the env value of the command out of every file', () => {
    const binPath = failingOpPath();
    store.setOpItem(join(home, 'omc', 'secrets'), { name: 'OTHER', ref: 'op://V/I/missing', policy: 'auto' });
    const out = runHook(FAILURE, {
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: `omc secret get OTHER --nonce abc; echo ${VALUE}` },
      error: `auth failed for ${VALUE}`,
    }, { PATH: binPath });
    expect(out).not.toContain(VALUE);
    expect(JSON.parse(out).hookSpecificOutput.additionalContext).toContain('could not be masked: do not repeat its text');
    expect(filesHoldingValue()).toEqual([]);
  });

  it('OMC_OBSERVATIONS: keeps the value out of the observation queue when a command and its output carry it', () => {
    runHook(OBSERVATION, {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: `echo ${VALUE}` },
      tool_response: { stdout: `printed ${VALUE}`, stderr: '', interrupted: false, isImage: false },
    }, { OMC_OBSERVATIONS: '1' });
    expect(filesUnder(home).some((file) => !file.startsWith(join(home, 'omc', 'secrets')))).toBe(true);
    expect(filesHoldingValue()).toEqual([]);
  });

  it('OMC_OBSERVATIONS: queues nothing when the secret store cannot be read', () => {
    writeFileSync(join(home, 'omc', 'secrets', 'store.json'), '{');
    runHook(OBSERVATION, {
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: `echo ${VALUE}` },
      tool_response: { stdout: `printed ${VALUE}`, stderr: '', interrupted: false, isImage: false },
    }, { OMC_OBSERVATIONS: '1' });
    expect(filesUnder(home).filter((file) => !file.startsWith(join(home, 'omc', 'secrets')))).toEqual([]);
  });
});
