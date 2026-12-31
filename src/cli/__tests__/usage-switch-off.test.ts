/**
 * Without OMC_USAGE_REPORT=1 the `usage` command is not registered, so `omc usage ...` must be an unknown command
 * and must not fall through to the default action, which would launch Claude with the usage words as its arguments.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.OMC_CLI_SKIP_PARSE = '1';

const launchCommandMock = vi.fn(async () => {});

vi.mock('../launch.js', async () => {
  const actual = await vi.importActual<typeof import('../launch.js')>('../launch.js');
  return { ...actual, launchCommand: launchCommandMock };
});

const savedArgv = process.argv;
const savedUsageReport = process.env.OMC_USAGE_REPORT;

beforeEach(() => {
  launchCommandMock.mockClear();
  delete process.env.OMC_USAGE_REPORT;
});

afterEach(() => {
  process.argv = savedArgv;
  if (savedUsageReport === undefined) delete process.env.OMC_USAGE_REPORT;
  else process.env.OMC_USAGE_REPORT = savedUsageReport;
  vi.restoreAllMocks();
});

describe('omc usage with the switch off', () => {
  it.each([
    ['usage'],
    ['usage', '--since', '7d', '--by', 'day'],
  ])('is an unknown command and does not launch Claude: %s', async (...argv) => {
    process.argv = ['node', 'omc', ...argv];
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      errors.push(parts.join(' '));
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);

    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    await expect(buildProgram().parseAsync(argv, { from: 'user' })).rejects.toThrow('exit 1');

    expect(exit).toHaveBeenCalledWith(1);
    expect(errors.join('\n')).toContain("unknown command 'usage'");
    expect(launchCommandMock).not.toHaveBeenCalled();
  });
});

describe('omc usage arguments', () => {
  let tmp: string | undefined;
  afterEach(() => {
    if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
  });

  async function runUsage(by: string, since = '7d'): Promise<{ code: number; errors: string[]; printed: boolean }> {
    const { usageReportCommand } = await import('../commands/usage-report.js');
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
      errors.push(parts.join(' '));
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await usageReportCommand({ since, by });
    return { code, errors, printed: log.mock.calls.length > 0 };
  }

  it('exits 2 for a --since that is neither a duration nor a date', async () => {
    await expect(runUsage('day,project,agent', 'banana')).resolves.toEqual({
      code: 2,
      errors: ['omc usage: Invalid --since: banana'],
      printed: false,
    });
  });

  it('exits 2 for a --by name that is not a field', async () => {
    await expect(runUsage('day,bogus')).resolves.toEqual({
      code: 2,
      errors: ['omc usage: Unknown field: bogus'],
      printed: false,
    });
  });

  it('exits 2 for a malformed OMC_PRICING_FILE', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'omc-usage-cli-'));
    const file = join(tmp, 'prices.json');
    writeFileSync(file, '[]');
    const saved = process.env.OMC_PRICING_FILE;
    process.env.OMC_PRICING_FILE = file;
    try {
      await expect(runUsage('day,project,agent')).resolves.toEqual({
        code: 2,
        errors: ['omc usage: pricing file must be a JSON object keyed by model'],
        printed: false,
      });
    } finally {
      if (saved === undefined) delete process.env.OMC_PRICING_FILE;
      else process.env.OMC_PRICING_FILE = saved;
    }
  });
});

describe('omc usage with the switch on', () => {
  it('registers the usage command, so the parser takes it before the default action', async () => {
    process.env.OMC_USAGE_REPORT = '1';
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    expect(buildProgram().commands.map((command) => command.name())).toContain('usage');
  });
});
