import { describe, expect, it } from 'vitest';
import { readSemanticConfig, semanticIndexEnabled } from '../config.js';

const BASE = { OMC_SEMANTIC_MODEL: 'nomic-embed-text' };

describe('semanticIndexEnabled', () => {
  it('is off unless OMC_SEMANTIC_INDEX is 1', () => {
    expect(semanticIndexEnabled({})).toBe(false);
    expect(semanticIndexEnabled({ OMC_SEMANTIC_INDEX: '0' })).toBe(false);
    expect(semanticIndexEnabled({ OMC_SEMANTIC_INDEX: '1' })).toBe(true);
  });

  it('is off while OMC_DISABLE_TOOLS names the semantic group, so no build starts for it', () => {
    expect(semanticIndexEnabled({ OMC_SEMANTIC_INDEX: '1', OMC_DISABLE_TOOLS: 'lsp, semantic' })).toBe(false);
    expect(semanticIndexEnabled({ OMC_SEMANTIC_INDEX: '1', OMC_DISABLE_TOOLS: 'lsp' })).toBe(true);
  });
});

describe('readSemanticConfig', () => {
  it('defaults to Ollama on the loopback port 11434', () => {
    expect(readSemanticConfig(BASE)).toEqual({
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      model: 'nomic-embed-text',
      apiKey: undefined,
    });
  });

  it('requires the model', () => {
    expect(() => readSemanticConfig({})).toThrow('OMC_SEMANTIC_MODEL is required');
  });

  it('rejects an unknown provider', () => {
    expect(() => readSemanticConfig({ ...BASE, OMC_SEMANTIC_PROVIDER: 'mistral' })).toThrow(
      'OMC_SEMANTIC_PROVIDER must be ollama or openai-compatible',
    );
  });

  it('requires an explicit base URL for openai-compatible', () => {
    expect(() => readSemanticConfig({ ...BASE, OMC_SEMANTIC_PROVIDER: 'openai-compatible' })).toThrow(
      'OMC_SEMANTIC_BASE_URL is required for openai-compatible',
    );
  });

  it('refuses plain http to a non-loopback host', () => {
    expect(() => readSemanticConfig({ ...BASE, OMC_SEMANTIC_BASE_URL: 'http://10.0.0.5:11434' })).toThrow(
      'http only for loopback',
    );
  });

  it('accepts plain http to the literal loopback addresses 127.0.0.1 and [::1]', () => {
    expect(readSemanticConfig({ ...BASE, OMC_SEMANTIC_BASE_URL: 'http://127.0.0.1:43210' }).baseUrl).toBe(
      'http://127.0.0.1:43210',
    );
    expect(readSemanticConfig({ ...BASE, OMC_SEMANTIC_BASE_URL: 'http://[::1]:43210' }).baseUrl).toBe(
      'http://[::1]:43210',
    );
  });

  it('treats localhost as a remote host, so it needs https', () => {
    expect(() => readSemanticConfig({ ...BASE, OMC_SEMANTIC_BASE_URL: 'http://localhost:11434' })).toThrow(
      'http only for loopback',
    );
  });

  it('accepts https to any host and drops a trailing slash', () => {
    const config = readSemanticConfig({
      ...BASE,
      OMC_SEMANTIC_PROVIDER: 'openai-compatible',
      OMC_SEMANTIC_BASE_URL: 'https://api.example.com/',
      OMC_SEMANTIC_API_KEY: 'key-1',
    });
    expect(config).toEqual({
      provider: 'openai-compatible',
      baseUrl: 'https://api.example.com',
      model: 'nomic-embed-text',
      apiKey: 'key-1',
    });
  });

  it('reads the key only from OMC_SEMANTIC_API_KEY, never from another provider variable', () => {
    const config = readSemanticConfig({ ...BASE, OPENAI_API_KEY: 'other-key', ANTHROPIC_API_KEY: 'other-key' });
    expect(config.apiKey).toBeUndefined();
  });

  it('rejects a base URL that is not http or https', () => {
    expect(() => readSemanticConfig({ ...BASE, OMC_SEMANTIC_BASE_URL: 'ftp://127.0.0.1/' })).toThrow(
      'must be an http or https URL',
    );
  });

  it('refuses a base URL with credentials, a query or a fragment, without echoing the value', () => {
    for (const url of ['https://user:s3cret@api.example.com', 'https://api.example.com/v1?key=abc', 'https://api.example.com/#frag']) {
      const message = errorOf(() =>
        readSemanticConfig({ ...BASE, OMC_SEMANTIC_PROVIDER: 'openai-compatible', OMC_SEMANTIC_BASE_URL: url }),
      );
      expect(message).toMatch(/must not contain/);
      expect(message).not.toContain('s3cret');
      expect(message).not.toContain('abc');
    }
  });
});

function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return String(error);
  }
  return 'no error';
}
