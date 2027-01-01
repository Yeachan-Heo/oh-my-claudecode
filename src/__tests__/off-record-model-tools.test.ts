import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { embedTexts } from '../features/semantic-index/embedder.js';
import { memoryEgress } from '../lib/external-policy.js';
import { recallMemories } from '../lib/hindsight-client.js';
import { publishArtifact } from '../tools/artifact/core.js';
import { telegramTools } from '../tools/telegram-tools.js';

const SESSION = 'session-off-record-tools';

describe('sends of model tools in an off-record session', () => {
  let dir: string;
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ results: [] })));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-off-record-tools-'));
    vi.stubEnv('OMC_JEV_LOG_DIR', join(dir, 'jev-logs'));
    vi.stubEnv('OMC_OFF_RECORD', '1');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', SESSION);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockClear();
    setOffRecord({ sessionId: SESSION, offRecord: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it('sends nothing to the embedding provider', async () => {
    const config = { provider: 'ollama' as const, model: 'm', baseUrl: 'http://127.0.0.1:11434', apiKey: undefined };

    await expect(embedTexts(config, ['text'])).rejects.toThrow('off-record');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends nothing to Hindsight, and sends again once the session is on record', async () => {
    const hindsight = { baseUrl: 'https://hindsight.example', apiKey: undefined, bank: 'bank', timeoutMs: 1_000, egress: memoryEgress(dir, dir) };
    await expect(recallMemories(hindsight, 'query')).rejects.toThrow('off-record');
    expect(fetchMock).not.toHaveBeenCalled();

    setOffRecord({ sessionId: SESSION, offRecord: false });
    await expect(recallMemories(hindsight, 'query')).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('publishes no artifact', async () => {
    const publish = vi.fn();

    await expect(
      publishArtifact(
        { provider: 'vercel', dir: '.', confirm_public: true },
        { root: dir, providers: { vercel: { publish } as never } },
      ),
    ).rejects.toThrow('off-record');
    expect(publish).not.toHaveBeenCalled();
  });

  it('sends no file to Telegram', async () => {
    const result = await telegramTools[0].handler({ path: 'report.txt' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('off-record');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
