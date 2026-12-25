import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removedCommand } from '../removed-command.js';

describe('removedCommand', () => {
  let output: string[];
  let previousExitCode: typeof process.exitCode;

  beforeEach(() => {
    output = [];
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      output.push(args.map(String).join(' '));
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      output.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = previousExitCode;
  });

  it('registers the command name and prints the migration sentence on stderr', async () => {
    const program = new Command();
    removedCommand(program, 'gui', 'Use `claude mcp add` instead.');

    expect(program.commands.map((cmd) => cmd.name())).toContain('gui');

    await program.parseAsync(['gui'], { from: 'user' });

    expect(output.join('')).toContain('Use `claude mcp add` instead.');
  });

  it('sets the exit code to 1 so scripts see that the command did not run', async () => {
    const program = new Command();
    removedCommand(program, 'sparkshell', 'Run the command with plain Bash.');

    await program.parseAsync(['sparkshell', 'ls'], { from: 'user' });

    expect(process.exitCode).toBe(1);
  });
});
