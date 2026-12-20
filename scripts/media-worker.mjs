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

const POLL_INTERVAL_MS = 1000;

const [omcRoot, jobId] = process.argv.slice(2);

// The handler only sets the flag: the attempt loop checks it before each start, poll and save.
let interrupted = false;
const interrupt = () => {
  interrupted = true;
};
process.on('SIGTERM', interrupt);
process.on('SIGINT', interrupt);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
 * One provider attempt. Returns { ok, outputPath, artifact } or { ok: false, code, retryable }; the attempt record is filled
 * in place. Only a failure of the start request is retryable: a request that was accepted is cancelled, not sent again.
 */
async function runAttempt(job, name, config, attempt) {
  const adapter = ADAPTERS[name];
  const deadline = Date.now() + timeoutFor(job.kind, config);
  const env = process.env;
  const fail = (error, retryable) => {
    const code = error?.code ?? 'provider_error';
    attempt.status = 'failed';
    attempt.error = code;
    return { ok: false, code, retryable };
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
    });
  } catch (error) {
    return fail(error, error?.retryable === true);
  }

  try {
    for (;;) {
      if (interrupted) throw failure('cancelled', 'The job was cancelled.');
      const { state, error } = await adapter.poll(handle, { env });
      if (state === 'done') break;
      if (state === 'failed') throw failure('provider_error', error);
      if (Date.now() >= deadline) throw failure('timeout', 'The provider did not finish within the timeout.');
      await sleep(POLL_INTERVAL_MS);
    }
    const download = await adapter.download(handle, { env, kind: job.kind, config });
    const saved = await saveDownload(download, join(omcRoot, 'media', job.id), config.maxBytes);
    attempt.status = 'succeeded';
    return {
      ok: true,
      outputPath: saved.path,
      artifact: { mimeType: saved.mimeType, sizeBytes: saved.sizeBytes, sha256: saved.sha256 },
    };
  } catch (error) {
    await cancelRemote(adapter, handle);
    return fail(error, false);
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
  for (const name of job.candidates) {
    if (interrupted) break;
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
      if (!result.retryable || interrupted || tries >= config.models[job.kind].retries) break;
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
