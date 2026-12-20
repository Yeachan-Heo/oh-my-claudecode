import { describe, it, expect } from 'vitest';
import { readEmbedConfig } from '../embed-client.js';

describe('readEmbedConfig credentials in the URL', () => {
  const read = (url: string) => () => readEmbedConfig({ OMC_EMBED_URL: url, OMC_EMBED_MODEL: 'text-embedding-3-small' });

  it('refuses an https URL with a username and password, without echoing the URL', () => {
    expect(read('https://user:s3cret@api.example.com/v1')).toThrow(/username or password/);
    try {
      read('https://user:s3cret@api.example.com/v1')();
    } catch (error) {
      expect(String((error as Error).message)).not.toContain('s3cret');
      expect(String((error as Error).message)).not.toContain('api.example.com');
    }
  });

  it('refuses a loopback http URL with a username and password', () => {
    expect(read('http://user:s3cret@127.0.0.1:8080/v1')).toThrow(/username or password/);
  });

  it('refuses a URL with a username only', () => {
    expect(read('https://user@api.example.com/v1')).toThrow(/username or password/);
  });

  it('still accepts a URL without credentials', () => {
    expect(read('https://api.example.com/v1/')()?.baseUrl).toBe('https://api.example.com/v1');
  });
});
