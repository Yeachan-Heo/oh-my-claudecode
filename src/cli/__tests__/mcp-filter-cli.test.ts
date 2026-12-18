import { afterAll, describe, expect, it } from 'vitest';

const originalSkipParse = process.env.OMC_CLI_SKIP_PARSE;
process.env.OMC_CLI_SKIP_PARSE = '1';

afterAll(() => {
  if (originalSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
  else process.env.OMC_CLI_SKIP_PARSE = originalSkipParse;
});

describe('omc mcp-filter registration', () => {
  it('is registered on the main program with a --config option', async () => {
    const { buildProgram } = await import('../index.js');
    const command = buildProgram().commands.find((candidate) => candidate.name() === 'mcp-filter');
    expect(command).toBeDefined();
    expect(command?.options.map((option) => option.long)).toContain('--config');
  });
});
