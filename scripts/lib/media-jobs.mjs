// Job store of the background media tools (video_generate, music_generate). A job is one JSON file under
// <omcRoot>/state/media-jobs/<id>.json. The tool creates it, the detached worker moves it through its states, the wake hook
// and the status action and the SessionStart step set `delivered`. Writes are atomic (temporary file, then rename), so a reader never sees half a job.

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const MEDIA_KINDS = ['video', 'music'];
export const TERMINAL_STATES = ['succeeded', 'failed'];

/** A finished music job with the same request is returned again for this long, so a repeated call does not pay twice. */
export const MUSIC_REUSE_WINDOW_MS = 120_000;

/** A queued or running job not updated for its attempt budget plus this margin has no live worker: it is not reused. */
export const STALE_JOB_MARGIN_MS = 20 * 60_000;

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function jobsDirOf(omcRoot) {
  return join(omcRoot, 'state', 'media-jobs');
}

function jobFileOf(omcRoot, id) {
  return join(jobsDirOf(omcRoot), `${id}.json`);
}

/** SHA-256 of the kind and the prompt: the same request has the same hash. */
export function requestHashOf(kind, prompt) {
  return createHash('sha256').update(JSON.stringify([kind, prompt])).digest('hex');
}

/** The job with this id, or null when there is none or its file cannot be parsed. An id that is not a UUID is never read. */
export function readJob(omcRoot, id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null;
  const file = jobFileOf(omcRoot, id);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Writes the job atomically: a temporary file in the same directory, then rename. */
export function writeJob(omcRoot, job) {
  const dir = jobsDirOf(omcRoot);
  mkdirSync(dir, { recursive: true });
  const file = jobFileOf(omcRoot, job.id);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
  return job;
}

/** Merges `patch` into the stored job and stamps updatedAt. Returns the new job, or null when the job does not exist. */
export function updateJob(omcRoot, id, patch) {
  const job = readJob(omcRoot, id);
  if (!job) return null;
  return writeJob(omcRoot, { ...job, ...patch, updatedAt: Date.now() });
}

/**
 * A new queued job. `candidates` is the provider chain in the order the worker tries it. `options` (duration, resolution,
 * aspectRatio) goes to the adapters unchanged; an empty object is the default.
 */
export function createJob(omcRoot, { kind, prompt, candidates, options = {} }, now = Date.now()) {
  if (!MEDIA_KINDS.includes(kind)) throw new Error(`Unknown media kind: ${kind}`);
  return writeJob(omcRoot, {
    id: randomUUID(),
    kind,
    status: 'queued',
    requestHash: requestHashOf(kind, prompt),
    prompt,
    options,
    candidates,
    provider: null,
    attempts: [],
    outputPath: null,
    error: null,
    delivered: false,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
  });
}

/** Every stored job, newest first, optionally of one kind. Files that cannot be parsed are skipped. */
export function listJobs(omcRoot, kind) {
  const dir = jobsDirOf(omcRoot);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJob(omcRoot, name.slice(0, -'.json'.length)))
    .filter((job) => job && (kind === undefined || job.kind === kind))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * The SessionStart notice for finished jobs whose result was not delivered yet: the newest `limit` of them, with a header
 * line. null when there is none. A job is reported at the next session start whatever its age, until it is delivered.
 */
function undeliveredJobs(omcRoot, limit) {
  return listJobs(omcRoot)
    .filter((job) => TERMINAL_STATES.includes(job.status) && !job.delivered)
    .slice(0, limit);
}

/** The notice text for these jobs, or null when there are none. */
function noticeOf(jobs) {
  if (jobs.length === 0) return null;
  const lines = jobs.map((job) => {
    const detail = job.status === 'succeeded' ? (job.outputPath ?? 'no output path') : job.error;
    return `- media job ${job.id} (${job.kind}) ${job.status}: ${detail}`;
  });
  return ['Finished media jobs not yet reported:', ...lines].join('\n');
}

/** The notice without side effects. */
export function undeliveredSummary(omcRoot, limit = 5) {
  return noticeOf(undeliveredJobs(omcRoot, limit));
}

/** The notice, and each job it lists is marked delivered, so the next session start does not report it again. */
export function reportUndelivered(omcRoot, limit = 5) {
  const jobs = undeliveredJobs(omcRoot, limit);
  for (const job of jobs) updateJob(omcRoot, job.id, { delivered: true });
  return noticeOf(jobs);
}

/**
 * A job that answers the same request now: the same prompt and options, and either a queued or running job or, for music,
 * a succeeded one that finished within MUSIC_REUSE_WINDOW_MS. Undefined when there is none, so the caller creates a job. With
 * `candidates`, the job must also have the same provider chain, and with `liveMs`, a queued or running job must have been
 * updated within it.
 */
export function findReusableJob(omcRoot, kind, prompt, now = Date.now(), { candidates, liveMs, options = {} } = {}) {
  const requestHash = requestHashOf(kind, prompt);
  const optionsKey = JSON.stringify(options);
  return listJobs(omcRoot).find((job) => {
    if (job.requestHash !== requestHash) return false;
    if (JSON.stringify(job.options ?? {}) !== optionsKey) return false;
    if (candidates !== undefined && JSON.stringify(job.candidates) !== JSON.stringify(candidates)) return false;
    if (job.status === 'queued' || job.status === 'running') return liveMs === undefined || now - job.updatedAt <= liveMs;
    return (
      kind === 'music' &&
      job.status === 'succeeded' &&
      typeof job.finishedAt === 'number' &&
      now - job.finishedAt < MUSIC_REUSE_WINDOW_MS
    );
  });
}
