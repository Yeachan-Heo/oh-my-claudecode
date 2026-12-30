import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Command } from 'commander';

import { ralphCommand, ralphVerify } from '../commands/ralph.js';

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

    const approved = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-1', approve: true }, dir));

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
    expect(capture(() => ralphVerify({ writeBaseline: true, session: 'poc-change', approve: true }, dir)).code).toBe(0);
    expect(existsSync(join(dir, 'first_marker.txt'))).toBe(true);

    const changed = 'echo SECOND > second_marker.txt';
    writePrd(dir, [changed]);

    const refused = capture(() => ralphVerify({ session: 'poc-change' }, dir));
    expect(refused.code).toBe(1);
    expect(existsSync(join(dir, 'second_marker.txt'))).toBe(false);
    expect(refused.output).toContain(changed);
    expect(refused.output).toContain('changed since they were approved');

    const accepted = capture(() => ralphVerify({ session: 'poc-change', approve: true }, dir));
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

    const accepted = capture(() => ralphVerify({ writeBaseline: true, session: 'poc-strict', approve: true }, dir));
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
    const program = new Command();
    program.exitOverride();
    ralphCommand(program);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.chdir(dir);
    try {
      await program.parseAsync(['ralph', 'verify', '--write-baseline', '--approve', '--session', 'poc-cli'], { from: 'user' });
      expect(process.exitCode ?? 0).toBe(0);
      expect(existsSync(join(dir, 'cli_marker.txt'))).toBe(true);
    } finally {
      process.chdir(previousCwd);
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
