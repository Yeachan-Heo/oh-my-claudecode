/**
 * Without OMC_REFINE=1 the `refine` command is not registered, so `omc refine ...` must be an unknown command
 * and must not fall through to the default action, which would launch Claude with the refine words as its arguments.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.OMC_CLI_SKIP_PARSE = '1';

const launchCommandMock = vi.fn(async () => {});

vi.mock('../launch.js', async () => {
  const actual = await vi.importActual<typeof import('../launch.js')>('../launch.js');
  return { ...actual, launchCommand: launchCommandMock };
});

const savedArgv = process.argv;
const savedRefine = process.env.OMC_REFINE;

beforeEach(() => {
  launchCommandMock.mockClear();
  delete process.env.OMC_REFINE;
});

afterEach(() => {
  process.argv = savedArgv;
  if (savedRefine === undefined) delete process.env.OMC_REFINE;
  else process.env.OMC_REFINE = savedRefine;
  vi.restoreAllMocks();
});

describe('omc refine with the switch off', () => {
  it.each([
    ['init', '--target', 'plan.md', '--profile', 'plan'],
    ['judge', 'RUN', 'p0', '--candidate', 'RUNDIR/original.md'],
  ])('is an unknown command and does not launch Claude: refine %s', async (...words) => {
    const argv = ['refine', ...words];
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
    expect(errors.join('\n')).toContain("unknown command 'refine'");
    expect(launchCommandMock).not.toHaveBeenCalled();
  });
});

describe('omc refine with the switch on', () => {
  it('registers the refine command, so the parser takes it before the default action', async () => {
    process.env.OMC_REFINE = '1';
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    expect(buildProgram().commands.map((command) => command.name())).toContain('refine');
  });
});

describe('other first words with the switch off', () => {
  it('still reach the default action, which launches Claude with them', async () => {
    process.argv = ['node', 'omc', 'the', 'auth', 'module'];
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    await buildProgram().parseAsync(['the', 'auth', 'module'], { from: 'user' });
    expect(launchCommandMock).toHaveBeenCalledWith(['the', 'auth', 'module']);
  });
});

describe('refine phase references', () => {
  it.each(['phase-2.md', 'phase-4.md', 'phase-5.md'])('%s names the OMC_REFINE=1 requirement before the first command', (file) => {
    const text = readFileSync(join(process.cwd(), 'skills', 'refine', 'references', file), 'utf8');
    const firstCommand = text.indexOf('omc refine');
    expect(firstCommand).toBeGreaterThan(-1);
    const switchMention = text.indexOf('OMC_REFINE=1');
    expect(switchMention).toBeGreaterThan(-1);
    expect(switchMention).toBeLessThan(firstCommand);
  });
});
