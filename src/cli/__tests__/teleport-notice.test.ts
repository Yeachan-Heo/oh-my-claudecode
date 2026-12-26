import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Teleport still works after the removal notice was added. The notice goes to stderr (console.error), so stdout
// (console.log) keeps the --json output of `omc teleport` exactly as before. The notice comes from one parent
// preAction hook, which Commander runs for `teleport <ref>`, `list` and `remove` alike.
const mocks = vi.hoisted(() => ({
  teleportCommand: vi.fn(),
  teleportListCommand: vi.fn(),
  teleportRemoveCommand: vi.fn(),
}));

vi.mock('../commands/teleport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../commands/teleport.js')>()),
  teleportCommand: mocks.teleportCommand,
  teleportListCommand: mocks.teleportListCommand,
  teleportRemoveCommand: mocks.teleportRemoveCommand,
}));

const NOTICE = 'omc teleport is removed in the next major release';

const originalSkipParse = process.env.OMC_CLI_SKIP_PARSE;
process.env.OMC_CLI_SKIP_PARSE = '1';

async function parse(args: string[]): Promise<void> {
  vi.resetModules();
  const { buildProgram } = await import('../index.js');
  await buildProgram().parseAsync(['node', 'omc', ...args]);
}

describe('omc teleport removal notice', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mocks.teleportCommand.mockReset();
    mocks.teleportListCommand.mockReset();
    mocks.teleportRemoveCommand.mockReset();
    process.exitCode = undefined;
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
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

  it('writes the notice to stderr and keeps the --json stdout of `teleport <ref>` unchanged', async () => {
    const result = { success: false, error: 'no such worktree' };
    mocks.teleportCommand.mockResolvedValue(result);

    await parse(['teleport', '#123', '--json']);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0][0]).toContain(NOTICE);
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify({ success: false, error: result.error }));
    expect(logSpy.mock.calls.flat().join('')).not.toContain(NOTICE);
    expect(process.exitCode).toBe(1);
  });

  it('writes the notice to stderr once for `teleport list` and adds nothing to stdout', async () => {
    mocks.teleportListCommand.mockResolvedValue(undefined);

    await parse(['teleport', 'list', '--json']);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0][0]).toContain(NOTICE);
    expect(mocks.teleportListCommand).toHaveBeenCalledWith({ json: true });
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('writes the notice to stderr once for `teleport remove` and adds nothing to stdout', async () => {
    mocks.teleportRemoveCommand.mockResolvedValue(0);

    await parse(['teleport', 'remove', 'my-worktree', '--json']);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0][0]).toContain(NOTICE);
    expect(mocks.teleportRemoveCommand).toHaveBeenCalledWith('my-worktree', expect.objectContaining({ json: true }));
    expect(logSpy).not.toHaveBeenCalled();
  });
});
