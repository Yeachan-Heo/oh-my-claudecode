/**
 * `omc infer model run` reports the end of a failed provider's error text: the reason comes after a long settings header on
 * stderr, and claude prints its errors on stdout. The provider CLIs are fake scripts on PATH; no test reaches an external service.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSecurityConfigCache } from '../../lib/security-config.js';
import { registerInferCommand } from '../commands/infer.js';

const ENV_KEYS = ['PATH', 'OMC_INFER', 'CLAUDE_CONFIG_DIR'] as const;

let root = '';
let binDir = '';
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-infer-tail-'));
  binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.PATH = `${binDir}:${savedEnv.PATH ?? ''}`;
  process.env.OMC_INFER = '1';
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.exitCode = undefined;
  clearSecurityConfigCache();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  clearSecurityConfigCache();
  process.exitCode = undefined;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** Writes a fake provider CLI on PATH. It reads and discards the prompt, then runs body. */
function fakeProvider(name: string, body: string): void {
  const file = join(binDir, name);
  writeFileSync(file, `#!/bin/sh\ncat > /dev/null\n${body}\n`);
  chmodSync(file, 0o755);
}

async function runInfer(args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerInferCommand(program);
  await program.parseAsync(['node', 'omc', 'infer', ...args]);
}

/** The envelope printed by the last call with --json. */
function envelope(): any {
  return JSON.parse(String(vi.mocked(console.log).mock.calls.at(-1)?.[0]));
}

describe('omc infer model run: provider error text', () => {
  it('shows the end of a long stderr and, when stderr is empty, the end of stdout', async () => {
    // A codex-style failure: a settings header of about 2.5 KB on stderr, then the reason as the last line.
    fakeProvider(
      'codex',
      [
        'i=0',
        'while [ $i -lt 40 ]; do echo "settings line $i: sandbox=read-only approval=never" >&2; i=$((i+1)); done',
        'echo "ERROR: model gpt-bad is not available" >&2',
        'exit 1',
      ].join('\n'),
    );
    await runInfer(['model', 'run', '--provider', 'codex', '--prompt', 'hi', '--json']);

    expect(envelope()).toMatchObject({ ok: false, error: { code: 'provider_failed' } });
    expect(envelope().error.message).toContain('ERROR: model gpt-bad is not available');
    expect(envelope().error.message).not.toContain('settings line 0:');

    // A claude-style failure: the reason is printed on stdout and stderr is empty.
    vi.mocked(console.log).mockClear();
    process.exitCode = undefined;
    fakeProvider('claude', 'echo "Not logged in · Please run /login"\nexit 1');
    await runInfer(['model', 'run', '--provider', 'claude', '--prompt', 'hi', '--json']);

    expect(envelope()).toMatchObject({ ok: false, error: { code: 'provider_failed' } });
    expect(envelope().error.message).toContain('Please run /login');
  });

  it('removes terminal escapes and line breaks, so the reason is one clean line', async () => {
    // A colored error with a CRLF line end, then an OSC title sequence before the second line.
    fakeProvider(
      'codex',
      "printf '\\033[31mERROR: bad key end\\033[0m\\r\\n\\033]0;title\\007Hint: check the key\\r\\n' >&2\nexit 1",
    );
    await runInfer(['model', 'run', '--provider', 'codex', '--prompt', 'hi', '--json']);

    const message: string = envelope().error.message;
    expect(message.endsWith(': ERROR: bad key end Hint: check the key')).toBe(true);
    expect(message).not.toContain('\u001b');
    expect(message).not.toContain('\r');
    expect(message).not.toContain('\n');
  });

  it('cuts the reason to 300 visible characters after the escapes are removed', async () => {
    // The last 300 visible characters are 100 H and then 200 R; the escape between the two runs is not counted.
    const head = 'H'.repeat(200);
    const reason = 'R'.repeat(200);
    fakeProvider('codex', `printf '${head}\\033[33m${reason}\\033[0m\\n' >&2\nexit 1`);
    await runInfer(['model', 'run', '--provider', 'codex', '--prompt', 'hi', '--json']);

    const message: string = envelope().error.message;
    expect(message.endsWith(`: ${'H'.repeat(100)}${reason}`)).toBe(true);
    expect(message).not.toContain('\u001b');
  });
});
