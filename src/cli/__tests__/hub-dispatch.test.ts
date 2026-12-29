import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let originalSkipParse: string | undefined;
let originalHub: string | undefined;

beforeAll(() => {
  originalSkipParse = process.env.OMC_CLI_SKIP_PARSE;
  process.env.OMC_CLI_SKIP_PARSE = '1';
  originalHub = process.env.OMC_HUB;
  delete process.env.OMC_HUB;
});

afterAll(() => {
  if (originalSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
  else process.env.OMC_CLI_SKIP_PARSE = originalSkipParse;
  if (originalHub !== undefined) process.env.OMC_HUB = originalHub;
});

describe('omc hub dispatch', () => {
  it('runs hubCommand for hub serve, so without OMC_HUB it prints the hub message', async () => {
    const { buildProgram } = await import('../index.js');
    const errors: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    const previousExitCode = process.exitCode;
    try {
      await buildProgram().parseAsync(['node', 'omc', 'hub', 'serve']);
      expect(errors.join('\n')).toContain('omc hub serve is off: set OMC_HUB=1 to serve the hub');
      expect(process.exitCode).toBe(1);
    } finally {
      errorSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });
});
