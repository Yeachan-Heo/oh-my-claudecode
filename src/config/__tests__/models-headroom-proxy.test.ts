/**
 * Tests for the transparent loopback proxy exception (OMC_PROXY_TRANSPARENT=1) in src/config/models.ts.
 * A loopback proxy set up by `omc --headroom` is not a foreign provider; every other address is unchanged.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isNonClaudeProvider, shouldAutoForceInherit } from '../models.js';

const KEYS = [
  'ANTHROPIC_BASE_URL',
  'OMC_ALLOW_LOOPBACK_PROXY_PORT',
  'OMC_PROXY_TRANSPARENT',
  'OMC_ROUTING_FORCE_INHERIT',
  'CLAUDE_MODEL',
  'ANTHROPIC_MODEL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'OMC_PROVIDER_MODEL_PREFIXES',
] as const;

describe('OMC_PROXY_TRANSPARENT loopback proxy', () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    for (const key of KEYS) delete process.env[key];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('treats the allowed loopback proxy as the Anthropic endpoint when OMC_PROXY_TRANSPARENT=1', () => {
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:18787';
    process.env.OMC_ALLOW_LOOPBACK_PROXY_PORT = '18787';
    process.env.OMC_PROXY_TRANSPARENT = '1';
    expect(shouldAutoForceInherit()).toBe(false);
    expect(isNonClaudeProvider()).toBe(false);
  });

  it('still treats the same loopback proxy as foreign without OMC_PROXY_TRANSPARENT', () => {
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:18787';
    process.env.OMC_ALLOW_LOOPBACK_PROXY_PORT = '18787';
    expect(shouldAutoForceInherit()).toBe(true);
    expect(isNonClaudeProvider()).toBe(true);
  });

  it('does not exempt a loopback address on a port other than the allowed one', () => {
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:18787';
    process.env.OMC_ALLOW_LOOPBACK_PROXY_PORT = '19999';
    process.env.OMC_PROXY_TRANSPARENT = '1';
    expect(shouldAutoForceInherit()).toBe(true);
  });

  it('does not exempt a remote address even with OMC_PROXY_TRANSPARENT=1', () => {
    process.env.ANTHROPIC_BASE_URL = 'https://x.example';
    process.env.OMC_ALLOW_LOOPBACK_PROXY_PORT = '18787';
    process.env.OMC_PROXY_TRANSPARENT = '1';
    expect(shouldAutoForceInherit()).toBe(true);
  });

  it('keeps the Anthropic host as the Anthropic endpoint', () => {
    process.env.ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
    expect(shouldAutoForceInherit()).toBe(false);
    expect(isNonClaudeProvider()).toBe(false);
  });
});
