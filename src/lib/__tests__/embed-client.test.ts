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

  it('refuses a URL with a query or fragment, which would end up in the request path', () => {
    expect(read('https://api.example.com/v1?api-version=1')).toThrow(/query or fragment/);
    expect(read('https://api.example.com/v1#main')).toThrow(/query or fragment/);
  });

  it('still accepts a URL without credentials', () => {
    expect(read('https://api.example.com/v1/')()?.baseUrl).toBe('https://api.example.com/v1');
  });
});

describe('readEmbedConfig key', () => {
  const env = (key: string) => ({ OMC_EMBED_URL: 'https://api.example.com/v1', OMC_EMBED_MODEL: 'model-one', OMC_EMBED_KEY_ENV: 'EMBED_KEY', EMBED_KEY: key });

  it('trims white space around the key', () => {
    expect(readEmbedConfig(env('  sk-abc \n'))?.apiKey).toBe('sk-abc');
  });

  it('refuses a key with a character outside printable ASCII, without echoing the key', () => {
    let message = '';
    try {
      readEmbedConfig(env('sk-abc\ncomment'));
    } catch (error) {
      message = String((error as Error).message);
    }
    expect(message).toContain('OMC_EMBED_KEY_ENV');
    expect(message).not.toContain('sk-abc');
    expect(message).not.toContain('comment');
  });
});
