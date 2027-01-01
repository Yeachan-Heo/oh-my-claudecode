/**
 * Without OMC_RESOURCES=1 the `resources` command is not registered, so `omc resources` must be an unknown command
 * and must not fall through to the default action, which would launch Claude with `resources` as its argument.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.OMC_CLI_SKIP_PARSE = '1';

const launchCommandMock = vi.fn(async () => {});

vi.mock('../launch.js', async () => {
  const actual = await vi.importActual<typeof import('../launch.js')>('../launch.js');
  return { ...actual, launchCommand: launchCommandMock };
});

const savedArgv = process.argv;
const savedResources = process.env.OMC_RESOURCES;

beforeEach(() => {
  launchCommandMock.mockClear();
  delete process.env.OMC_RESOURCES;
});

afterEach(() => {
  process.argv = savedArgv;
  if (savedResources === undefined) delete process.env.OMC_RESOURCES;
  else process.env.OMC_RESOURCES = savedResources;
  vi.restoreAllMocks();
});

describe('omc resources with the switch off', () => {
  it('is an unknown command and does not launch Claude', async () => {
    const argv = ['resources'];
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
    expect(errors.join('\n')).toContain("unknown command 'resources'");
    expect(launchCommandMock).not.toHaveBeenCalled();
  });
});
