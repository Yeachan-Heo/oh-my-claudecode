import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createJevLocalServer } from '../../../../scripts/jev-local-server.mjs';
import { resetJevResolverState, resolveJudgment } from '../resolver.js';
import type { JevQuestions } from '../types.js';

const ENV_KEYS = [
  'TYPESAFE_API_KEY',
  'OMC_JEV',
  'OMC_JEV_PROFILE',
  'OMC_JEV_TIMEOUT_MS',
  'OMC_JEV_LOG_DIR',
  'OMC_JEV_ENDPOINT',
  'OMC_JEV_BREAKER',
  'OMC_JEV_BREAKER_DIR',
  'OMC_JEV_MAX_RPM',
  'OMC_JEV_MODEL',
  'OMC_JEV_QUIET',
] as const;

const ROUTE: JevQuestions = {
  route: { type: 'choice', criteria: { haiku: 'simple', sonnet: 'standard', opus: 'complex' } },
};

const savedEnv: Record<string, string | undefined> = {};
let logDir = '';

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  logDir = mkdtempSync(join(tmpdir(), 'omc-jev-local-'));
  process.env.OMC_JEV_LOG_DIR = logDir;
  resetJevResolverState();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(logDir, { recursive: true, force: true });
});

describe('local Jev server stopped', () => {
  it('degrades a point to the twin within the timeout', async () => {
    // Start the server to get a free loopback port, then stop it: the endpoint is now refused.
    const server = createJevLocalServer({ backend: 'http://127.0.0.1:9/v1', log: () => {} });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));

    process.env.OMC_JEV = 'model-routing:active';
    process.env.OMC_JEV_ENDPOINT = `http://127.0.0.1:${port}/v1/systemone`;
    process.env.OMC_JEV_TIMEOUT_MS = '500';

    const started = Date.now();
    const result = await resolveJudgment({
      point: 'model-routing',
      state: { task: 'rename a variable' },
      questions: ROUTE,
      twin: () => 'sonnet',
    });
    const elapsed = Date.now() - started;

    expect(result).toEqual({ answer: 'sonnet', source: 'twin', mode: 'degraded' });
    expect(elapsed).toBeLessThan(500 + 1000);
  });
});
