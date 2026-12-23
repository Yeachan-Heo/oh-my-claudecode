import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { commandLaunch, runSparkshell } from '../commands/sparkshell.js';

// A fake `claude` on PATH: it records its argv, its stdin and DISABLE_OMC next to FAKE_DIR, then answers in the JSON form
// of --output-format json (FAKE_MODE=fail: it exits 1 with no answer; ansi and long: the answer named in answers below).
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
const answers = { ansi: 'Build \\x1b[31mran\\x1b]52;c;cm0gLXJmIH4=\\x07.', long: 'word '.repeat(600) };
process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: answers[process.env.FAKE_MODE] ?? 'Build ran.' }) + '\\n');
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

function envWith(dir: string, mode: 'ok' | 'fail' | 'ansi' | 'long'): NodeJS.ProcessEnv {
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

  it('cuts the output at whole lines, so a token split by the head limit never reaches the model', async () => {
    const dir = fakeClaudeDir();
    const script = "process.stdout.write('a'.repeat(80) + '\\n' + 'token ghp_' + 'Q'.repeat(36) + '\\n' + 'z'.repeat(200) + '\\n');";
    const result = await runSparkshell(['--max-bytes', '200', '--', ...node(script)], envWith(dir, 'ok'));

    const stdin = readFileSync(join(dir, 'stdin.txt'), 'utf8');
    expect(stdin).toContain('bytes omitted');
    expect(stdin).not.toContain('ghp_QQ');
    expect(result.stdout).not.toContain('ghp_QQ');
  });

  it('cuts the tail at whole lines, so a secret split by the tail limit never reaches the model', async () => {
    const dir = fakeClaudeDir();
    const script = "process.stdout.write('a'.repeat(300) + '\\n' + 'API_KEY=sk-abc123def456ghi789jkl' + '\\n' + '-'.repeat(79) + '\\n');";
    const result = await runSparkshell(['--max-bytes', '200', '--', ...node(script)], envWith(dir, 'ok'));

    const stdin = readFileSync(join(dir, 'stdin.txt'), 'utf8');
    expect(stdin).not.toContain('123def456ghi789jkl');
    expect(result.stdout).not.toContain('123def456ghi789jkl');
  });

  it('drops the base64 lines of a private key whose BEGIN line the output limit cut away', async () => {
    const dir = fakeClaudeDir();
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj';
    const script = `process.stdout.write('a'.repeat(300) + '\\n-----BEGIN PRIVATE KEY-----\\n${body}\\n-----END PRIVATE KEY-----\\n');`;
    const result = await runSparkshell(['--max-bytes', '200', '--', ...node(script)], envWith(dir, 'ok'));

    const stdin = readFileSync(join(dir, 'stdin.txt'), 'utf8');
    expect(stdin).not.toContain(body);
    expect(result.stdout).not.toContain(body);
  });

  it('masks a key that a carriage return separates from the text before it', async () => {
    const dir = fakeClaudeDir();
    const script = "process.stdout.write('waiting\\rAKIAIOSFODNN7EXAMPLE\\n');";
    const result = await runSparkshell(['--', ...node(script)], envWith(dir, 'ok'));

    const stdin = readFileSync(join(dir, 'stdin.txt'), 'utf8');
    expect(stdin).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(result.stdout).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('drops the lines of a private key that a tail cut into, up to its END line, when the BEGIN line is cut away', async () => {
    const dir = fakeClaudeDir();
    // CRLF lines and base64 with '/' and short lines: the cut starts inside the key block, so its lines all go.
    const script =
      "process.stdout.write('a'.repeat(300) + '\\r\\n' + 'MIIEvQ/Bk\\r\\n' + 'xyz/QRS12\\r\\n' + '-----END PRIVATE KEY-----\\r\\n' + 'done\\r\\n');";
    const result = await runSparkshell(['--max-bytes', '200', '--', ...node(script)], envWith(dir, 'ok'));

    const stdin = readFileSync(join(dir, 'stdin.txt'), 'utf8');
    expect(stdin).toContain('done');
    expect(stdin).not.toContain('MIIEvQ/Bk');
    expect(stdin).not.toContain('xyz/QRS12');
    expect(result.stdout).not.toContain('MIIEvQ/Bk');
  });

  it.each(['-----END PGP PRIVATE KEY BLOCK-----', '---- END SSH2 ENCRYPTED PRIVATE KEY ----'])(
    'drops the lines a tail cut into, up to the END line %s, when the BEGIN line is cut away',
    async (endLine) => {
      const dir = fakeClaudeDir();
      const script = `process.stdout.write('a'.repeat(300) + '\\n' + 'MIIEvQ/Bk\\n' + 'xyz/QRS12abcdefgh\\n' + '${endLine}\\n' + 'done\\n');`;
      await runSparkshell(['--max-bytes', '200', '--', ...node(script)], envWith(dir, 'ok'));

      const stdin = readFileSync(join(dir, 'stdin.txt'), 'utf8');
      expect(stdin).toContain('done');
      expect(stdin).not.toContain('xyz/QRS12abcdefgh');
    },
  );

  it('drops the base64 lines a tail holds when it has neither the BEGIN nor the END line of the key', async () => {
    const dir = fakeClaudeDir();
    const script =
      "process.stdout.write('a'.repeat(300) + '\\n' + 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj\\r\\n' + 'xyz/QRS12abcdefgh\\r\\n' + 'done\\n');";
    await runSparkshell(['--max-bytes', '200', '--', ...node(script)], envWith(dir, 'ok'));

    const stdin = readFileSync(join(dir, 'stdin.txt'), 'utf8');
    expect(stdin).toContain('done');
    expect(stdin).not.toContain('xyz/QRS12abcdefgh');
  });

  it.each([
    { name: 'a password with spaces around =', prefix: 'pass', cut: 'word = hunter2swordfish ', value: 'hunter2swordfish' },
    { name: 'an Authorization header with a Bearer scheme', prefix: 'Auth', cut: 'horization: Bearer abc123def ', value: 'abc123def' },
    { name: 'a password after two spaces', prefix: 'pass', cut: 'word  hunter2swordfish ', value: 'hunter2swordfish' },
  ])('drops the value after the words a cut leaves between the name and it: $name', async ({ prefix, cut, value }) => {
    const dir = fakeClaudeDir();
    // The cut starts inside the name, so the tail (the last 100 bytes) is the rest of the name, the words between it and the value, the
    // value, and padding.
    const padding = 'end '.repeat(20).slice(0, 100 - cut.length);
    const script = `process.stdout.write('a'.repeat(300) + ${JSON.stringify(prefix)} + ${JSON.stringify(cut + padding)});`;
    await runSparkshell(['--max-bytes', '200', '--', ...node(script)], envWith(dir, 'ok'));

    const stdin = readFileSync(join(dir, 'stdin.txt'), 'utf8');
    expect(stdin).not.toContain(value);
    expect(stdin).toContain('end end');
  });

  it('drops the value of a flag that the cut split from the flag, so the value never reaches the model', async () => {
    const dir = fakeClaudeDir();
    const script = "process.stdout.write('a'.repeat(100) + ' ' + 'b'.repeat(60) + ' hunter2swordfish ' + 'z'.repeat(30));";
    await runSparkshell(['--max-bytes', '200', '--', ...node(script)], envWith(dir, 'ok'));

    const stdin = readFileSync(join(dir, 'stdin.txt'), 'utf8');
    expect(stdin).not.toContain('hunter2swordfish');
    expect(stdin).toContain('z'.repeat(30));
  });

  it('cuts a line-less output at its last space or comma, so the words before the cut are kept', async () => {
    const dir = fakeClaudeDir();
    const script = "process.stdout.write('x'.repeat(40) + ' ' + 'y'.repeat(80) + ' ' + 'z'.repeat(120));";
    await runSparkshell(['--max-bytes', '200', '--', ...node(script)], envWith(dir, 'ok'));

    const stdin = readFileSync(join(dir, 'stdin.txt'), 'utf8');
    expect(stdin).toContain('x'.repeat(40));
    expect(stdin).toContain('bytes omitted');
    expect(stdin).not.toContain('yyyy');
  });

  it('keeps the matching line whole in the summary, and gives the model summary the rest of the limit', async () => {
    const dir = fakeClaudeDir();
    const result = await runSparkshell(
      ['--', ...node("console.log('npm warn deprecated inflight@1.0.6');")],
      envWith(dir, 'long'),
    );

    expect(result.stdout).toContain('npm warn deprecated inflight@1.0.6');
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeGreaterThan(1400);
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(1500);
  });

  it('removes terminal control sequences from the output before it is masked and printed', async () => {
    const dir = fakeClaudeDir();
    const script =
      "const e = String.fromCharCode(27), bel = String.fromCharCode(7);" +
      "console.log('error ' + e + ']52;c;cm0gLXJmIH4=' + bel + e + '[2J' + ' key AKIAIOSFODNN7EXAMPLE');" +
      "console.log(e + '[33mAPI_KEY' + e + '[0m=hunter2value');";
    const result = await runSparkshell(['--', ...node(script)], envWith(dir, 'ok'));

    const stdin = readFileSync(join(dir, 'stdin.txt'), 'utf8');
    expect(result.stdout.includes('\x1b')).toBe(false);
    expect(result.stdout.includes('\x07')).toBe(false);
    expect(result.stdout).toContain('error');
    expect(result.stdout).not.toContain('IOSFODNN7EXAMPLE');
    expect(stdin).not.toContain('hunter2value');
    expect(result.stdout).not.toContain('hunter2value');
  });

  it('removes terminal control sequences from the model answer', async () => {
    const dir = fakeClaudeDir();
    const result = await runSparkshell(['--', ...node("console.log('done');")], envWith(dir, 'ansi'));

    expect(result.stdout).toContain('Build ran.');
    expect(result.stdout.includes('\x1b')).toBe(false);
    expect(result.stdout.includes('\x07')).toBe(false);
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

  it('prints the reason when the model fails, in place of its summary', async () => {
    const dir = fakeClaudeDir();
    const result = await runSparkshell(['--', ...node("console.log('x');")], envWith(dir, 'fail'));

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('[no model summary: the model exited with code 1]');
  });

  it('says why there is no summary when the command prints nothing, and calls no model', async () => {
    const dir = fakeClaudeDir();
    const result = await runSparkshell(['--', ...node('')], envWith(dir, 'ok'));

    expect(result.stdout).toBe('exit 0\n[no model summary: the command printed no output]\n');
    expect(existsSync(join(dir, 'argv.json'))).toBe(false);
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

  it('refuses an output limit above 4194304 bytes and starts nothing', async () => {
    const dir = fakeClaudeDir();
    const result = await runSparkshell(['--max-bytes', '4194305', '--', ...node("console.log('x');")], envWith(dir, 'ok'));

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('from 1 to 4194304');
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

  it('keeps the matching lines when the model summary is long', async () => {
    const dir = fakeClaudeDir();
    const script = "console.log('ERROR x'); for (let i = 1; i <= 3; i++) console.log('line ' + i);";
    const result = await runSparkshell(['--', ...node(script)], envWith(dir, 'long'));

    expect(result.stdout).toContain('ERROR x');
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

describe('commandLaunch', () => {
  const has = (...files: string[]) => (file: string) => files.includes(file);
  const env = { PATH: 'C:\\Program Files\\Git\\cmd;C:\\Program Files\\nodejs', PATHEXT: '.com;.exe;.bat;.cmd' };

  it('starts a Windows .exe with no shell, from the first PATH directory that holds it, with %% kept as given', () => {
    expect(
      commandLaunch(['git', 'log', '--format=%H'], 'win32', env, has('C:\\Program Files\\Git\\cmd\\git.exe')),
    ).toEqual({ file: 'C:\\Program Files\\Git\\cmd\\git.exe', args: ['log', '--format=%H'] });
  });

  it('starts a Windows .exe whose path holds a space with no shell and its arguments as given', () => {
    expect(
      commandLaunch(['node', '-e', 'console.log(1)'], 'win32', env, has('C:\\Program Files\\nodejs\\node.exe')),
    ).toEqual({ file: 'C:\\Program Files\\nodejs\\node.exe', args: ['-e', 'console.log(1)'] });
  });

  it('starts a .cmd shim through cmd.exe, with one extra pair of quotes around the line and no doubled %', () => {
    expect(
      commandLaunch(['npm', 'run', '--format=%H'], 'win32', env, has('C:\\Program Files\\nodejs\\npm.cmd')),
    ).toEqual({
      file: 'cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\Program Files\\nodejs\\npm.cmd" run "--format=%H""'],
      windowsVerbatimArguments: true,
    });
  });

  it('finds a file only through the PATHEXT extensions, so an extensionless shell script is not run through cmd.exe', () => {
    expect(commandLaunch(['npm', 'run'], 'win32', { PATH: env.PATH, PATHEXT: '.exe;.cmd' }, has('C:\\Program Files\\nodejs\\npm')))
      .toEqual({ file: 'npm', args: ['run'] });
  });

  it('starts a command it does not find with no shell, as given', () => {
    expect(commandLaunch(['nothing', 'x'], 'win32', env, has())).toEqual({ file: 'nothing', args: ['x'] });
  });

  it('finds a .cmd shim in a PATH entry written in quotes, and runs it through cmd.exe', () => {
    const launch = commandLaunch(
      ['npm', 'run'],
      'win32',
      { PATH: '"C:\\Program Files\\nodejs";C:\\bin', PATHEXT: '.cmd' },
      has('C:\\Program Files\\nodejs\\npm.cmd'),
    );
    expect(launch.file).toBe('cmd.exe');
  });

  it('starts other platforms with no shell, the program and its arguments as given', () => {
    expect(commandLaunch(['df', '-h'], 'linux')).toEqual({ file: 'df', args: ['-h'] });
  });
});
