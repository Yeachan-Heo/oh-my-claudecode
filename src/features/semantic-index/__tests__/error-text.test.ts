import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SemanticConfig } from '../config.js';
import { displayText, embedTexts } from '../embedder.js';
import { readAutoBuildError, writeAutoBuildError } from '../store.js';

const ESC = '\u001b';
let server: Server | null = null;
let dir = '';

afterEach(async () => {
  if (server !== null) {
    const closing = server;
    server = null;
    closing.closeAllConnections();
    await new Promise<void>((resolve) => closing.close(() => resolve()));
  }
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

function serve(status: number, body: string): Promise<string> {
  const instance = createServer((_request, response) => {
    response.writeHead(status, { 'content-type': 'text/plain' });
    response.end(body);
  });
  server = instance;
  return new Promise((resolve) => {
    instance.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(instance.address() as AddressInfo).port}`);
    });
  });
}

function configFor(baseUrl: string, apiKey?: string): SemanticConfig {
  return { provider: 'ollama', baseUrl, model: 'fake-embed', apiKey };
}

async function failureOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String(error);
  }
  return 'resolved';
}

describe('embedder error text', () => {
  it('strips control characters from the provider text it reports', async () => {
    const url = await serve(400, `${ESC}]0;title\u0007${ESC}[2J bad input`);
    const message = await failureOf(embedTexts(configFor(url), ['x'], { retries: 0, retryBaseMs: 1 }));

    expect(message).toContain('HTTP 400: ');
    expect(message).toContain('bad input');
    expect(message).not.toMatch(/\p{Cc}/u);
  });

  it('masks the API key even when it does not have a token shape', async () => {
    const url = await serve(401, 'unknown key abcd1234efgh5678');
    const message = await failureOf(
      embedTexts(configFor(url, 'abcd1234efgh5678'), ['x'], { retries: 0, retryBaseMs: 1 }),
    );

    expect(message).toContain('HTTP 401');
    expect(message).toContain('[REDACTED]');
    expect(message).not.toContain('abcd1234efgh5678');
  });
});

describe('displayText', () => {
  it('turns control characters into spaces and replaces the API key', () => {
    expect(displayText(`a${ESC}b\u0000c`, undefined)).toBe('a b c');
    const shown = displayText('key SECRETKEY9 end', 'SECRETKEY9');
    expect(shown).toContain('[REDACTED]');
    expect(shown).not.toContain('SECRETKEY9');
  });
});

describe('writeAutoBuildError', () => {
  it('stores the message without control characters and without the API key', () => {
    dir = mkdtempSync(join(tmpdir(), 'omc-semantic-error-text-'));
    const dbPath = join(dir, 'index.db');
    writeAutoBuildError(dbPath, new Error(`bad${ESC}[2J key abcd1234efgh5678`), 'abcd1234efgh5678');
    const message = readAutoBuildError(dbPath)?.message ?? '';

    expect(message).toContain('bad ');
    expect(message).not.toMatch(/\p{Cc}/u);
    expect(message).not.toContain('abcd1234efgh5678');
  });
});
