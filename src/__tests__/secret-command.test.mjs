/* global process */
// The shared secret command runner and the KEY=VALUE reader used by the provider key helper and the notification secrets helper.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const { readEnvLines, runSecretCommand } = createRequire(import.meta.url)('../../scripts/lib/secret-command.cjs');

const node = process.execPath;

describe('readEnvLines', () => {
  it('reads KEY=VALUE lines with export, quotes, inline comments and full-line comments', () => {
    const text = [
      '# a comment line',
      '',
      'OMC_A=plain',
      'export OMC_B=exported',
      'OMC_C="double quoted # kept"',
      "OMC_D='single quoted'",
      'OMC_E=bare value # inline comment dropped',
      'not a pair',
      '1BAD=x',
    ].join('\n');
    expect(readEnvLines(text)).toEqual({
      OMC_A: 'plain',
      OMC_B: 'exported',
      OMC_C: 'double quoted # kept',
      OMC_D: 'single quoted',
      OMC_E: 'bare value',
    });
  });

  it('drops the quotes of a quoted value that is followed by an inline comment', () => {
    expect(readEnvLines('TELEGRAM_BOT_TOKEN="123:ABC" # rotated 2026-12\nOMC_B=\'x\' # note\n')).toEqual({
      TELEGRAM_BOT_TOKEN: '123:ABC',
      OMC_B: 'x',
    });
  });

  it('keeps ${VAR} text as written and skips values that are only spaces', () => {
    expect(readEnvLines('OMC_A=${HOME}\nOMC_B=   \nOMC_C="  "\n')).toEqual({ OMC_A: '${HOME}' });
  });

  it('accepts CRLF line ends and lets the last duplicate win', () => {
    expect(readEnvLines('OMC_A=one\r\nOMC_A=two\r\n')).toEqual({ OMC_A: 'two' });
  });
});

describe('runSecretCommand', () => {
  it('returns stdout and ok for exit code 0', () => {
    const run = runSecretCommand([node, '-e', "process.stdout.write('value')"], 5000);
    expect(run.ok).toBe(true);
    expect(run.stdout).toBe('value');
  });

  it('reports a non-zero exit as not ok, with the exit code and without stderr', () => {
    const run = runSecretCommand([node, '-e', "process.stderr.write('TOKEN-IN-STDERR');process.exit(3)"], 5000);
    expect(run.ok).toBe(false);
    expect(run.status).toBe(3);
    expect(JSON.stringify(run)).not.toContain('TOKEN-IN-STDERR');
  });

  it('stops a command that runs past the time limit', () => {
    const started = Date.now();
    const run = runSecretCommand([node, '-e', 'setTimeout(() => {}, 30000)'], 300);
    expect(run.ok).toBe(false);
    expect(run.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10000);
  });

  it('refuses output above 1 MiB', () => {
    const run = runSecretCommand([node, '-e', "process.stdout.write('x'.repeat(1024 * 1024 + 1))"], 5000);
    expect(run.ok).toBe(false);
  });

  it('closes stdin: the command sees the end of input at once', () => {
    const run = runSecretCommand(
      [node, '-e', "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write('eof'))"],
      5000,
    );
    expect(run.stdout).toBe('eof');
  });

  it('runs no shell: arguments are passed exactly as given', () => {
    const run = runSecretCommand([node, '-e', 'process.stdout.write(process.argv.slice(1).join(","))', 'a b', '$HOME'], 5000);
    expect(run.stdout).toBe('a b,$HOME');
  });
});
