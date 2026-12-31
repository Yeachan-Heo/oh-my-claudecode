import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { shouldApplyRule } from '../matcher.js';
import { parseRuleFrontmatter } from '../parser.js';

const ROOT = '/repo';
const SAVED_ENV = new Map(['OMC_CONTENT_RULES', 'OMC_CONTENT_RULES_WHEN'].map((key) => [key, process.env[key]] as const));

describe('content rule with a when block that does not parse', () => {
  beforeEach(() => {
    process.env.OMC_CONTENT_RULES = '1';
    process.env.OMC_CONTENT_RULES_WHEN = '1';
  });
  afterEach(() => {
    for (const [key, value] of SAVED_ENV) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('is skipped for a matching file instead of applying as a path rule', () => {
    const { metadata } = parseRuleFrontmatter('---\nglobs: "*.ts"\nwhen:\n  path: "src/**"\n---\nbody');

    expect(metadata.invalidFields).toEqual(['when']);
    expect(shouldApplyRule(metadata, `${ROOT}/a.ts`, ROOT).applies).toBe(false);
  });
});
