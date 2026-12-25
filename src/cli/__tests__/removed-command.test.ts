import { Command } from 'commander';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removedCommand } from '../removed-command.js';

const originalSkipParse = process.env.OMC_CLI_SKIP_PARSE;

describe('removedCommand', () => {
  let output: string[];
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    output = [];
    process.exitCode = undefined;
    errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      output.push(args.map(String).join(' '));
    });
    logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      output.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    errorSpy.mockRestore();
    logSpy.mockRestore();
    process.exitCode = undefined;
  });

  afterAll(() => {
    if (originalSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
    else process.env.OMC_CLI_SKIP_PARSE = originalSkipParse;
  });

  it('prints one line with the replacement and exits with code 1 when the command runs', async () => {
    const program = new Command();
    removedCommand(program, 'sparkshell', 'Run the command with plain Bash.');

    expect(program.commands.map((cmd) => cmd.name())).toContain('sparkshell');
    await program.parseAsync(['sparkshell', 'ls'], { from: 'user' });

    expect(output.join('')).toContain('`omc sparkshell` was removed. Run the command with plain Bash.');
    expect(process.exitCode).toBe(1);
  });

  it('omc config-star-reminder prints the removal line through buildProgram and exits with code 1', async () => {
    process.env.OMC_CLI_SKIP_PARSE = '1';
    vi.resetModules();
    const { buildProgram } = await import('../index.js');

    await buildProgram().parseAsync(['node', 'omc', 'config-star-reminder', 'on']);

    expect(output.join('')).toContain('`omc config-star-reminder` was removed.');
    expect(output.join('')).not.toContain('Claude');
    expect(process.exitCode).toBe(1);
  });
});
