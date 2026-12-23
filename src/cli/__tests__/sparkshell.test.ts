import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runSparkshell } from '../commands/sparkshell.js';

// A fake `claude` on PATH: it records its argv, its stdin and DISABLE_OMC next to FAKE_DIR, then answers in the JSON form
// of --output-format json (FAKE_MODE=fail: it exits 1 with no answer).
const FAKE_CLAUDE = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const dir = process.env.FAKE_DIR;
let stdin = '';
try { stdin = fs.readFileSync(0, 'utf8'); } catch { stdin = ''; }
fs.writeFileSync(dir + '/argv.json', JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(dir + '/stdin.txt', stdin);
fs.writeFileSync(dir + '/disable-omc.txt', String(process.env.DISABLE_OMC));
if (process.env.FAKE_MODE === 'fail') { process.stderr.write('model unavailable\\n'); process.exit(1); }
process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'Build ran.' }) + '\\n');
`;

const dirs: string[] = [];

function fakeClaudeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sparkshell-test-'));
  dirs.push(dir);
  const file = join(dir, 'claude');
  writeFileSync(file, FAKE_CLAUDE, { mode: 0o755 });
  chmodSync(file, 0o755);
  return dir;
}

function envWith(dir: string, mode: 'ok' | 'fail'): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`,
    OMC_SPARKSHELL: '1',
    FAKE_DIR: dir,
    FAKE_MODE: mode,
  };
}

const node = (script: string): string[] => [process.execPath, '-e', script];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('omc sparkshell', () => {
  it('starts the summary with the exit code, keeps the error line and the summary, and stays within 1500 bytes', async () => {
    const dir = fakeClaudeDir();
    const script = "for (let i = 1; i <= 5000; i++) console.log(i === 4000 ? 'ERROR x' : 'line ' + i); process.exitCode = 3;";
    const result = await runSparkshell(['--', ...node(script)], envWith(dir, 'ok'));

    expect(result.code).toBe(0);
    expect(result.stdout.startsWith('exit 3\n')).toBe(true);
    expect(result.stdout).toContain('ERROR x');
    expect(result.stdout).toContain('Build ran.');
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(1500);
  });

  it('does not send a secret of the command output to the model', async () => {
    const dir = fakeClaudeDir();
    const script = "console.log('API_KEY=sk-abc123def456ghi789jkl');";
    const result = await runSparkshell(['--', ...node(script)], envWith(dir, 'ok'));

    const stdin = readFileSync(join(dir, 'stdin.txt'), 'utf8');
    expect(stdin).toContain('exit 0');
    expect(stdin).not.toContain('sk-abc123def456ghi789jkl');
    expect(result.stdout).not.toContain('sk-abc123def456ghi789jkl');
  });

  it('falls back to the exit code and the last 30 lines when the model fails, and the process exits 0', async () => {
    const dir = fakeClaudeDir();
    const script = "for (let i = 1; i <= 40; i++) console.log('line ' + i);";
    const result = await runSparkshell(['--', ...node(script)], envWith(dir, 'fail'));

    const lines = result.stdout.split('\n');
    expect(result.code).toBe(0);
    expect(lines[0]).toBe('exit 0');
    expect(lines).toContain('line 40');
    expect(lines).toContain('line 11');
    expect(lines).not.toContain('line 10');
    expect(lines.filter((line) => /^line \d+$/.test(line))).toHaveLength(30);
  });

  it('prints the usage for --help and starts nothing, without OMC_SPARKSHELL too', async () => {
    const dir = fakeClaudeDir();
    const env = envWith(dir, 'ok');
    delete env.OMC_SPARKSHELL;
    const result = await runSparkshell(['--help'], env);

    expect(result.code).toBe(0);
    expect(result.stdout.startsWith('Usage: omc sparkshell')).toBe(true);
    expect(existsSync(join(dir, 'argv.json'))).toBe(false);
  });

  it('exits 2 without OMC_SPARKSHELL and starts nothing', async () => {
    const dir = fakeClaudeDir();
    const env = envWith(dir, 'ok');
    delete env.OMC_SPARKSHELL;
    const result = await runSparkshell(['--', ...node("console.log('x');")], env);

    expect(result.code).toBe(2);
    expect(existsSync(join(dir, 'argv.json'))).toBe(false);
  });

  it('starts claude with no tools, no session and no MCP servers, and with DISABLE_OMC=1', async () => {
    const dir = fakeClaudeDir();
    await runSparkshell(['--', ...node("console.log('x');")], envWith(dir, 'ok'));

    const argv = JSON.parse(readFileSync(join(dir, 'argv.json'), 'utf8')) as string[];
    expect(argv[argv.indexOf('--tools') + 1]).toBe('');
    expect(argv[argv.indexOf('--setting-sources') + 1]).toBe('');
    expect(argv).toContain('--no-session-persistence');
    expect(argv[argv.indexOf('--model') + 1]).toBe('haiku');
    expect(readFileSync(join(dir, 'disable-omc.txt'), 'utf8')).toBe('1');
  });

  it('keeps the model summary when the output has many long failing lines', async () => {
    const dir = fakeClaudeDir();
    const script = "for (let i = 1; i <= 40; i++) console.log('FAIL case ' + i + ' ' + 'x'.repeat(100));";
    const result = await runSparkshell(['--', ...node(script)], envWith(dir, 'ok'));

    expect(result.stdout).toContain('Build ran.');
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(1500);
  });

  it('keeps the newest tail lines when the model fails', async () => {
    const dir = fakeClaudeDir();
    const script = "for (let i = 1; i <= 40; i++) console.log('line ' + i + ' ' + 'x'.repeat(80));";
    const result = await runSparkshell(['--', ...node(script)], envWith(dir, 'fail'));

    expect(result.stdout).toContain('line 40 ');
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(1500);
  });

  it('prints a failing line once when the model fails', async () => {
    const dir = fakeClaudeDir();
    const script = "for (let i = 1; i <= 5; i++) console.log('step ' + i); console.log('error TS1 bad');";
    const result = await runSparkshell(['--', ...node(script)], envWith(dir, 'fail'));

    expect(result.stdout.split('\n').filter((line) => line === 'error TS1 bad')).toHaveLength(1);
    expect(result.stdout).not.toContain('step 5');
  });

  it('does not wait for a background process that keeps the output pipes open', async () => {
    const dir = fakeClaudeDir();
    // The background process is unref'ed, as a daemon start is: the command itself then exits while the pipes stay open.
    const script =
      "const daemon = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit' }); daemon.unref(); console.log('started');";
    const started = Date.now();
    const result = await runSparkshell(['--', ...node(script)], envWith(dir, 'ok'));

    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.stdout.startsWith('exit 0\n')).toBe(true);
    // The output that was read in the grace period is what the model is given.
    expect(readFileSync(join(dir, 'stdin.txt'), 'utf8')).toContain('started');
  });
});
