// Reproduces D120-N1. The embedding client masks each input before it is sent, but mask() does not know the PEM and
// OpenSSH private key blocks, so the key body reaches the remote embedding provider. Correct behaviour: the key body is
// never part of the request. Local fake server on 127.0.0.1, no real provider, no key.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { embedTexts } from '../../features/semantic-index/embedder.js';
import type { SemanticConfig } from '../../features/semantic-index/config.js';
import { startFakeEmbeddingServer, type FakeEmbeddingServer } from '../../features/semantic-index/__tests__/fake-embedding-server.js';

const DIM = 64;
const FAST = { retryBaseMs: 1 };
let server: FakeEmbeddingServer;

beforeEach(async () => {
  server = await startFakeEmbeddingServer(DIM);
});

afterEach(async () => {
  await server.close();
});

function config(): SemanticConfig {
  return { provider: 'ollama', baseUrl: server.url, model: 'nomic-embed-text', apiKey: undefined };
}

describe('D120-N1 semantic index masks private key blocks before they leave the machine', () => {
  it('[D120-N1] an RSA PRIVATE KEY block is masked: its body is not sent to the embedding provider', async () => {
    const body = 'MIIEowIBAAKCAQEAs5969n2RsaBodyMarker';
    const text = `config:\n-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----\n`;

    await embedTexts(config(), [text], FAST);

    expect(server.requests).toHaveLength(1);
    expect(JSON.stringify(server.requests[0].body)).not.toContain(body);
  }, 30000);

  it('[D120-N1] an OPENSSH PRIVATE KEY block is masked: its body is not sent to the embedding provider', async () => {
    const body = 'b3BlbnNzaC1rZXktdjEAAAAAs5969n2OpensshBodyMarker';
    const text = `deploy key:\n-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----\n`;

    await embedTexts(config(), [text], FAST);

    expect(server.requests).toHaveLength(1);
    expect(JSON.stringify(server.requests[0].body)).not.toContain(body);
  }, 30000);
});
