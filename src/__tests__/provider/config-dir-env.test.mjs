// configDirOf (scripts/provider/lib/env.cjs) follows the rule of scripts/lib/config-dir.mjs: a whitespace-only variable is unset, a configured value
// is trimmed, and the fallback is the next variable, then ~/.claude.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { configDirOf } = require('../../../scripts/provider/lib/env.cjs');
const HOME = '/home/tester';

describe('configDirOf whitespace handling', () => {
  it('a whitespace-only CLAUDE_CONFIG_DIR is unset: OMC_CLAUDE_CONFIG_DIR is used', () => {
    expect(configDirOf({ CLAUDE_CONFIG_DIR: '  ', OMC_CLAUDE_CONFIG_DIR: '/srv/cfg' }, HOME)).toBe('/srv/cfg');
  });

  it('whitespace-only values in both variables fall back to ~/.claude', () => {
    expect(configDirOf({ CLAUDE_CONFIG_DIR: ' ', OMC_CLAUDE_CONFIG_DIR: '\t' }, HOME)).toBe(join(HOME, '.claude'));
  });

  it('a configured value is returned trimmed', () => {
    expect(configDirOf({ CLAUDE_CONFIG_DIR: ' /srv/cfg ' }, HOME)).toBe('/srv/cfg');
  });
});
