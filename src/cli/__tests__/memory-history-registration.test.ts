import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { memoryHistoryCommand } = vi.hoisted(() => ({ memoryHistoryCommand: vi.fn(async () => 0) }));

// The mock replaces only the history command, so the real program is built with its other commands.
vi.mock('../commands/memory.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/memory.js')>()),
  memoryHistoryCommand,
}));

const originalSkipParse = process.env.OMC_CLI_SKIP_PARSE;

beforeAll(() => {
  process.env.OMC_CLI_SKIP_PARSE = '1';
});

afterAll(() => {
  if (originalSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
  else process.env.OMC_CLI_SKIP_PARSE = originalSkipParse;
});

describe('omc memory history registration', () => {
  it('passes --as-of and --known-as-of to the command as separate options', async () => {
    const { buildProgram } = await import('../index.js');
    const program = buildProgram();

    await program.parseAsync([
      'node',
      'omc',
      'memory',
      'history',
      'rate',
      '--known-as-of',
      '2026-01-09T00:00:00.000Z',
      '--as-of',
      '2026-02-01T00:00:00.000Z',
    ]);

    expect(memoryHistoryCommand).toHaveBeenCalledWith(expect.any(String), 'rate', {
      asOf: '2026-02-01T00:00:00.000Z',
      knownAsOf: '2026-01-09T00:00:00.000Z',
    });
  });
});
