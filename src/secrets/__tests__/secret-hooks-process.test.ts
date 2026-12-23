/**
 * The PostToolUse and the PostToolUseFailure hook run as processes with a stored secret: the value sits in the command and in the error
 * of a call, and nothing under the sandbox HOME keeps it (the state files, the shell history, the registry). The store is the only file
 * that holds the value.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as store from '../../../scripts/lib/secret-store.mjs';

// A made-up value that matches no credential pattern: only the stored-literal masking can hide it.
const VALUE = 'SEKRET-PROCES-5d1c0b7e';
const POST = join(import.meta.dirname, '../../../scripts/post-tool-verifier.mjs');
const FAILURE = join(import.meta.dirname, '../../../scripts/post-tool-use-failure.mjs');

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'secret-hooks-process-'));
  store.setSecret(join(home, 'omc', 'secrets'), { name: 'HOOK_KEY', kind: 'env', value: VALUE, allowedHosts: [] });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

// Every file under a directory, at any depth.
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)]));
}

// The files under the sandbox HOME that hold the value, the secret store excepted.
function filesHoldingValue(): string[] {
  const storeDir = join(home, 'omc', 'secrets');
  return filesUnder(home).filter((file) => !file.startsWith(storeDir) && readFileSync(file, 'utf8').includes(VALUE));
}

// One hook process on the payload, with the sandbox HOME, the secrets group on and the Jev registry point on.
function runHook(script: string, payload: Record<string, unknown>): string {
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
    writeFileSync(join(home, 'omc', 'secrets', 'store.json'), '{ not json');
    const out = runHook(FAILURE, { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'ls' }, error: 'boom' });
    expect(out).toContain('the secret store cannot be read');
  });
});
