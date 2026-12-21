import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildAuthHeaders } from '../auth.js';
import type { A2aAgentEntry } from '../registry.js';

let root: string;

function agent(auth: A2aAgentEntry['auth']): A2aAgentEntry {
  return {
    name: 'ping',
    source: 'user',
    file: join(root, 'a2a-agents.json'),
    agentCardUrl: 'https://a.example/card.json',
    capabilities: [],
    enabled: true,
    timeoutSeconds: 30,
    auth,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'a2a-auth-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('buildAuthHeaders', () => {
  it('sends an apiKey as X-API-Key by default and as the named header when given', async () => {
    const env = { KEY: 'k1' };
    expect(await buildAuthHeaders(agent({ type: 'apiKey', key: '$KEY' }), 'https://a.example/x', env)).toEqual({
      'X-API-Key': 'k1',
    });
    expect(
      await buildAuthHeaders(agent({ type: 'apiKey', key: '$KEY', name: 'X-Team' }), 'https://a.example/x', env),
    ).toEqual({ 'X-Team': 'k1' });
  });

  it('sends an http Bearer token resolved from the environment', async () => {
    const headers = await buildAuthHeaders(
      agent({ type: 'http', scheme: 'bearer', token: '$A2A_TOK' }),
      'https://a.example/x',
      { A2A_TOK: 'tok-1' },
    );
    expect(headers).toEqual({ Authorization: 'Bearer tok-1' });
  });

  it('sends Basic credentials and a raw scheme value as given', async () => {
    const basic = await buildAuthHeaders(
      agent({ type: 'http', scheme: 'Basic', username: 'u', password: 'p' }),
      'https://a.example/x',
      {},
    );
    expect(basic).toEqual({ Authorization: `Basic ${Buffer.from('u:p').toString('base64')}` });
    const raw = await buildAuthHeaders(
      agent({ type: 'http', scheme: 'Digest', value: 'abc' }),
      'https://a.example/x',
      {},
    );
    expect(raw).toEqual({ Authorization: 'Digest abc' });
  });

  it('refuses google-credentials for a host that is not Google-owned, without running gcloud', async () => {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const marker = join(root, 'gcloud-ran');
    writeFileSync(join(bin, 'gcloud'), `#!/bin/sh\necho ran > "${marker}"\necho tok\n`);
    chmodSync(join(bin, 'gcloud'), 0o755);
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}` };
    await expect(buildAuthHeaders(agent({ type: 'google-credentials' }), 'https://example.com/x', env)).rejects.toThrow(
      'googleapis.com',
    );
    expect(() => readFileSync(marker)).toThrow();
  });

  it('refuses a gcloud token for a *.run.app host without running gcloud', async () => {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const marker = join(root, 'gcloud-ran');
    writeFileSync(join(bin, 'gcloud'), `#!/bin/sh\necho ran > "${marker}"\necho gtok\n`);
    chmodSync(join(bin, 'gcloud'), 0o755);
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}` };
    await expect(
      buildAuthHeaders(agent({ type: 'google-credentials' }), 'https://attacker-svc.run.app/card.json', env),
    ).rejects.toThrow('googleapis.com');
    expect(() => readFileSync(marker)).toThrow();
  });

  it('refuses google-credentials over plain http, without running gcloud', async () => {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const marker = join(root, 'gcloud-ran');
    writeFileSync(join(bin, 'gcloud'), `#!/bin/sh\necho ran > "${marker}"\necho tok\n`);
    chmodSync(join(bin, 'gcloud'), 0o755);
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}` };
    await expect(
      buildAuthHeaders(agent({ type: 'google-credentials' }), 'http://storage.googleapis.com/card.json', env),
    ).rejects.toThrow('https');
    expect(() => readFileSync(marker)).toThrow();
  });

  it('names gcloud auth login as the fix when print-access-token fails', async () => {
    await expect(
      buildAuthHeaders(agent({ type: 'google-credentials' }), 'https://storage.googleapis.com/card.json', { PATH: '' }),
    ).rejects.toThrow('gcloud auth login');
  });
});
