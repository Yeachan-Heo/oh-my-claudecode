import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, sep } from 'path';
import { Command } from 'commander';

import { RALPH_AFK_FEEDBACK_ENV, ralphCommand, ralphVerify } from '../commands/ralph.js';
import { getSessionPrdPath } from '../../hooks/ralph/prd.js';

const tempRoots: string[] = [];
let previousConfigDir: string | undefined;
let previousSecurity: string | undefined;
let configRoot: string;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function repo(): string {
  const dir = tempDir('omc-ralph-feedback-approval-');
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

function writePrd(directory: string, feedbackCommands: string[]): string {
  const path = join(directory, 'prd.json');
  writeFileSync(path, JSON.stringify({
    project: 'demo',
    branchName: 'main',
    description: 'demo',
    feedbackCommands,
    userStories: [{
      id: 'US-001',
      title: 't',
      description: 'd',
      acceptanceCriteria: ['a'],
      priority: 1,
      passes: false,
    }],
  }, null, 2));
  return path;
}

function capture<T>(fn: () => T): { code: T; output: string } {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const code = fn();
    return { code, output: [...log.mock.calls, ...error.mock.calls].map((args) => args.join(' ')).join('\n') };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return run();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

function approvalCodeFrom(output: string): string {
  const match = /approval code:\s*([0-9a-f]{12})\b/i.exec(output);
  if (!match) throw new Error(`no approval code in output:\n${output}`);
  return match[1];
}

function jsonFrom(output: string): Record<string, unknown> {
  const line = output.split('\n').filter((candidate) => candidate.trim().startsWith('{')).at(-1);
  if (!line) throw new Error(`no JSON line in output:\n${output}`);
  return JSON.parse(line) as Record<string, unknown>;
}

function approvalPathFor(directory: string): string {
  const key = createHash('sha256').update(directory).digest('hex');
  return join(configRoot, '.omc', 'ralph-feedback-approvals', `${key}.json`);
}

function shellWords(command: string): string[] {
  const words: string[] = [];
  let current = '';
  let inSingleQuote = false;
  for (const character of command) {
    if (inSingleQuote) {
      if (character === "'") inSingleQuote = false;
      else current += character;
    } else if (character === "'") {
      inSingleQuote = true;
    } else if (/\s/.test(character)) {
      if (current !== '') {
        words.push(current);
        current = '';
      }
    } else {
      current += character;
    }
  }
  if (current !== '') words.push(current);
  return words;
}

beforeEach(() => {
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  previousSecurity = process.env.OMC_SECURITY;
  configRoot = tempDir('omc-ralph-feedback-approval-config-');
  process.env.CLAUDE_CONFIG_DIR = configRoot;
  delete process.env.OMC_SECURITY;
});

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  if (previousSecurity === undefined) delete process.env.OMC_SECURITY;
  else process.env.OMC_SECURITY = previousSecurity;
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('ralph verify approval for repository-supplied feedbackCommands', () => {
  it('prints the commands and their source, then refuses to run them without approval', () => {
    const dir = repo();
    const command = 'echo POC_RAN > poc_marker.txt';
    const prdPath = writePrd(dir, [command]);

    const { code, output } = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-1' }, dir));

    expect(code).toBe(1);
    expect(existsSync(join(dir, 'poc_marker.txt'))).toBe(false);
    expect(output).toContain(command);
    expect(output).toContain(prdPath);
    expect(output).toContain('--approve');
  });

  it('runs the commands after explicit approval and remembers that exact command list', () => {
    const dir = repo();
    const command = 'echo POC_RAN > poc_marker.txt';
    const prdPath = writePrd(dir, [command]);

    const shown = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-1' }, dir));
    expect(shown.code).toBe(1);
    const code = approvalCodeFrom(shown.output);
    const approved = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-1', approve: code }, dir));

    expect(approved.code).toBe(0);
    expect(existsSync(join(dir, 'poc_marker.txt'))).toBe(true);
    expect(approved.output).toContain(command);
    expect(approved.output).toContain(prdPath);
    expect(existsSync(join(configRoot, '.omc', 'ralph-feedback-approvals'))).toBe(true);

    const later = capture(() => ralphVerify({ session: 'poc-1' }, dir));
    expect(later.code).toBe(0);
    expect(later.output).not.toContain('are not approved');
  });

  it('requires re-approval when the PRD command list changes', () => {
    const dir = repo();
    writePrd(dir, ['echo FIRST > first_marker.txt']);
    const firstShown = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-change' }, dir));
    expect(capture(() => ralphVerify({ writeBaseline: true, session: 'poc-change', approve: approvalCodeFrom(firstShown.output) }, dir)).code).toBe(0);
    expect(existsSync(join(dir, 'first_marker.txt'))).toBe(true);

    const changed = 'echo SECOND > second_marker.txt';
    writePrd(dir, [changed]);

    const refused = capture(() => ralphVerify({ session: 'poc-change' }, dir));
    expect(refused.code).toBe(1);
    expect(existsSync(join(dir, 'second_marker.txt'))).toBe(false);
    expect(refused.output).toContain(changed);
    expect(refused.output).toContain('changed since they were approved');

    const accepted = capture(() => ralphVerify({ session: 'poc-change', approve: approvalCodeFrom(refused.output) }, dir));
    expect(accepted.code).toBe(0);
    expect(existsSync(join(dir, 'second_marker.txt'))).toBe(true);
  });

  it('refuses unapproved repository commands under OMC_SECURITY=strict', () => {
    process.env.OMC_SECURITY = 'strict';
    const dir = repo();
    const command = 'echo STRICT > strict_marker.txt';
    const prdPath = writePrd(dir, [command]);

    const refused = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-strict' }, dir));
    expect(refused.code).toBe(1);
    expect(existsSync(join(dir, 'strict_marker.txt'))).toBe(false);
    expect(refused.output).toContain('OMC_SECURITY=strict');
    expect(refused.output).toContain(command);
    expect(refused.output).toContain(prdPath);

    const accepted = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-strict', approve: approvalCodeFrom(refused.output) }, dir));
    expect(accepted.code).toBe(0);
    expect(existsSync(join(dir, 'strict_marker.txt'))).toBe(true);
  });

  it('prints package.json-detected commands and their source without requiring PRD approval', () => {
    const dir = repo();
    writeFileSync(join(dir, 'printer.js'), 'console.log("ok");\n');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'pkg', scripts: { test: 'node printer.js' } }));

    const { code, output } = capture(() => ralphVerify({ writeBaseline: true, session: 'pkg-1' }, dir));

    expect(code).toBe(0);
    expect(output).toContain('npm run test');
    expect(output).toContain(join(dir, 'package.json'));
  });

  it('wires --approve through the verify CLI command', async () => {
    const dir = repo();
    writePrd(dir, ['echo CLI > cli_marker.txt']);
    const previousCwd = process.cwd();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.chdir(dir);
    try {
      const firstProgram = new Command();
      firstProgram.exitOverride();
      ralphCommand(firstProgram);
      await firstProgram.parseAsync(['ralph', 'verify', '--write-baseline', '--session', 'poc-cli'], { from: 'user' });
      expect(process.exitCode).toBe(1);
      expect(existsSync(join(dir, 'cli_marker.txt'))).toBe(false);
      const shown = [...logSpy.mock.calls, ...errorSpy.mock.calls].map((args) => args.join(' ')).join('\n');
      const code = approvalCodeFrom(shown);

      process.exitCode = undefined;
      const secondProgram = new Command();
      secondProgram.exitOverride();
      ralphCommand(secondProgram);
      await secondProgram.parseAsync(['ralph', 'verify', '--write-baseline', '--approve', code, '--session', 'poc-cli'], { from: 'user' });
      expect(process.exitCode ?? 0).toBe(0);
      expect(existsSync(join(dir, 'cli_marker.txt'))).toBe(true);
    } finally {
      process.chdir(previousCwd);
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe('ralph verify approval code and safe command display', () => {
  it('refuses an outdated code when the list changes between display and approval and prints the current code', () => {
    const dir = repo();
    const first = 'echo FIRST > first_marker.txt';
    writePrd(dir, [first]);
    const shown = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-outdated' }, dir));
    expect(shown.code).toBe(1);
    expect(existsSync(join(dir, 'first_marker.txt'))).toBe(false);
    const oldCode = approvalCodeFrom(shown.output);

    const second = 'echo SECOND > second_marker.txt';
    writePrd(dir, [second]);
    const refused = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-outdated', approve: oldCode }, dir));
    expect(refused.code).toBe(1);
    expect(existsSync(join(dir, 'second_marker.txt'))).toBe(false);
    expect(refused.output).toContain(second);
    const currentCode = approvalCodeFrom(refused.output);
    expect(currentCode).not.toBe(oldCode);

    const accepted = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-outdated', approve: currentCode }, dir));
    expect(accepted.code).toBe(0);
    expect(existsSync(join(dir, 'second_marker.txt'))).toBe(true);
  });

  it('refuses a wrong approval code, runs nothing, and prints the current commands and code', () => {
    const dir = repo();
    const command = 'echo WRONG_CODE > wrong_marker.txt';
    writePrd(dir, [command]);
    const shown = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-wrong-code' }, dir));
    const currentCode = approvalCodeFrom(shown.output);
    const wrongCode = `${currentCode.slice(0, -1)}${currentCode.endsWith('0') ? '1' : '0'}`;

    const refused = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-wrong-code', approve: wrongCode }, dir));
    expect(refused.code).toBe(1);
    expect(existsSync(join(dir, 'wrong_marker.txt'))).toBe(false);
    expect(refused.output).toContain(command);
    expect(refused.output).toContain(currentCode);
    expect(refused.output).toMatch(/--approve\s+[0-9a-f]{12}/i);
  });

  it('refuses --approve without a code in the API and through the CLI', async () => {
    const dir = repo();
    const command = 'echo MISSING_CODE > missing_marker.txt';
    writePrd(dir, [command]);

    const missing = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-missing-code', approve: true }, dir));
    expect(missing.code).toBe(1);
    expect(existsSync(join(dir, 'missing_marker.txt'))).toBe(false);
    expect(missing.output).toContain(command);
    expect(approvalCodeFrom(missing.output)).toMatch(/^[0-9a-f]{12}$/i);

    const previousCwd = process.cwd();
    const program = new Command();
    program.exitOverride();
    ralphCommand(program);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.chdir(dir);
    try {
      process.exitCode = undefined;
      await program.parseAsync(['ralph', 'verify', '--write-baseline', '--approve', '--session', 'poc-missing-code-cli'], { from: 'user' });
      expect(process.exitCode).toBe(1);
      expect(existsSync(join(dir, 'missing_marker.txt'))).toBe(false);
      const output = [...logSpy.mock.calls, ...errorSpy.mock.calls].map((args) => args.join(' ')).join('\n');
      expect(output).toContain(command);
      expect(approvalCodeFrom(output)).toMatch(/^[0-9a-f]{12}$/i);
    } finally {
      process.chdir(previousCwd);
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('escapes terminal controls, newlines, carriage returns and invisible bidi characters in command output', () => {
    const dir = repo();
    const command = 'echo SAFE\u202e\u200b\x1b[31m\r\nFAKE';
    writePrd(dir, [command]);

    const refused = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-escape' }, dir));
    expect(refused.code).toBe(1);
    expect(refused.output).toContain('\\u202e');
    expect(refused.output).toContain('\\u{200b}');
    expect(refused.output).toContain('\\x1b');
    expect(refused.output).toContain('\\x0d');
    expect(refused.output).toContain('\\x0a');
    expect(refused.output).not.toContain('\u202e');
    expect(refused.output).not.toContain('\u200b');
    expect(refused.output).not.toContain('\x1b');
    const commandLines = refused.output.split('\n').filter((line) => line.includes('echo SAFE'));
    expect(commandLines).toHaveLength(1);
    expect(commandLines[0]).toContain('\\x0a');

    const jsonRefused = capture(() => ralphVerify({ json: true, writeBaseline: true, session: 'poc-escape-json' }, dir));
    expect(jsonRefused.code).toBe(1);
    expect(jsonRefused.output).toContain('\\u202e');
    expect(jsonRefused.output).not.toContain('\u202e');
    const parsed = jsonFrom(jsonRefused.output);
    expect(parsed.refusedCommands).toEqual([command.replace(/\u202e/g, '\\u202e').replace(/\u200b/g, '\\u{200b}').replace(/\x1b/g, '\\x1b').replace(/\r/g, '\\x0d').replace(/\n/g, '\\x0a')]);
    expect(parsed.refusedCommandsRaw).toEqual([command]);
  });

  it('includes the approval code in JSON output for a refusal', () => {
    const dir = repo();
    const command = 'echo JSON_REFUSAL > json_marker.txt';
    writePrd(dir, [command]);

    const refused = capture(() => ralphVerify({ json: true, writeBaseline: true, session: 'poc-json' }, dir));
    expect(refused.code).toBe(1);
    expect(existsSync(join(dir, 'json_marker.txt'))).toBe(false);
    const parsed = jsonFrom(refused.output);
    expect(parsed.approvalCode).toMatch(/^[0-9a-f]{12}$/i);
    expect(parsed.refusedCommands).toEqual([command]);
    expect(String(parsed.error)).toContain('--approve');
    expect(refused.output).toContain(String(parsed.approvalCode));

    const wrong = capture(() => ralphVerify({ json: true, writeBaseline: true, session: 'poc-json', approve: String(parsed.approvalCode).endsWith('0') ? `${String(parsed.approvalCode).slice(0, -1)}1` : `${String(parsed.approvalCode).slice(0, -1)}0` }, dir));
    expect(wrong.code).toBe(1);
    expect(existsSync(join(dir, 'json_marker.txt'))).toBe(false);
    const wrongParsed = jsonFrom(wrong.output);
    expect(wrongParsed.approvalCode).toBe(parsed.approvalCode);
    expect(String(wrongParsed.error)).toContain(String(parsed.approvalCode));
  });

  it('refuses repository commands under OMC_SECURITY=strict until approved with the current code', () => {
    process.env.OMC_SECURITY = 'strict';
    const dir = repo();
    const command = 'echo STRICT_CODE > strict_code_marker.txt';
    writePrd(dir, [command]);

    const refused = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-strict-code' }, dir));
    expect(refused.code).toBe(1);
    expect(existsSync(join(dir, 'strict_code_marker.txt'))).toBe(false);
    expect(refused.output).toContain('OMC_SECURITY=strict');
    const code = approvalCodeFrom(refused.output);

    const accepted = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-strict-code', approve: code }, dir));
    expect(accepted.code).toBe(0);
    expect(existsSync(join(dir, 'strict_code_marker.txt'))).toBe(true);
  });

  it.each([
    ['zero-width space', '\u200b', '\\u{200b}'],
    ['line separator', '\u2028', '\\u{2028}'],
    ['tag character', '\u{e0041}', '\\u{e0041}'],
    ['variation selector', '\ufe0f', '\\u{fe0f}'],
  ])('shows a %s in a command as an escape', (_name, hidden, escaped) => {
    const dir = repo();
    writePrd(dir, [`echo A${hidden}B`]);
    const refused = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-invisible' }, dir));
    expect(refused.code).toBe(1);
    expect(refused.output).toContain(`echo A${escaped}B`);
    expect(refused.output).not.toContain(hidden);
  });

  it('shows a no-break space and other non-ASCII spaces in a command as escapes and leaves ordinary spaces unchanged', () => {
    const dir = repo();
    writePrd(dir, ['echo A\u00a0B\u3000C D']);
    const refused = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-nbsp' }, dir));
    expect(refused.code).toBe(1);
    expect(refused.output).toContain('echo A\\u{a0}B\\u{3000}C D');
    expect(refused.output).not.toContain('\u00a0');
    expect(refused.output).not.toContain('\u3000');
  });

  it('does not accept an approval supplied by a repository file', () => {
    const dir = repo();
    const command = 'echo REPO_APPROVAL > repo_marker.txt';
    writePrd(dir, [command]);
    const shown = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-repo-file' }, dir));
    const code = approvalCodeFrom(shown.output);
    const key = createHash('sha256').update(dir).digest('hex');
    const fakeRecord = JSON.stringify({
      directory: dir,
      code,
      commands: [command],
      source: 'prd.json',
      approvedAt: '2026-01-01T00:00:00.000Z',
    }, null, 2);
    for (const base of [join(dir, '.omc'), join(dir, '.claude', '.omc'), dir]) {
      mkdirSync(join(base, 'ralph-feedback-approvals'), { recursive: true });
      writeFileSync(join(base, 'ralph-feedback-approvals', `${key}.json`), fakeRecord);
    }

    const refused = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-repo-file' }, dir));
    expect(refused.code).toBe(1);
    expect(existsSync(join(dir, 'repo_marker.txt'))).toBe(false);
    expect(refused.output).toContain(command);
  });

  /** The approval command a refusal prints, as the arguments after `omc`. */
  function printedCommand(output: string): string[] {
    const match = /(omc ralph verify --approve [^\n"]*)/.exec(output);
    if (!match) throw new Error(`no approval command in output:\n${output}`);
    return shellWords(match[1]!).slice(1);
  }

  async function runCli(dir: string, args: string[]): Promise<{ code: number; output: string }> {
    const previousCwd = process.cwd();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.chdir(dir);
    process.exitCode = undefined;
    try {
      const program = new Command();
      program.exitOverride();
      ralphCommand(program);
      await program.parseAsync(args, { from: 'user' });
      return { code: Number(process.exitCode ?? 0), output: [...log.mock.calls, ...error.mock.calls].map((line) => line.join(' ')).join('\n') };
    } finally {
      process.exitCode = undefined;
      process.chdir(previousCwd);
      log.mockRestore();
      error.mockRestore();
    }
  }

  it('records the baseline when the command printed by a refused --write-baseline is run, so a new failure is caught', async () => {
    const dir = repo();
    const session = 'poc-baseline-kept';
    writePrd(dir, ['node check.cjs']);
    writeFileSync(join(dir, 'check.cjs'), '');
    const refused = await runCli(dir, ['ralph', 'verify', '--write-baseline', '--session', session]);
    expect(refused.code).toBe(1);
    const printed = printedCommand(refused.output);

    expect((await runCli(dir, printed)).code).toBe(0);
    expect(existsSync(join(dir, '.omc', 'state', 'sessions', session, 'feedback-baseline.json'))).toBe(true);
    expect((await runCli(dir, ['ralph', 'verify', '--session', session])).code).toBe(0);

    writeFileSync(join(dir, 'check.cjs'), "console.error('FAIL src/new.test.ts > new failure'); process.exit(1);");
    expect((await runCli(dir, ['ralph', 'verify', '--session', session])).code).toBe(1);
  });

  it('keeps the options of the refused call in every refusal, and adds none', async () => {
    const dir = repo();
    writePrd(dir, ['echo first']);
    const base = ['ralph', 'verify', '--session', 'poc-options'];
    const options = ['--write-baseline', '--timeout', '90', '--fresh'];
    const expectKept = async (extra: string[]): Promise<string> => {
      const refused = await runCli(dir, [...base, ...options, ...extra]);
      expect(refused.code).toBe(1);
      const code = approvalCodeFrom(refused.output);
      expect(printedCommand(refused.output)).toEqual(['ralph', 'verify', '--approve', code, '--session', 'poc-options', ...options]);
      return code;
    };
    const code = await expectKept([]);
    await expectKept(['--approve']);
    await expectKept(['--approve', '000000000000']);
    expect((await runCli(dir, [...base, ...options, '--approve', code])).code).toBe(0);
    writePrd(dir, ['echo second']);
    await expectKept([]);

    const plain = await runCli(dir, base);
    expect(plain.code).toBe(1);
    expect(printedCommand(plain.output)).toEqual(['ralph', 'verify', '--approve', approvalCodeFrom(plain.output), '--session', 'poc-options']);
    const json = await runCli(dir, [...base, '--json']);
    expect(String(jsonFrom(json.output).error)).toContain('--session poc-options --json');

    // A blank --timeout means the default, so the printed command leaves it out.
    const blank = await runCli(dir, [...base, '--timeout', '']);
    expect(printedCommand(blank.output)).toEqual(['ralph', 'verify', '--approve', approvalCodeFrom(blank.output), '--session', 'poc-options']);
  });

  it('prints the resolved --session in the approval command for a session-scoped PRD', async () => {
    const dir = repo();
    const session = '11111111-2222-4333-8444-555555555555';
    const command = 'echo SESSION_APPROVED > session_marker.txt';
    const sessionPrdPath = getSessionPrdPath(dir, session);
    mkdirSync(dirname(sessionPrdPath), { recursive: true });
    writeFileSync(sessionPrdPath, JSON.stringify({
      project: 'demo',
      branchName: 'main',
      description: 'demo',
      feedbackCommands: [command],
      userStories: [],
    }));
    const baselineFile = join(dir, '.omc', 'state', 'sessions', session, 'feedback-baseline.json');
    expect(existsSync(baselineFile)).toBe(false);
    const previousSession = process.env.OMC_SESSION_ID;
    delete process.env.OMC_SESSION_ID;
    try {
      const refused = capture(() => ralphVerify({ session, writeBaseline: true }, dir));
      expect(refused.code).toBe(1);
      expect(existsSync(join(dir, 'session_marker.txt'))).toBe(false);
      expect(refused.output).toContain(command);
      expect(refused.output).toContain(sessionPrdPath);
      const code = approvalCodeFrom(refused.output);
      const printed = `omc ralph verify --approve ${code} --session ${session}`;
      expect(refused.output).toContain(printed);

      const wrongCode = code.endsWith('0') ? `${code.slice(0, -1)}1` : `${code.slice(0, -1)}0`;
      const wrong = capture(() => ralphVerify({ session, writeBaseline: true, approve: wrongCode }, dir));
      expect(wrong.code).toBe(1);
      expect(wrong.output).toContain(printed);

      const previousCwd = process.cwd();
      process.chdir(dir);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const words = shellWords(printed);
        expect(words.slice(0, 3)).toEqual(['omc', 'ralph', 'verify']);
        const program = new Command();
        program.exitOverride();
        ralphCommand(program);
        process.exitCode = undefined;
        await program.parseAsync(words.slice(1), { from: 'user' });
        expect(process.exitCode ?? 0).toBe(0);
        expect(existsSync(join(dir, 'session_marker.txt'))).toBe(true);
      } finally {
        process.chdir(previousCwd);
        logSpy.mockRestore();
        errorSpy.mockRestore();
      }

      rmSync(join(dir, 'session_marker.txt'), { force: true });
      const original = capture(() => ralphVerify({ session, writeBaseline: true }, dir));
      expect(original.code).toBe(0);
      expect(existsSync(join(dir, 'session_marker.txt'))).toBe(true);
    } finally {
      if (previousSession === undefined) delete process.env.OMC_SESSION_ID;
      else process.env.OMC_SESSION_ID = previousSession;
    }
  });

  it('prints the session directory name that verify finds, as an unquoted --session value, on Windows and for POSIX shells', () => {
    const dir = repo();
    const session = 'poc-dir-name';
    writePrd(dir, ['echo SPACED > spaced_marker.txt']);
    const shown = capture(() => ralphVerify({ writeBaseline: true, session }, dir));
    const code = approvalCodeFrom(shown.output);
    expect(capture(() => ralphVerify({ writeBaseline: true, session, approve: code }, dir)).code).toBe(0);

    // The only baseline is found by its directory name, which is a valid session id, so the refusal prints it as --session.
    writePrd(dir, ['echo CHANGED > spaced_marker.txt']);

    const onWindows = withPlatform('win32', () => capture(() => ralphVerify({}, dir)));
    expect(onWindows.code).toBe(1);
    expect(onWindows.output).toContain(`--session ${session}`);

    const onPosix = capture(() => ralphVerify({}, dir));
    expect(onPosix.code).toBe(1);
    expect(onPosix.output).toContain(`--session ${session}`);
  });

  it('skips a session directory whose name is not a session id when it looks for the baseline', () => {
    const dir = repo();
    const session = 'poc-renamed';
    writePrd(dir, ['echo HIDDEN > hidden_marker.txt']);
    const shown = capture(() => ralphVerify({ writeBaseline: true, session }, dir));
    const code = approvalCodeFrom(shown.output);
    expect(capture(() => ralphVerify({ writeBaseline: true, session, approve: code }, dir)).code).toBe(0);
    // The approved run wrote the marker; remove it so the refused run below is the one that is checked.
    rmSync(join(dir, 'hidden_marker.txt'), { force: true });

    const sessionsRoot = join(dir, '.omc', 'state', 'sessions');
    renameSync(join(sessionsRoot, session), join(sessionsRoot, 'poc spaced'));
    writePrd(dir, ['echo CHANGED > hidden_marker.txt']);

    const refused = capture(() => ralphVerify({}, dir));
    expect(refused.code).toBe(1);
    expect(refused.output).toContain('omc ralph verify --approve');
    expect(refused.output).not.toContain('poc spaced');
    expect(existsSync(join(dir, 'hidden_marker.txt'))).toBe(false);
  });

  it('keeps AFK-pinned and loop-pinned commands running without PRD approval', () => {
    const dir = repo();
    writePrd(dir, ['echo PRD_SHOULD_NOT_RUN > prd_marker.txt']);
    process.env[RALPH_AFK_FEEDBACK_ENV] = JSON.stringify(['node -e "process.exit(0)"']);
    try {
      const afk = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-afk-pinned' }, dir));
      expect(afk.code).toBe(0);
      expect(existsSync(join(dir, 'prd_marker.txt'))).toBe(false);
    } finally {
      delete process.env[RALPH_AFK_FEEDBACK_ENV];
    }

    const loop = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-loop-pinned', trustedCommands: ['node -e "process.exit(0)"'] }, dir));
    expect(loop.code).toBe(0);
    expect(existsSync(join(dir, 'prd_marker.txt'))).toBe(false);
  });
});

describe('ralph verify approval store failures', () => {
  it.each([
    ['JSON null', () => 'null'],
    ['a record for another directory', (code: string, command: string) => JSON.stringify({ directory: '/elsewhere', code, commands: [command], source: 'prd.json', approvedAt: '2026-01-01T00:00:00.000Z' })],
    ['a record without an approval code', (_code: string, command: string, dir: string) => JSON.stringify({ directory: dir, commands: [command], source: 'prd.json', approvedAt: '2026-01-01T00:00:00.000Z' })],
    ['a record whose commands are not an array', (code: string, command: string, dir: string) => JSON.stringify({ directory: dir, code, commands: command, source: 'prd.json', approvedAt: '2026-01-01T00:00:00.000Z' })],
    ['a record with a non-string command', (code: string, _command: string, dir: string) => JSON.stringify({ directory: dir, code, commands: [123], source: 'prd.json', approvedAt: '2026-01-01T00:00:00.000Z' })],
  ])('refuses to run repository commands when the saved approval has %s', (_name, buildRecord) => {
    const dir = repo();
    const command = 'echo MALFORMED > malformed_marker.txt';
    writePrd(dir, [command]);
    const shown = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-malformed' }, dir));
    expect(shown.code).toBe(1);
    const code = approvalCodeFrom(shown.output);
    mkdirSync(join(configRoot, '.omc', 'ralph-feedback-approvals'), { recursive: true });
    writeFileSync(approvalPathFor(dir), buildRecord(code, command, dir));

    const refused = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-malformed' }, dir));
    expect(refused.code).toBe(1);
    expect(existsSync(join(dir, 'malformed_marker.txt'))).toBe(false);
    expect(refused.output).toContain(command);
    expect(refused.output).toContain('are not approved');
    expect(refused.output).not.toContain('changed since they were approved');

    const accepted = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-malformed', approve: code }, dir));
    expect(accepted.code).toBe(0);
    expect(existsSync(join(dir, 'malformed_marker.txt'))).toBe(true);
  });

  it('names the file and says it could not be read when the saved approval is not valid JSON', () => {
    const dir = repo();
    const command = 'echo BROKEN_JSON > broken_json_marker.txt';
    writePrd(dir, [command]);
    const shown = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-broken-json' }, dir));
    const code = approvalCodeFrom(shown.output);
    mkdirSync(join(configRoot, '.omc', 'ralph-feedback-approvals'), { recursive: true });
    writeFileSync(approvalPathFor(dir), 'not valid json');

    const refused = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-broken-json' }, dir));
    expect(refused.code).toBe(1);
    expect(existsSync(join(dir, 'broken_json_marker.txt'))).toBe(false);
    expect(refused.output).toContain(approvalPathFor(dir));
    expect(refused.output).toContain('could not be read');
    expect(refused.output).toContain('are not approved');

    const accepted = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-broken-json', approve: code }, dir));
    expect(accepted.code).toBe(0);
    expect(existsSync(join(dir, 'broken_json_marker.txt'))).toBe(true);
  });

  it('keeps the plain refusal when no approval has been saved', () => {
    const dir = repo();
    writePrd(dir, ['echo NO_STORE > no_store_marker.txt']);

    const refused = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-no-store' }, dir));
    expect(refused.code).toBe(1);
    expect(refused.output).toContain('are not approved');
    expect(refused.output).not.toContain('could not be read');
  });

  it('refuses approval and runs nothing when the approval store cannot be written', () => {
    const dir = repo();
    const command = 'echo STORE_FAIL > store_fail_marker.txt';
    writePrd(dir, [command]);
    const shown = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-store-fail' }, dir));
    expect(shown.code).toBe(1);
    const code = approvalCodeFrom(shown.output);

    // A regular file where the approval directory belongs makes every approval write fail.
    const storeDir = join(configRoot, '.omc', 'ralph-feedback-approvals');
    mkdirSync(join(configRoot, '.omc'), { recursive: true });
    writeFileSync(storeDir, 'not a directory');

    const refused = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-store-fail', approve: code }, dir));
    expect(refused.code).toBe(1);
    expect(existsSync(join(dir, 'store_fail_marker.txt'))).toBe(false);
    expect(refused.output).toContain('could not record approval');
    expect(refused.output).toContain(storeDir);
    expect(refused.output).toContain(`${approvalPathFor(dir)}: ENOTDIR)`);
    expect(refused.output).toContain(code);

    const jsonRefused = capture(() => ralphVerify({ json: true, writeBaseline: true, session: 'poc-store-fail', approve: code }, dir));
    expect(jsonRefused.code).toBe(1);
    expect(existsSync(join(dir, 'store_fail_marker.txt'))).toBe(false);
    const parsed = jsonFrom(jsonRefused.output);
    expect(String(parsed.error)).toContain('could not record approval');
    expect(String(parsed.error)).toContain(storeDir);
    expect(String(parsed.error)).toContain(`${approvalPathFor(dir)}: ENOTDIR)`);
    expect(parsed.approvalCode).toBe(code);
    expect(parsed.refusedCommands).toEqual([command]);
    expect(parsed.refusedCommandsRaw).toEqual([command]);
    expect(parsed.commands).toEqual([]);

    rmSync(storeDir, { force: true });
    const accepted = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-store-fail', approve: code }, dir));
    expect(accepted.code).toBe(0);
    expect(existsSync(join(dir, 'store_fail_marker.txt'))).toBe(true);
  });

  it('names the approval store by its absolute path when CLAUDE_CONFIG_DIR is relative', () => {
    const dir = repo();
    const command = 'echo RELATIVE_CONFIG > relative_config_marker.txt';
    writePrd(dir, [command]);
    const cwdRoot = realpathSync.native(tempDir('omc-ralph-relative-config-'));
    const previousCwd = process.cwd();
    process.env.CLAUDE_CONFIG_DIR = 'relative-config';
    process.chdir(cwdRoot);
    try {
      const shown = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-relative-config' }, dir));
      const code = approvalCodeFrom(shown.output);

      // A regular file where the approval directory belongs makes the approval write fail, and the refusal names the store.
      const configDir = join(cwdRoot, 'relative-config');
      const storeDir = join(configDir, '.omc', 'ralph-feedback-approvals');
      mkdirSync(join(configDir, '.omc'), { recursive: true });
      writeFileSync(storeDir, 'not a directory');

      const refused = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-relative-config', approve: code }, dir));
      expect(refused.code).toBe(1);
      expect(existsSync(join(dir, 'relative_config_marker.txt'))).toBe(false);
      expect(refused.output).toContain(storeDir);
      expect(refused.output).toContain(`${storeDir}${sep}`);
      expect(refused.output).toContain(': ENOTDIR)');
    } finally {
      process.chdir(previousCwd);
    }
  });
});
