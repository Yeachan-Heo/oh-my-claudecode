#!/usr/bin/env node
// Detached worker of one media job: node media-worker.mjs <omcRoot> <jobId>. The tool starts it detached and does not wait.
// It tries the job's providers in order. Each attempt starts a request, polls it until it is done, failed or past its
// timeout, and then saves the output under <omcRoot>/media. The job file records every attempt, so a failed provider is
// visible even when a later one succeeds.

import { join } from 'node:path';
import { TERMINAL_STATES, readJob, updateJob } from './lib/media-jobs.mjs';
import { ADAPTERS, readMediaConfig, saveDownload, timeoutFor } from './lib/media-providers.mjs';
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

/** One provider attempt. Returns { ok, outputPath } or { ok: false, code }; the attempt record is filled in place. */
async function runAttempt(job, name, config, attempt) {
  const adapter = ADAPTERS[name];
  const deadline = Date.now() + timeoutFor(job.kind, config);
  const env = process.env;
  let handle;
  try {
    handle = await adapter.start({ kind: job.kind, prompt: job.prompt, options: job.options ?? {}, config, env });
    for (;;) {
      const { state, error } = await adapter.poll(handle, { env });
      if (state === 'done') break;
      if (state === 'failed') throw failure('provider_error', error);
      if (Date.now() >= deadline) throw failure('timeout', 'The provider did not finish within the timeout.');
      await sleep(POLL_INTERVAL_MS);
    }
    const download = await adapter.download(handle, { env, kind: job.kind, config });
    const outputPath = await saveDownload(download, join(omcRoot, 'media', job.id), config.maxBytes);
    attempt.status = 'succeeded';
    return { ok: true, outputPath };
  } catch (error) {
    if (handle && adapter.cancel) adapter.cancel(handle);
    const code = error?.code ?? 'provider_error';
    attempt.status = 'failed';
    attempt.error = code;
    return { ok: false, code };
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
