import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type LanguageMeasurement, measureLanguage } from './run.js';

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

  it('gives the same measurement when the umbrella and publishing switches are on', async () => {
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');

    expect(await measureLanguage(LANGUAGE)).toEqual(plain);
  }, MEASURE_TIMEOUT);
});
