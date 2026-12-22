#!/usr/bin/env node
// Detached worker of one media job: node media-worker.mjs <omcRoot> <jobId>. The tool starts it detached and does not wait.
// It tries the job's providers in order. Each attempt starts a request, polls it until it is done, failed or past its
// timeout, and then saves the output under <omcRoot>/media. A transient failure of a poll or a download (network, a
// timed-out request, 429, 5xx) is retried until the attempt's deadline; a start is never retried, because it sends paid
// work. A timed-out request is cancelled before the next provider starts. The job file records every attempt, so a failed
// provider is visible even when a later one succeeds.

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

const [omcRoot, jobId] = process.argv.slice(2);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Runs `action` again while it fails with a transient error, until `deadline`. Then the last error is thrown. */
async function retryTransient(deadline, action) {
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if (!error?.transient || Date.now() >= deadline) throw error;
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

/** One provider attempt. Returns { ok, outputPath } or { ok: false, code, oversized }; the attempt record is filled in place. */
async function runAttempt(job, name, config, attempt) {
  const adapter = ADAPTERS[name];
  const deadline = Date.now() + timeoutFor(job.kind, config);
  const env = process.env;
  let handle;
  let finished = false; // the provider reported done or failed, so its request is no longer running
  try {
    handle = await adapter.start({ kind: job.kind, prompt: job.prompt, config, env, deadline });
    for (;;) {
      const { state, error } = await retryTransient(deadline, () => adapter.poll(handle, { env, deadline }));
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
      adapter.download(handle, { env, kind: job.kind, config, deadline: resultDeadline }),
    );
    const outputPath = await retryTransient(resultDeadline, () =>
      saveDownload(download, join(omcRoot, 'media', job.id), config.maxBytes, resultDeadline),
    );
    attempt.status = 'succeeded';
    return { ok: true, outputPath };
  } catch (error) {
    const code = error?.code ?? 'provider_error';
    attempt.status = 'failed';
    attempt.error = code;
    attempt.message = providerMessage(error, env);
    if (handle && !finished && adapter.cancel) attempt.cancelError = await cancelRequest(adapter, handle, env);
    return { ok: false, code, oversized: error?.oversized ?? null };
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
    const attempt = { provider: name, status: 'running', startedAt: Date.now(), error: null };
    attempts.push(attempt);
    updateJob(omcRoot, job.id, { provider: name, attempts });
    const result = await runAttempt(job, name, config, attempt);
    if (result.ok) {
      finishWith({ status: 'succeeded', provider: name, outputPath: result.outputPath, error: null });
      return;
    }
    lastCode = result.code;
    updateJob(omcRoot, job.id, { attempts });
    // An output over the limit is already paid for, and the next provider would pay for it again: the chain stops here.
    if (result.code === 'too_large') {
      finishWith({ status: 'failed', error: lastCode, oversized: result.oversized });
      return;
    }
  }
  finishWith({ status: 'failed', error: lastCode });
}

run().catch(() => {
  // The job must not stay queued or running after the worker stops: record the failure.
  const job = readJob(omcRoot, jobId);
  if (job && !TERMINAL_STATES.includes(job.status)) {
    updateJob(omcRoot, job.id, { status: 'failed', error: 'worker_error', finishedAt: Date.now() });
  }
});
