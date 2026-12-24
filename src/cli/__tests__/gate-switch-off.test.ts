/**
 * Without OMC_GRAPH_WAITS=1 the `gate` command is not registered, so `omc gate ...` must be an unknown command
 * and must not fall through to the default action, which would launch Claude with the gate words as its arguments.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.OMC_CLI_SKIP_PARSE = '1';

const launchCommandMock = vi.fn(async () => {});

vi.mock('../launch.js', async () => {
  const actual = await vi.importActual<typeof import('../launch.js')>('../launch.js');
  return { ...actual, launchCommand: launchCommandMock };
});

const savedArgv = process.argv;
const savedWaits = process.env.OMC_GRAPH_WAITS;

beforeEach(() => {
  launchCommandMock.mockClear();
  delete process.env.OMC_GRAPH_WAITS;
});

afterEach(() => {
  process.argv = savedArgv;
  if (savedWaits === undefined) delete process.env.OMC_GRAPH_WAITS;
  else process.env.OMC_GRAPH_WAITS = savedWaits;
  vi.restoreAllMocks();
});

describe('omc gate with the switch off', () => {
  it('is an unknown command and does not launch Claude', async () => {
    const argv = ['gate', 'check', '--runs-root', 'RUNS'];
    process.argv = ['node', 'omc', ...argv];
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      errors.push(parts.join(' '));
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);

    const { buildProgram } = await import('../index.js');
    await expect(buildProgram().parseAsync(argv, { from: 'user' })).rejects.toThrow('exit 1');

    expect(exit).toHaveBeenCalledWith(1);
    expect(errors.join('\n')).toContain("unknown command 'gate'");
    expect(launchCommandMock).not.toHaveBeenCalled();
  });
});

describe('omc gate with the switch on', () => {
  it('registers the gate command, so the parser takes it before the default action', async () => {
    process.env.OMC_GRAPH_WAITS = '1';
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    expect(buildProgram().commands.map((command) => command.name())).toContain('gate');
  });
});
