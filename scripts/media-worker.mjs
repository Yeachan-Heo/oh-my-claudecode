#!/usr/bin/env node
// Detached worker of one media job: node media-worker.mjs <omcRoot> <jobId>. The tool starts it detached and does not wait.
// It tries the job's providers in order. A provider's start request is repeated up to the configured retries when the
// provider answers with a retryable error. Each attempt starts a request, polls it until it is done, failed or past its
// timeout, and then saves the output under <omcRoot>/media. The job file records every attempt, so a failed provider is
// visible even when a later one succeeds. SIGTERM or SIGINT cancels the running request at the provider and fails the job
// with `cancelled`.

import { join } from 'node:path';
import { TERMINAL_STATES, readJob, updateJob } from './lib/media-jobs.mjs';
import { ADAPTERS, readMediaConfig, saveDownload, timeoutFor } from './lib/media-providers.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const POLL_INTERVAL_MS = 1000;
const MAX_RETRY_DELAY_MS = 30_000;

const [omcRoot, jobId] = process.argv.slice(2);

// SIGTERM and SIGINT set the flag and abort `stop`: the running request and the waits end at once. The attempt loop also
// checks the flag before each start, poll and save.
const stop = new AbortController();
let interrupted = false;
const interrupt = () => {
  interrupted = true;
  stop.abort();
};
process.on('SIGTERM', interrupt);
process.on('SIGINT', interrupt);

function sleep(ms) {
  return new Promise((resolve) => {
    if (stop.signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    stop.signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Cancels the provider request of a handle. Best effort: the job is already ending, so a failed cancel is not reported. */
async function cancelRemote(adapter, handle) {
  try {
    await adapter.cancel?.(handle);
  } catch {
    // The provider keeps its own record of the request; the job's outcome does not depend on this call.
  }
}

/**
 * One provider attempt. Returns { ok, outputPath, artifact } or { ok: false, code, retryable, sent }; the attempt record is
 * filled in place. Only a failure of the start request is retryable. A request that was sent (sent: true) is never handed to
 * another provider: a failure after it ends the job.
 */
async function runAttempt(job, name, config, attempt) {
  const adapter = ADAPTERS[name];
  const deadline = Date.now() + timeoutFor(job.kind, config);
  const env = process.env;
  // After an interrupt every failure is a cancellation, including the abort error of the request that was running.
  const fail = (error, retryable, sent) => {
    const code = interrupted ? 'cancelled' : (error?.code ?? 'provider_error');
    attempt.status = 'failed';
    attempt.error = code;
    return { ok: false, code, retryable, retryAfterMs: error?.retryAfterMs, sent };
  };

  let handle;
  try {
    if (interrupted) throw failure('cancelled', 'The job was cancelled.');
    // The key is the job's own, or the job id: a repeated start of this job then reaches the provider with the same key.
    handle = await adapter.start({
      kind: job.kind,
      prompt: job.prompt,
      idempotencyKey: job.idempotencyKey ?? job.id,
      params: job.params ?? undefined,
      config,
      env,
      signal: stop.signal,
    });
  } catch (error) {
    return fail(error, error?.retryable === true, error?.paid === true);
  }

  try {
    for (;;) {
      if (interrupted) throw failure('cancelled', 'The job was cancelled.');
      const { state, error } = await adapter.poll(handle, { env, signal: stop.signal });
      if (state === 'done') break;
      if (state === 'failed') throw failure('provider_error', error);
      if (Date.now() >= deadline) throw failure('timeout', 'The provider did not finish within the timeout.');
      await sleep(POLL_INTERVAL_MS);
    }
    const download = await adapter.download(handle, { env, kind: job.kind, config, signal: stop.signal });
    // An interrupt during the last poll or the download must not end in a saved file: the job is cancelled.
    if (interrupted) throw failure('cancelled', 'The job was cancelled.');
    const saved = await saveDownload(download, join(omcRoot, 'media', job.id), config.maxBytes, stop.signal);
    attempt.status = 'succeeded';
    return {
      ok: true,
      outputPath: saved.path,
      artifact: { mimeType: saved.mimeType, sizeBytes: saved.sizeBytes, sha256: saved.sha256 },
    };
  } catch (error) {
    await cancelRemote(adapter, handle);
    // The handle exists: the provider has the request, so the job ends here.
    return fail(error, false, true);
  }
}

async function run() {
  const job = readJob(omcRoot, jobId);
  if (!job || TERMINAL_STATES.includes(job.status)) return;

  const attempts = [];
  const finishWith = (patch) => updateJob(omcRoot, job.id, { ...patch, attempts, finishedAt: Date.now() });
  let config;
  try {
    config = readMediaConfig();
  } catch {
    finishWith({ status: 'failed', error: 'config_error' });
    return;
  }

  updateJob(omcRoot, job.id, { status: 'running' });
  let lastCode = 'no_provider';
  let sent = false;
  for (const name of job.candidates) {
    if (interrupted || sent) break;
    for (let tries = 0; ; tries += 1) {
      const attempt = { provider: name, status: 'running', startedAt: Date.now(), error: null };
      attempts.push(attempt);
      updateJob(omcRoot, job.id, { provider: name, attempts });
      const result = await runAttempt(job, name, config, attempt);
      if (result.ok) {
        finishWith({
          status: 'succeeded',
          provider: name,
          outputPath: result.outputPath,
          artifact: result.artifact,
          error: null,
        });
        return;
      }
      lastCode = result.code;
      updateJob(omcRoot, job.id, { attempts });
      if (result.retryable && !interrupted && tries < config.models[job.kind].retries) {
        // The provider's Retry-After when it sent one, else 1 s, 2 s, 4 s and so on; never more than MAX_RETRY_DELAY_MS.
        await sleep(Math.min(result.retryAfterMs ?? 1000 * 2 ** tries, MAX_RETRY_DELAY_MS));
        continue;
      }
      // A sent request ends the job here: another provider would bill a second video.
      sent = result.sent === true;
      break;
    }
  }
  finishWith({ status: 'failed', error: interrupted ? 'cancelled' : lastCode });
}

run().catch(() => {
  // The job must not stay queued or running after the worker stops: record the failure.
  const job = readJob(omcRoot, jobId);
  if (job && !TERMINAL_STATES.includes(job.status)) {
    updateJob(omcRoot, job.id, { status: 'failed', error: 'worker_error', finishedAt: Date.now() });
  }
});
