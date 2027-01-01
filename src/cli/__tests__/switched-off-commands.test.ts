/**
 * The commands registered only with their switch are unknown commands while it is off: each is refused with
 * "unknown command" and does not launch Claude with its words as the prompt. With the switches on, each one is registered.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.OMC_CLI_SKIP_PARSE = '1';

const launchCommandMock = vi.fn(async () => {});

vi.mock('../launch.js', async () => {
  const actual = await vi.importActual<typeof import('../launch.js')>('../launch.js');
  return { ...actual, launchCommand: launchCommandMock };
});

/** Each command with the switch that registers it. */
const SWITCHES: Record<string, string> = {
  'integration-branch': 'OMC_INTEGRATION_BRANCH',
  cron: 'OMC_CRON',
  'team-report': 'OMC_TEAM_REPORT',
  tracker: 'OMC_TRACKER',
  plans: 'OMC_PLANS',
  mobile: 'OMC_MOBILE',
  refine: 'OMC_REFINE',
  gate: 'OMC_GRAPH_WAITS',
  board: 'OMC_BOARD',
};

const savedArgv = process.argv;
const savedSwitches = Object.fromEntries(Object.values(SWITCHES).map((key) => [key, process.env[key]]));

beforeEach(() => {
  launchCommandMock.mockClear();
  for (const key of Object.values(SWITCHES)) delete process.env[key];
});

afterEach(() => {
  process.argv = savedArgv;
  for (const [key, value] of Object.entries(savedSwitches)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
});

describe('switched-off commands', () => {
  it.each(Object.keys(SWITCHES))('omc %s with its switch off is an unknown command and does not launch Claude', async (name) => {
    const argv = [name, 'status'];
    process.argv = ['node', 'omc', ...argv];
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      errors.push(parts.join(' '));
    });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);

    const { buildProgram } = await import('../index.js');
    expect(buildProgram().commands.map((command) => command.name())).not.toContain(name);
    await expect(buildProgram().parseAsync(argv, { from: 'user' })).rejects.toThrow('exit 1');

    expect(errors.join('\n')).toContain(`unknown command '${name}'`);
    expect(launchCommandMock).not.toHaveBeenCalled();
  });
});

describe('switched-on commands', () => {
  it('registers every one of them when its switch is on', async () => {
    for (const key of Object.values(SWITCHES)) process.env[key] = '1';
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    const names = buildProgram().commands.map((command) => command.name());
    expect(names).toEqual(expect.arrayContaining(Object.keys(SWITCHES)));
  }, 60_000);
});
