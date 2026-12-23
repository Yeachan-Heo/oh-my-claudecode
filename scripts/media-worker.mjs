#!/usr/bin/env node
// Detached worker of one media job: node media-worker.mjs <omcRoot> <jobId>. The tool starts it detached and does not wait.
// It tries the job's providers in order. Each attempt starts a request, polls it until it is done, failed or past its
// timeout, and then saves the output under <omcRoot>/media. A transient failure of a poll or a download (no reply, a
// timed-out request, 408, 429, 5xx) is retried until the attempt's deadline. A start is paid, so it is repeated only up to the
// configured retries (0 by default), and only when the provider answers that the repeat is safe. A start that the provider may
// have accepted ends the job: no later provider runs, and a request that may still run is cancelled. SIGTERM or SIGINT cancels the running request at the provider and fails the
// job with `cancelled`. The job file records every attempt, so a failed provider is visible even when a later one succeeds.

import { join } from 'node:path';
import { TERMINAL_STATES, readJob, updateJob } from './lib/media-jobs.mjs';
import {
  ADAPTERS,
  RESULT_GRACE_MS,
  providerMessage,
  readMediaConfig,
  saveDownload,
  timeoutFor,
} from './lib/media-providers.mjs';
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

/** Runs `action` again while it fails with a transient error, until `deadline` or an interrupt. Then the last error is thrown. */
async function retryTransient(deadline, action) {
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if (!error?.transient || interrupted || Date.now() >= deadline) throw error;
      await sleep(POLL_INTERVAL_MS);
    }
  }
}

/** Cancels a request that may still run and waits for the answer, so the next provider starts only after it. Returns null, or the message of a failed cancel. */
async function cancelRequest(adapter, handle, env) {
  try {
    await adapter.cancel(handle, { env });
    return null;
  } catch (error) {
    return providerMessage(error, env);
  }
}

/**
 * One provider attempt. Returns { ok, outputPath, artifact } or { ok: false, code, oversized, retryable, retryAfterMs, sent };
 * the attempt record is filled in place. Only a failure of the start request is retryable: a request that was accepted is
 * cancelled, not sent again. A request that was sent (sent: true) is never handed to another provider.
 */
async function runAttempt(job, name, config, attempt) {
  const adapter = ADAPTERS[name];
  const deadline = Date.now() + timeoutFor(job.kind, config);
  const env = process.env;
  let handle;
  let finished = false; // the provider reported done or failed, so its request is no longer running
  try {
    if (interrupted) throw failure('cancelled', 'The job was cancelled.');
    // The key is the job id: a repeated start of this job reaches the provider with the same key. The caller's key only reuses
    // jobs here (media-jobs.mjs); a key sent with another prompt or provider chain must not reach the provider as the same request.
    handle = await adapter.start({
      kind: job.kind,
      prompt: job.prompt,
      idempotencyKey: job.id,
      params: job.params ?? undefined,
      config,
      env,
      deadline,
      signal: stop.signal,
    });
    for (;;) {
      if (interrupted) throw failure('cancelled', 'The job was cancelled.');
      // A poll sends no new request, so a repeat does not bill the job twice.
      const { state, error } = await retryTransient(deadline, () => adapter.poll(handle, { env, signal: stop.signal }));
      if (state === 'done') {
        finished = true;
        break;
      }
      if (state === 'failed') {
        finished = true;
        throw failure('provider_error', error);
      }
      if (Date.now() >= deadline) throw failure('timeout', 'The provider did not finish within the timeout.');
      await sleep(POLL_INTERVAL_MS);
    }
    // A finished result is already paid for, so it gets its download window even when the attempt's deadline has passed.
    const resultDeadline = Math.max(deadline, Date.now() + RESULT_GRACE_MS);
    const download = await retryTransient(resultDeadline, () =>
      adapter.download(handle, { env, kind: job.kind, config, signal: stop.signal }),
    );
    // An interrupt during the download must not end in a saved file: the job is cancelled.
    if (interrupted) throw failure('cancelled', 'The job was cancelled.');
    const saved = await retryTransient(resultDeadline, () =>
      saveDownload(download, join(omcRoot, 'media', job.id), config.maxBytes, resultDeadline, stop.signal),
    );
    attempt.status = 'succeeded';
    return {
      ok: true,
      outputPath: saved.path,
      artifact: { mimeType: saved.mimeType, sizeBytes: saved.sizeBytes, sha256: saved.sha256 },
    };
  } catch (error) {
    // After an interrupt every failure is a cancellation, including the abort error of the request that was running.
    const code = interrupted ? 'cancelled' : (error?.code ?? 'provider_error');
    attempt.status = 'failed';
    attempt.error = code;
    attempt.message = providerMessage(error, env);
    if (handle && !finished && adapter.cancel) attempt.cancelError = await cancelRequest(adapter, handle, env);
    // Only a start failure (no handle) may be retried: a request that was accepted is not sent again.
    const retryable = handle === undefined && error?.retryable === true;
    // With a handle the provider has the request; without one the adapter says whether the start may have created the job.
    const sent = handle !== undefined || error?.paid === true;
    return { ok: false, code, oversized: error?.oversized ?? null, retryable, retryAfterMs: error?.retryAfterMs, sent };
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
      // An output over the limit is already paid for, and the next provider would pay for it again: the chain stops here.
      if (result.code === 'too_large') {
        finishWith({ status: 'failed', error: lastCode, oversized: result.oversized });
        return;
      }
      if (result.retryable && !interrupted && tries < config.models[job.kind].retries) {
        // The provider's Retry-After when it sent one, else 1 s, 2 s, 4 s and so on; never more than MAX_RETRY_DELAY_MS.
        await sleep(Math.min(result.retryAfterMs ?? 1000 * 2 ** tries, MAX_RETRY_DELAY_MS));
        continue;
      }
      // A sent request ends the job here: another provider would bill a second video.
      sent = result.sent;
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
