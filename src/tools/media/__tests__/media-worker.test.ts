/**
 * The media worker run as a child process against a local fake fal queue and local command providers: the retries of
 * transient provider failures, a start that is never retried, the window of a request that never answers, the
 * cancellation of a timed-out fal request, a start refused after the provider accepted it, the output limit, the message kept on an attempt, and a command provider
 * killed at its limit. No test reaches an external service.
 */
import { spawn } from 'node:child_process';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createJob, readJob, TERMINAL_STATES } from '../../../../scripts/lib/media-jobs.mjs';

const WORKER = fileURLToPath(new URL('../../../../scripts/media-worker.mjs', import.meta.url));
const MIB = 1024 * 1024;

let root = '';
let omcRoot = '';
let servers: Server[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-media-worker-'));
  omcRoot = join(root, '.omc');
  mkdirSync(omcRoot, { recursive: true });
});

afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  servers = [];
  rmSync(root, { recursive: true, force: true });
});

/** A local HTTP server for one test. It answers `handler`; the base URL is returned. */
async function localServer(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

interface FalScript {
  /** One entry per status poll: a number is the HTTP status to answer with, a string is the fal status to report. */
  statuses?: Array<number | string>;
  /** The HTTP status of the start request. */
  startStatus?: number;
  /** A status request that never gets an answer. */
  hangStatus?: boolean;
  /** Delays the answer to the second status poll, so it arrives after the attempt's deadline. */
  secondStatusDelayMs?: number;
  /** One entry per download of the output: an HTTP status to answer with before the file is served. */
  downloadStatuses?: number[];
  /** The body of every non-2xx answer. */
  errorBody?: string;
  /** The output bytes. `streamed` serves them without a content-length header. */
  fileBytes?: Buffer;
  streamed?: boolean;
  /** The HTTP status of the cancel request (PUT on cancel_url). */
  cancelStatus?: number;
  /** The status_url of the start reply when it is not on the fal server: the start is refused, not sent to that URL. */
  foreignStatusUrl?: string;
}

interface FalHits {
  starts: number;
  statusPolls: number;
  downloads: number;
  cancels: number;
}

/** A fal queue on a local server. The start reply carries a cancel_url, so a timed-out request can be cancelled. */
async function falServer(script: FalScript): Promise<{ base: string; hits: FalHits }> {
  const hits: FalHits = { starts: 0, statusPolls: 0, downloads: 0, cancels: 0 };
  const ref = { base: '' };
  const statuses = script.statuses ?? ['COMPLETED'];
  const downloadStatuses = [...(script.downloadStatuses ?? [])];
  const fileBytes = script.fileBytes ?? Buffer.alloc(1024, 1);
  const errorBody = script.errorBody ?? '';
  ref.base = await localServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'PUT' && req.url?.endsWith('/cancel')) {
      hits.cancels += 1;
      res.writeHead(script.cancelStatus ?? 200).end(errorBody);
    } else if (req.method === 'POST' && req.url === '/fal-ai/t') {
      hits.starts += 1;
      if (script.startStatus) {
        res.writeHead(script.startStatus).end(errorBody);
      } else {
        res.end(
          JSON.stringify({
            status_url: script.foreignStatusUrl ?? `${ref.base}/s`,
            response_url: `${ref.base}/r`,
            cancel_url: `${ref.base}/fal-ai/t/requests/1/cancel`,
          }),
        );
      }
    } else if (req.url === '/s') {
      if (script.hangStatus) return;
      const index = hits.statusPolls;
      const step = statuses[Math.min(index, statuses.length - 1)];
      hits.statusPolls += 1;
      const answer = () => {
        if (typeof step === 'number') res.writeHead(step).end(errorBody);
        else res.end(JSON.stringify({ status: step }));
      };
      if (index === 1 && script.secondStatusDelayMs) setTimeout(answer, script.secondStatusDelayMs);
      else answer();
    } else if (req.url === '/r') {
      res.end(JSON.stringify({ video: { url: `${ref.base}/out.mp4` } }));
    } else if (req.url === '/out.mp4') {
      hits.downloads += 1;
      const failing = downloadStatuses.shift();
      if (failing) {
        res.writeHead(failing).end();
      } else if (script.streamed) {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        for (let offset = 0; offset < fileBytes.length; offset += MIB) {
          res.write(fileBytes.subarray(offset, offset + MIB));
        }
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(fileBytes.length) }).end(fileBytes);
      }
    } else {
      res.writeHead(404).end();
    }
  });
  return { base: ref.base, hits };
}

/** A command provider: a script that runs `body` after its imports. The worker passes OUT_DIR in the environment. */
function writeCommandProvider(body: string): string[] {
  const script = join(root, 'provider.mjs');
  writeFileSync(script, ["import { writeFileSync } from 'node:fs';", "import { join } from 'node:path';", body].join('\n'));
  return [process.execPath, script];
}

function configDirWith(config: unknown): string {
  const dir = join(root, 'config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.omc-config.json'), JSON.stringify(config));
  return dir;
}

/** Runs the worker for one job as a child process, the way the tool starts it, and resolves with its exit code. */
function runWorker(jobId: string, configDir: string): Promise<number | null> {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir, FAL_KEY: 'test-key', OUT_DIR: root };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WORKER, omcRoot, jobId], { env, stdio: 'ignore' });
    child.once('exit', (code) => resolve(code));
  });
}

/** Creates one video job with these providers, runs the worker to its end and returns the stored job. */
async function runJob(candidates: string[], config: unknown) {
  const job = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates });
  await runWorker(job.id, configDirWith(config));
  const done = readJob(omcRoot, job.id);
  if (!done) throw new Error('the job file is missing');
  expect(TERMINAL_STATES).toContain(done.status);
  return done;
}

describe('media worker: retries, cancellation and limits', { timeout: 30_000 }, () => {
  it('a transient poll failure (503, then 429) is retried, the job succeeds, and the start is sent once', async () => {
    const fal = await falServer({ statuses: [503, 429, 'COMPLETED'] });
    const job = await runJob(['fal'], { media: { falBaseUrl: fal.base, models: { video: { fal: 'fal-ai/t' } } } });

    expect(job).toMatchObject({ status: 'succeeded', provider: 'fal' });
    expect(fal.hits.statusPolls).toBe(3);
    expect(fal.hits.starts).toBe(1);
  });

  it('a transient failure of the result download (502) is retried until the file arrives', async () => {
    const fal = await falServer({ downloadStatuses: [502] });
    const job = await runJob(['fal'], { media: { falBaseUrl: fal.base, models: { video: { fal: 'fal-ai/t' } } } });

    expect(job).toMatchObject({ status: 'succeeded' });
    expect(fal.hits.downloads).toBe(2);
  });

  it('a start is never retried: a 503 on the start ends the attempt with its message, sent once', async () => {
    const fal = await falServer({ startStatus: 503, errorBody: 'busy' });
    const job = await runJob(['fal'], { media: { falBaseUrl: fal.base, models: { video: { fal: 'fal-ai/t' } } } });

    expect(job).toMatchObject({ status: 'failed', error: 'provider_error' });
    expect(job.attempts[0]?.message).toBe('fal request failed (503): busy');
    expect(fal.hits.starts).toBe(1);
  });

  it('a 4xx other than 429 ends the attempt at once: one poll, and the message is kept', async () => {
    const fal = await falServer({ statuses: [401], errorBody: 'invalid key' });
    const job = await runJob(['fal'], { media: { falBaseUrl: fal.base, models: { video: { fal: 'fal-ai/t' } } } });

    expect(job).toMatchObject({ status: 'failed' });
    expect(fal.hits.statusPolls).toBe(1);
    expect(job.attempts[0]?.message).toBe('fal request failed (401): invalid key');
  });

  it('the message of an attempt has no key and is cut to 300 characters', async () => {
    const fal = await falServer({ statuses: [401], errorBody: `key test-key ${'x'.repeat(400)}` });
    const job = await runJob(['fal'], { media: { falBaseUrl: fal.base, models: { video: { fal: 'fal-ai/t' } } } });

    const message = job.attempts[0]?.message ?? '';
    expect(message).toContain('[redacted]');
    expect(message).not.toContain('test-key');
    expect(message.length).toBeLessThanOrEqual(300);
  });

  it('a request that never gets an answer ends at its own 30 s window, not at the 1 s attempt limit', { timeout: 45_000 }, async () => {
    const fal = await falServer({ hangStatus: true });
    const started = Date.now();
    const job = await runJob(['fal'], {
      media: { falBaseUrl: fal.base, models: { video: { fal: 'fal-ai/t', timeoutMs: 1000 } } },
    });

    // The window does not follow the attempt's remaining time: the hung poll runs its full window before the attempt ends.
    expect(Date.now() - started).toBeGreaterThanOrEqual(25_000);
    expect(Date.now() - started).toBeLessThan(40_000);
    expect(job).toMatchObject({ status: 'failed', error: 'provider_error' });
    expect(job.attempts[0]?.message).toMatch(/^fal request failed/);
  });

  it('a reply that arrives after the attempt deadline is still used: the poll is not cut at the deadline', { timeout: 20_000 }, async () => {
    const fal = await falServer({ statuses: ['IN_PROGRESS', 'COMPLETED'], secondStatusDelayMs: 1500 });
    const job = await runJob(['fal'], {
      media: { falBaseUrl: fal.base, models: { video: { fal: 'fal-ai/t', timeoutMs: 1000 } } },
    });

    expect(job).toMatchObject({ status: 'succeeded', provider: 'fal' });
    expect(fal.hits.starts).toBe(1);
    expect(fal.hits.cancels).toBe(0);
  });

  it('a start refused after the provider accepted it ends the job: the next provider does not run', async () => {
    const fal = await falServer({ foreignStatusUrl: 'https://elsewhere.example/s' });
    const job = await runJob(['fal', 'command'], {
      media: {
        falBaseUrl: fal.base,
        models: {
          video: {
            fal: 'fal-ai/t',
            command: writeCommandProvider("writeFileSync(join(process.env.OUT_DIR, 'command-ran'), 'yes');"),
          },
        },
      },
    });

    expect(job).toMatchObject({ status: 'failed', error: 'provider_error' });
    expect(job.attempts.map((attempt) => attempt.provider)).toEqual(['fal']);
    expect(job.attempts[0]?.message).toContain('the key is not sent');
    expect(fal.hits.starts).toBe(1);
    // The refused request is cancelled at its cancel_url, which is on the fal origin.
    expect(fal.hits.cancels).toBe(1);
    expect(existsSync(join(root, 'command-ran'))).toBe(false);
  });

  it('a timed-out fal request is cancelled through its cancel_url before the job ends', async () => {
    const fal = await falServer({ statuses: ['IN_PROGRESS'] });
    const job = await runJob(['fal'], {
      media: { falBaseUrl: fal.base, models: { video: { fal: 'fal-ai/t', timeoutMs: 1000 } } },
    });

    expect(job).toMatchObject({ status: 'failed', error: 'timeout' });
    expect(fal.hits.cancels).toBe(1);
    expect(job.attempts[0]?.cancelError).toBeNull();
  });

  it('a cancel the provider refuses is recorded in the attempt', async () => {
    const fal = await falServer({ statuses: ['IN_PROGRESS'], cancelStatus: 500 });
    const job = await runJob(['fal'], {
      media: { falBaseUrl: fal.base, models: { video: { fal: 'fal-ai/t', timeoutMs: 1000 } } },
    });

    expect(job).toMatchObject({ status: 'failed', error: 'timeout' });
    expect(job.attempts[0]?.cancelError).toBe('fal request failed (500)');
  });

  it('an output over the limit fails the job as too_large, names it, and the next provider does not run', async () => {
    const fal = await falServer({ fileBytes: Buffer.alloc(17 * MIB, 3) });
    const command = writeCommandProvider("writeFileSync(join(process.env.OUT_DIR, 'command-ran'), 'x');");
    const job = await runJob(['fal', 'command'], {
      media: { falBaseUrl: fal.base, models: { video: { fal: 'fal-ai/t', command } } },
    });

    expect(job).toMatchObject({
      status: 'failed',
      error: 'too_large',
      oversized: { location: `${fal.base}/out.mp4`, limitBytes: 16 * MIB },
    });
    expect(job.attempts).toHaveLength(1);
    expect(existsSync(join(root, 'command-ran'))).toBe(false);
  });

  it('a paid result whose download fails transiently is downloaded again by the same provider, and the next provider does not start', async () => {
    const fal = await falServer({ downloadStatuses: [502] });
    const command = writeCommandProvider("writeFileSync(join(process.env.OUT_DIR, 'command-ran'), 'x');");
    const job = await runJob(['fal', 'command'], {
      media: { falBaseUrl: fal.base, models: { video: { fal: 'fal-ai/t', command } } },
    });

    expect(job).toMatchObject({ status: 'succeeded', provider: 'fal' });
    expect(fal.hits.starts).toBe(1);
    expect(fal.hits.downloads).toBe(2);
    expect(existsSync(join(root, 'command-ran'))).toBe(false);
  });

  it('an output without content-length that passes the limit while it streams is refused, and no file is left', async () => {
    const fal = await falServer({ fileBytes: Buffer.alloc(17 * MIB, 3), streamed: true });
    const job = await runJob(['fal'], { media: { falBaseUrl: fal.base, models: { video: { fal: 'fal-ai/t' } } } });

    expect(job).toMatchObject({ status: 'failed', error: 'too_large' });
    const media = join(omcRoot, 'media');
    expect(existsSync(media) ? readdirSync(media) : []).toEqual([]);
  });

  it('a command provider that runs past its time limit is killed', async () => {
    const heartbeat = join(root, 'beat');
    const command = writeCommandProvider(`setInterval(() => writeFileSync(${JSON.stringify(heartbeat)}, String(Date.now())), 50);`);
    const job = await runJob(['command'], { media: { models: { video: { command, timeoutMs: 1000 } } } });

    expect(job).toMatchObject({ status: 'failed', error: 'timeout' });
    // A killed provider writes no more heartbeats: the file stops changing once the job has ended.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const atEnd = readFileSync(heartbeat, 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(readFileSync(heartbeat, 'utf8')).toBe(atEnd);
  });
});
