/**
 * Live checks for the S3 provider against a real bucket. They are skipped unless the owner sets
 * OMC_ARTIFACT_LIVE_S3_BUCKET and OMC_ARTIFACT_LIVE_S3_PUBLIC_BASE_URL (plus the AWS keys, or AWS_PROFILE), so CI never
 * reaches a real endpoint. Each run publishes, updates and deletes one artifact under a random ID, then checks the link.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { artifactTools } from '../artifact-tools.js';
import { s3Provider } from '../artifact/s3.js';
import type { OptInEnv } from '../opt-in-tools.js';

const live = process.env.OMC_ARTIFACT_LIVE_S3_BUCKET !== undefined && process.env.OMC_ARTIFACT_LIVE_S3_PUBLIC_BASE_URL !== undefined;

describe.skipIf(!live)('artifact live: S3', () => {
  it('publishes, updates and deletes one artifact', async () => {
    const env: OptInEnv = {
      ...process.env,
      OMC_ARTIFACT_S3_BUCKET: process.env.OMC_ARTIFACT_LIVE_S3_BUCKET,
      OMC_ARTIFACT_S3_PUBLIC_BASE_URL: process.env.OMC_ARTIFACT_LIVE_S3_PUBLIC_BASE_URL,
      OMC_ARTIFACT_S3_ENDPOINT: process.env.OMC_ARTIFACT_LIVE_S3_ENDPOINT,
      OMC_ARTIFACT_S3_PREFIX: 'omc-live-test',
    };
    const root = mkdtempSync(join(tmpdir(), 'artifact-live-'));
    try {
      const provider = s3Provider(env);
      if (provider === undefined) throw new Error('the live S3 settings are incomplete');
      const tools = artifactTools({ root, providers: { s3: provider } });
      const call = async (name: string, args: Record<string, unknown>) => {
        const tool = tools.find((item) => item.name === name);
        if (!tool) throw new Error(`no tool ${name}`);
        const result = await tool.handler(args);
        expect(result.isError, result.content[0]?.text).not.toBe(true);
        return result.content[0]?.text ?? '';
      };
      const id = `live-${Date.now().toString(36)}`;
      const site = join(root, 'site');
      mkdirSync(site, { recursive: true });
      writeFileSync(join(site, 'index.html'), '<h1>live</h1>');
      const published = await call('artifact_publish', { dir: 'site', provider: 's3', id, confirm_public: true });
      const url = /https?:\/\/\S+/.exec(published)?.[0] ?? '';
      expect((await fetch(url)).status).toBe(200);

      writeFileSync(join(site, 'extra.txt'), 'second file');
      await call('artifact_publish', { dir: 'site', provider: 's3', id, confirm_public: true });
      expect((await fetch(url.replace(/index\.html$/, 'extra.txt'))).status).toBe(200);

      await call('artifact_delete', { id });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
