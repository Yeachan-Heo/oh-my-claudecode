import { describe, expect, it } from 'vitest';

import { CRASH_RULES, sanitizeCrashText } from '../../scripts/lib/crash-sanitize.mjs';

const KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF';
const EMAIL = 'jan@example.com';
const HEX40 = '0123456789abcdef0123456789abcdef01234567';
const WITHOUT_PATH_RULE = CRASH_RULES.filter((rule) => rule !== 'absolute-path');

describe('sanitizeCrashText', () => {
  it('removes a home path, an API key and an e-mail address, and returns text, not a refusal', () => {
    const result = sanitizeCrashText(`failed at /home/jan/projekt/x.js with ${KEY} for ${EMAIL}`, { env: {} });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).not.toContain('/home/jan/projekt/x.js');
    expect(result.text).not.toContain(KEY);
    expect(result.text).not.toContain(EMAIL);
  });

  it('masks a 40-character hex string as *** and returns text, not a refusal', () => {
    const result = sanitizeCrashText(`commit ${HEX40} in the log`, { env: {} });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).not.toContain(HEX40);
    expect(result.text).toContain('***');
  });

  it('refuses when a Windows absolute path survives because the path rule is off', () => {
    const result = sanitizeCrashText('stack at C:\\Users\\jan\\x.js:3', { env: {}, rules: WITHOUT_PATH_RULE });
    expect(result.refused).toBe(true);
    if (!result.refused) return;
    expect(result.reason).toMatch(/path/i);
  });

  it('removes a path listed in OMC_JEV_COMPACT_PRIVATE_PATHS from the result', () => {
    const result = sanitizeCrashText('open /srv/client-secret-dir/file.txt now', {
      env: { OMC_JEV_COMPACT_PRIVATE_PATHS: '/srv/client-secret-dir' },
    });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).not.toContain('client-secret-dir');
  });

  it('keeps a path under the plugin root as a path relative to it', () => {
    const result = sanitizeCrashText('at /opt/omc/scripts/run.cjs:10', { env: {}, pluginRoot: '/opt/omc' });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).toContain('scripts/run.cjs:10');
    expect(result.text).not.toContain('/opt/omc');
  });
});
