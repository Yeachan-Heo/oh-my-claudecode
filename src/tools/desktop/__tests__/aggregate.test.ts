import { afterEach, describe, expect, it, vi } from 'vitest';

const SAVED = process.env.OMC_DESKTOP;

afterEach(() => {
  if (SAVED === undefined) delete process.env.OMC_DESKTOP;
  else process.env.OMC_DESKTOP = SAVED;
  vi.resetModules();
});

async function loadAggregate(value: string | undefined) {
  if (value === undefined) delete process.env.OMC_DESKTOP;
  else process.env.OMC_DESKTOP = value;
  vi.resetModules();
  return import('../../index.js');
}

describe('allCustomTools and the desktop switch', () => {
  it('leaves the desktop tools out of the aggregate unless OMC_DESKTOP is 1', async () => {
    for (const value of [undefined, '0', 'true']) {
      const aggregate = await loadAggregate(value);
      expect(aggregate.allCustomTools.map((tool) => tool.name), String(value)).not.toContain('desktop_observe');
      expect(aggregate.allCustomTools.map((tool) => tool.name), String(value)).not.toContain('desktop_act');
    }
  }, 30_000);

  it('adds both desktop tools with OMC_DESKTOP=1, observe before act, as the last entries', async () => {
    const aggregate = await loadAggregate('1');
    const names = aggregate.allCustomTools.map((tool) => tool.name);
    expect(names.slice(-2)).toEqual(['desktop_observe', 'desktop_act']);
  }, 30_000);
});
