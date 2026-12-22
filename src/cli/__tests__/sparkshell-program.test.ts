import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `omc sparkshell` wraps any command: Commander must not read the wrapped command's -h or --help as its own help request,
// and must keep a `--` that belongs to the wrapped command.
const mocks = vi.hoisted(() => ({
  sparkshellCommand: vi.fn(),
}));

vi.mock('../commands/sparkshell.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/sparkshell.js')>()),
  sparkshellCommand: mocks.sparkshellCommand,
}));

const originalSkipParse = process.env.OMC_CLI_SKIP_PARSE;
process.env.OMC_CLI_SKIP_PARSE = '1';

async function parse(args: string[]): Promise<void> {
  vi.resetModules();
  const { buildProgram } = await import('../index.js');
  await buildProgram().parseAsync(['node', 'omc', ...args]);
}

/** The arguments the program hands to sparkshellCommand, exactly as typed after `sparkshell`. */
function handedArgs(): string[] {
  expect(mocks.sparkshellCommand).toHaveBeenCalledTimes(1);
  const [args] = mocks.sparkshellCommand.mock.calls[0] as [string[]];
  return args;
}

describe('omc sparkshell through the real program', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mocks.sparkshellCommand.mockReset();
    mocks.sparkshellCommand.mockResolvedValue(0);
    // Commander ends the process after it prints help; a throw here makes such a run fail instead of exiting the worker.
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as () => never);
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    stdoutSpy.mockRestore();
  });

  afterAll(() => {
    if (originalSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
    else process.env.OMC_CLI_SKIP_PARSE = originalSkipParse;
  });

  it('hands the wrapped command with its -h flag to sparkshell, not Commander help', async () => {
    await parse(['sparkshell', '--model', 'haiku', '--', 'df', '-h']);

    expect(handedArgs()).toEqual(['--model', 'haiku', '--', 'df', '-h']);
  });

  it('hands a wrapped command with --help to sparkshell when no option comes before it', async () => {
    await parse(['sparkshell', 'df', '--help']);

    expect(handedArgs()).toEqual(['df', '--help']);
  });

  it('hands --help given before the command to sparkshell, which prints its own usage', async () => {
    await parse(['sparkshell', '--help']);

    expect(handedArgs()).toEqual(['--help']);
  });

  it('keeps a -- that belongs to the wrapped command, after the command has started', async () => {
    await parse(['sparkshell', 'git', 'checkout', '--', 'README.md']);

    expect(handedArgs()).toEqual(['git', 'checkout', '--', 'README.md']);
  });

  it('keeps a -- of the wrapped command when the separator before the command is given', async () => {
    await parse(['sparkshell', '--', 'npm', 'run', 'test', '--', '--watch']);

    expect(handedArgs()).toEqual(['npm', 'run', 'test', '--', '--watch']);
  });
});
