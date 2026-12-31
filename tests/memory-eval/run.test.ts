import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type LanguageMeasurement, measureLanguage } from './run.js';

/** The switches that were set in the environment when each wiki page was written. */
const writes = vi.hoisted(() => [] as Array<{ memory: string | undefined; publish: string | undefined }>);

vi.mock('../../src/hooks/wiki/storage.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/hooks/wiki/storage.js')>();
  return {
    ...actual,
    writePage: (...args: Parameters<typeof actual.writePage>): void => {
      writes.push({ memory: process.env.OMC_MEMORY, publish: process.env.OMC_MEMORY_PUBLISH });
      actual.writePage(...args);
    },
  };
});

/** One language is written, searched and scored; the other languages are left to the full measurement. */
const LANGUAGE = 'en';
const MEASURE_TIMEOUT = 300_000;

describe('measureLanguage', () => {
  let plain: LanguageMeasurement;

  beforeAll(async () => {
    plain = await measureLanguage(LANGUAGE);
  }, MEASURE_TIMEOUT);

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('finds same-words questions and labels every hit with its project', () => {
    expect(plain.all.topThree['same-words'].count).toBeGreaterThan(0);
    expect(plain.all.violations.unlabeled).toBe(0);
  });

  it('scores all 13 ordinary prompts of the language', () => {
    expect(plain.ordinary.total).toBe(13);
  });

  it('gives the same measurement when the umbrella and publishing switches are on', async () => {
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');

    expect(await measureLanguage(LANGUAGE)).toEqual(plain);
  }, MEASURE_TIMEOUT);

  it('writes every page with the umbrella and publishing switches cleared', async () => {
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    writes.length = 0;

    await measureLanguage(LANGUAGE);

    expect(writes.length).toBeGreaterThan(0);
    expect(writes.filter(write => write.memory !== undefined || write.publish !== undefined)).toEqual([]);
  }, MEASURE_TIMEOUT);
});
