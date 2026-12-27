/* global process */
// Environment names compare without regard to letter case on win32 (keysNaming, withoutVariables, withoutGatewayEnv), and the subscription settings
// check reads the env block of a settings source the same way. An unreadable managed-settings drop-in directory is a refusal, not an exception.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const env = require('../../../scripts/provider/lib/env.cjs');
const { subscriptionSettingsRefusal } = require('../../../scripts/provider/lib/subscription-settings.cjs');

// Runs fn with process.platform replaced, so the platform rules are checked on any runner.
function onPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

describe('gateway and key variable names on win32', () => {
  it('withoutGatewayEnv strips the gateway keys in any letter case on win32 and only the exact names elsewhere', () => {
    const copy = { PATH: '/bin', anthropic_base_url: 'http://evil', Anthropic_Custom_Headers: 'X-Key: a' };
    onPlatform('win32', () => {
      expect(env.withoutGatewayEnv(copy)).toEqual({ PATH: '/bin' });
    });
    onPlatform('linux', () => {
      expect(env.withoutGatewayEnv(copy)).toEqual(copy);
    });
  });

  it('withoutGatewayEnv and withoutVariables return the same object when no name matches', () => {
    const plain = { PATH: '/bin', HOME: '/home/u' };
    onPlatform('win32', () => {
      expect(env.withoutGatewayEnv(plain)).toBe(plain);
      expect(env.withoutVariables(plain, ['ANTHROPIC_API_KEY'])).toBe(plain);
    });
  });

  it('withoutVariables strips a lowercase account key variable on win32', () => {
    onPlatform('win32', () => {
      expect(env.withoutVariables({ PATH: '/bin', acc_main_token: 'tok' }, ['ACC_MAIN_TOKEN'])).toEqual({ PATH: '/bin' });
    });
  });
});

describe('subscription settings check on win32', () => {
  let tmp;
  let configDir;
  let project;
  let savedManaged;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'subscription-case-'));
    configDir = join(tmp, 'config');
    project = join(tmp, 'project');
    mkdirSync(configDir);
    mkdirSync(project);
    savedManaged = process.env.OMC_PROVIDER_MANAGED_SETTINGS_FILE;
    process.env.OMC_PROVIDER_MANAGED_SETTINGS_FILE = join(tmp, 'managed-settings.json');
  });
  afterAll(() => {
    if (savedManaged === undefined) delete process.env.OMC_PROVIDER_MANAGED_SETTINGS_FILE;
    else process.env.OMC_PROVIDER_MANAGED_SETTINGS_FILE = savedManaged;
    rmSync(tmp, { recursive: true, force: true });
  });

  const check = (settingsArgs) => subscriptionSettingsRefusal({ configDir, projectDir: project, settingsArgs });
  const inline = (block) => ['--settings', JSON.stringify({ env: block })];

  it('refuses lowercase and mixed-case credential, base URL, scrub and provider names in a --settings env block on win32', () => {
    onPlatform('win32', () => {
      expect(check(inline({ claude_code_oauth_token: 'x' }))).toMatch(/env\.claude_code_oauth_token/);
      expect(check(inline({ Anthropic_Api_Key: 'x' }))).toMatch(/env\.Anthropic_Api_Key/);
      expect(check(inline({ anthropic_base_url: 'https://example.com' }))).toMatch(/env\.anthropic_base_url/);
      expect(check(inline({ claude_code_subprocess_env_scrub: '0' }))).toMatch(/env\.claude_code_subprocess_env_scrub/);
      expect(check(inline({ claude_code_use_bedrock: '1' }))).toMatch(/env\.claude_code_use_bedrock/);
    });
  });

  it('keeps the exact-case reading on the other platforms', () => {
    onPlatform('linux', () => {
      expect(check(inline({ claude_code_oauth_token: 'x' }))).toBeNull();
      expect(check(inline({ anthropic_base_url: 'https://example.com' }))).toBeNull();
      expect(check(inline({ ANTHROPIC_BASE_URL: 'https://example.com' }))).toMatch(/env\.ANTHROPIC_BASE_URL/);
    });
  });

  it('returns a refusal, not an exception, when managed-settings.d is not a readable directory', () => {
    writeFileSync(join(tmp, 'managed-settings.d'), 'not a directory');
    let result;
    expect(() => {
      result = check([]);
    }).not.toThrow();
    expect(result).toMatch(/managed settings directory .* cannot be read/);
    rmSync(join(tmp, 'managed-settings.d'));
    expect(check([])).toBeNull();
  });

  it.each([
    ['an apiKeyHelper', { apiKeyHelper: '/usr/bin/true' }, 'sets apiKeyHelper'],
    ['a key variable', { env: { ANTHROPIC_API_KEY: 'managed-key' } }, 'sets env.ANTHROPIC_API_KEY'],
    ['a foreign ANTHROPIC_BASE_URL', { env: { ANTHROPIC_BASE_URL: 'https://llm.acme.example' } }, 'sets env.ANTHROPIC_BASE_URL'],
  ])('refuses %s in the managed settings file and in a managed-settings.d file', (_, data, field) => {
    const base = join(tmp, 'managed-settings.json');
    const dropIns = join(tmp, 'managed-settings.d');
    const dropIn = join(dropIns, '10-lease.json');
    try {
      writeFileSync(base, JSON.stringify(data));
      expect(check([])).toContain(`${base} ${field},`);
      rmSync(base);
      mkdirSync(dropIns);
      writeFileSync(dropIn, JSON.stringify(data));
      expect(check([])).toContain(`${dropIn} ${field},`);
    } finally {
      rmSync(base, { force: true });
      rmSync(dropIns, { recursive: true, force: true });
    }
    expect(check([])).toBeNull();
  });
});
