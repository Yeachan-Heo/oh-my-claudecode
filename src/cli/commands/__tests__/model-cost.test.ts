import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { modelCostCommand } from '../model-cost.js';

const pad = (n: number) => String(n).padStart(2, '0');
const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const FIXTURE = {
  provider: 'codex',
  daily: [
    {
      date: '2026-12-14',
      modelBreakdowns: [
        { modelName: 'gpt-5.5', cost: 1.25 },
        { modelName: 'gpt-5.5-mini', cost: 0.1 },
      ],
    },
    {
      date: '2026-12-15',
      modelBreakdowns: [{ modelName: 'gpt-5.5', cost: 2.5 }],
    },
  ],
};

describe('omc model-cost', () => {
  let dir: string;
  let savedPath: string | undefined;
  let out: string[];
  let err: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-model-cost-'));
    savedPath = process.env.PATH;
    process.env.OMC_MODEL_COST = '1';
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { err.push(args.map(String).join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.OMC_MODEL_COST;
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  });

  function writeInput(name: string, payload: unknown): string {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(payload));
    return path;
  }

  function printed(): string {
    return out.join('\n');
  }

  function errors(): string {
    return err.join('\n');
  }

  /** A fake `codexbar` on PATH: it records its arguments and prints the payload. */
  function fakeCodexbar(payload: unknown): string {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const argsFile = join(dir, 'args.txt');
    const payloadFile = join(dir, 'payload.json');
    writeFileSync(payloadFile, JSON.stringify(payload));
    const script = join(bin, 'codexbar');
    writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\ncat '${payloadFile}'\n`);
    chmodSync(script, 0o755);
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`;
    return argsFile;
  }

  it('is off without OMC_MODEL_COST=1: exit 2 with a message', async () => {
    delete process.env.OMC_MODEL_COST;
    const input = writeInput('cost.json', FIXTURE);

    await expect(modelCostCommand({ input })).resolves.toBe(2);
    expect(errors()).toContain('OMC_MODEL_COST=1');
    expect(printed()).toBe('');
  });

  it('reports the current model, its total and its latest day as JSON', async () => {
    const input = writeInput('cost.json', FIXTURE);

    await expect(modelCostCommand({ input, format: 'json' })).resolves.toBe(0);

    const report = JSON.parse(printed());
    expect(report).toMatchObject({
      provider: 'codex',
      mode: 'current',
      model: 'gpt-5.5',
      latestModelDate: '2026-12-15',
      totalCostUSD: 3.75,
      latestDayCostUSD: 2.5,
      latestDayCostDate: '2026-12-15',
      dailyRowCount: 2,
    });
  });

  it('lists every model by cost, highest first, in --mode all', async () => {
    const input = writeInput('cost.json', FIXTURE);

    await expect(modelCostCommand({ input, mode: 'all', format: 'json' })).resolves.toBe(0);

    expect(JSON.parse(printed())).toEqual({
      provider: 'codex',
      mode: 'all',
      models: [
        { model: 'gpt-5.5', totalCostUSD: 3.75 },
        { model: 'gpt-5.5-mini', totalCostUSD: 0.1 },
      ],
    });
  });

  it('prints the text report with dollar amounts', async () => {
    const input = writeInput('cost.json', FIXTURE);

    await expect(modelCostCommand({ input, mode: 'all' })).resolves.toBe(0);

    expect(printed()).toBe(['Provider: codex', 'Models:', '- gpt-5.5: $3.75', '- gpt-5.5-mini: $0.10'].join('\n'));
  });

  it.skipIf(process.platform === 'win32')('runs codexbar with the default cost arguments when no --input is given', async () => {
    const argsFile = fakeCodexbar([FIXTURE]);

    await expect(modelCostCommand({ format: 'json' })).resolves.toBe(0);

    expect(readFileSync(argsFile, 'utf-8').split('\n').filter(Boolean)).toEqual([
      'cost',
      '--format',
      'json',
      '--provider',
      'codex',
    ]);
    expect(JSON.parse(printed()).model).toBe('gpt-5.5');
  });

  it.skipIf(process.platform === 'win32')('passes --days to codexbar and keeps only the rows of the last N days', async () => {
    const today = new Date();
    const tenDaysAgo = new Date(today);
    tenDaysAgo.setDate(today.getDate() - 10);
    const payload = {
      provider: 'codex',
      daily: [
        { date: isoDay(tenDaysAgo), modelBreakdowns: [{ modelName: 'old', cost: 5 }] },
        { date: isoDay(today), modelBreakdowns: [{ modelName: 'new', cost: 1 }] },
      ],
    };
    const argsFile = fakeCodexbar([payload]);

    await expect(modelCostCommand({ mode: 'all', days: 2, format: 'json' })).resolves.toBe(0);

    expect(readFileSync(argsFile, 'utf-8').split('\n').filter(Boolean)).toEqual([
      'cost',
      '--format',
      'json',
      '--provider',
      'codex',
      '--days',
      '2',
    ]);
    expect(JSON.parse(printed()).models).toEqual([{ model: 'new', totalCostUSD: 1 }]);
  });

  it.skipIf(process.platform === 'win32')('--days 1 keeps only today', async () => {
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    fakeCodexbar([{
      provider: 'codex',
      daily: [
        { date: isoDay(yesterday), modelBreakdowns: [{ modelName: 'yesterday', cost: 5 }] },
        { date: isoDay(today), modelBreakdowns: [{ modelName: 'today', cost: 1 }] },
      ],
    }]);

    await expect(modelCostCommand({ mode: 'all', days: 1, format: 'json' })).resolves.toBe(0);

    expect(JSON.parse(printed()).models).toEqual([{ model: 'today', totalCostUSD: 1 }]);
  });

  it.skipIf(process.platform === 'win32')('reads a codexbar answer of 2 MiB (execFileSync alone stops at 1 MiB)', async () => {
    fakeCodexbar([{ ...FIXTURE, padding: 'x'.repeat(2 * 1024 * 1024) }]);

    await expect(modelCostCommand({ format: 'json' })).resolves.toBe(0);

    expect(JSON.parse(printed()).model).toBe('gpt-5.5');
  });

  it.skipIf(process.platform === 'win32')('exits 1 with the install hint when codexbar is not on PATH', async () => {
    const empty = join(dir, 'empty');
    mkdirSync(empty);
    process.env.PATH = empty;

    await expect(modelCostCommand({})).resolves.toBe(1);
    expect(errors()).toContain('codexbar not found on PATH');
  });

  it('accepts numeric-string costs and skips NaN, booleans and missing costs', async () => {
    const input = writeInput('cost.json', {
      provider: 'codex',
      daily: [
        {
          date: '2026-12-15',
          modelBreakdowns: [
            { modelName: 'string-cost', cost: '1.75' },
            { modelName: 'nan-cost', cost: 'NaN' },
            { modelName: 'bool-cost', cost: true },
            { modelName: 'missing-cost' },
          ],
        },
      ],
    });

    await expect(modelCostCommand({ input, mode: 'all', format: 'json' })).resolves.toBe(0);

    expect(JSON.parse(printed()).models).toEqual([{ model: 'string-cost', totalCostUSD: 1.75 }]);
  });

  it('exits 2 for an unknown provider', async () => {
    const input = writeInput('cost.json', FIXTURE);

    await expect(modelCostCommand({ input, provider: 'gemini' })).resolves.toBe(2);
    expect(errors()).toContain('--provider');
  });

  it('exits 1 when the --input file is missing', async () => {
    await expect(modelCostCommand({ input: join(dir, 'missing.json') })).resolves.toBe(1);
  });
});
