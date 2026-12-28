/**
 * Unit tests for scripts/lib/provider-env-helpers.mjs
 * Tests the isTruthyProviderFlag() helper used by session-start.mjs and pre-tool-enforcer.mjs
 */
import { describe, expect, it } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HELPER_PATH = join(PROJECT_ROOT, 'scripts', 'lib', 'provider-env-helpers.mjs');

describe('scripts/lib/provider-env-helpers.mjs: isTruthyProviderFlag()', () => {
  describe('truthy cases', () => {
    it('returns true for "1"', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag('1')).toBe(true);
    });

    it('returns true for "true" (lowercase)', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag('true')).toBe(true);
    });

    it('returns true for "TRUE" (uppercase)', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag('TRUE')).toBe(true);
    });

    it('returns true for "True" (mixed case)', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag('True')).toBe(true);
    });

    it('returns true for " true " (padded with spaces)', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag(' true ')).toBe(true);
    });

    it('returns true for "\\ttrue\\n" (padded with tabs and newlines)', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag('\ttrue\n')).toBe(true);
    });

    it('returns true for " 1 " (padded with spaces)', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag(' 1 ')).toBe(true);
    });
  });

  describe('falsy cases', () => {
    it('returns false for "0"', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag('0')).toBe(false);
    });

    it('returns false for "false"', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag('false')).toBe(false);
    });

    it('returns false for "FALSE"', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag('FALSE')).toBe(false);
    });

    it('returns false for "" (empty string)', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag('')).toBe(false);
    });

    it('returns false for " " (spaces)', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag(' ')).toBe(false);
    });

    it('returns false for null', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag(null)).toBe(false);
    });

    it('returns false for undefined', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag(undefined)).toBe(false);
    });

    it('returns false for "2"', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag('2')).toBe(false);
    });

    it('returns false for "yes"', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag('yes')).toBe(false);
    });

    it('returns false for "on"', async () => {
      const { isTruthyProviderFlag } = await import(pathToFileURL(HELPER_PATH).href);
      expect(isTruthyProviderFlag('on')).toBe(false);
    });
  });
});

describe('scripts/lib/provider-env-helpers.mjs: isTransparentLoopbackProxyUrl()', () => {
  const transparent = { OMC_PROXY_TRANSPARENT: '1', OMC_ALLOW_LOOPBACK_PROXY_PORT: '18787' };

  it('accepts the exact loopback proxy that omc --headroom sets up', async () => {
    const { isTransparentLoopbackProxyUrl } = await import(pathToFileURL(HELPER_PATH).href);
    expect(isTransparentLoopbackProxyUrl('http://127.0.0.1:18787', transparent)).toBe(true);
    expect(isTransparentLoopbackProxyUrl('http://localhost:18787', transparent)).toBe(true);
  });

  it('needs the transparent marker set to 1', async () => {
    const { isTransparentLoopbackProxyUrl } = await import(pathToFileURL(HELPER_PATH).href);
    expect(isTransparentLoopbackProxyUrl('http://127.0.0.1:18787', { OMC_ALLOW_LOOPBACK_PROXY_PORT: '18787' })).toBe(false);
    expect(isTransparentLoopbackProxyUrl('http://127.0.0.1:18787', { ...transparent, OMC_PROXY_TRANSPARENT: 'true' })).toBe(false);
  });

  it('needs the port of OMC_ALLOW_LOOPBACK_PROXY_PORT and nothing else', async () => {
    const { isTransparentLoopbackProxyUrl } = await import(pathToFileURL(HELPER_PATH).href);
    expect(isTransparentLoopbackProxyUrl('http://127.0.0.1:19999', transparent)).toBe(false);
    expect(isTransparentLoopbackProxyUrl('http://127.0.0.1:18787', { OMC_PROXY_TRANSPARENT: '1' })).toBe(false);
    expect(isTransparentLoopbackProxyUrl('http://127.0.0.1:18787', { ...transparent, OMC_ALLOW_LOOPBACK_PROXY_PORT: '18x' })).toBe(false);
  });

  it('refuses other hosts, https, credentials, a missing port and cloud metadata paths', async () => {
    const { isTransparentLoopbackProxyUrl } = await import(pathToFileURL(HELPER_PATH).href);
    expect(isTransparentLoopbackProxyUrl('http://10.0.0.5:18787', transparent)).toBe(false);
    expect(isTransparentLoopbackProxyUrl('https://127.0.0.1:18787', transparent)).toBe(false);
    expect(isTransparentLoopbackProxyUrl('http://user:pw@127.0.0.1:18787', transparent)).toBe(false);
    expect(isTransparentLoopbackProxyUrl('http://127.0.0.1', transparent)).toBe(false);
    expect(isTransparentLoopbackProxyUrl('http://127.0.0.1:18787/latest/meta-data', transparent)).toBe(false);
    expect(isTransparentLoopbackProxyUrl('https://api.anthropic.com', transparent)).toBe(false);
  });
});
