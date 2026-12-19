import { afterAll, describe, expect, it, vi } from 'vitest';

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

describe('omc mcp-filter --config', () => {
  it('exits 2 with an error, and starts no server, when the named config file does not exist', async () => {
    const { mcpFilterCommand } = await import('../mcp-filter.js');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const savedExitCode = process.exitCode;
    try {
      await mcpFilterCommand().parseAsync(['--config', '/nonexistent-omc-dir/mcp-payload-filter.json', '--', 'omc-no-such-server'], { from: 'user' });
      expect(process.exitCode).toBe(2);
      expect(errorSpy.mock.calls.map((call) => String(call[0])).join('\n')).toContain('config file not found');
    } finally {
      process.exitCode = savedExitCode;
      errorSpy.mockRestore();
    }
  });
});
