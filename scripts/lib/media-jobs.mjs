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

/**
 * SHA-256 of the kind, the prompt and the parameters: the same request has the same hash. A request with an idempotency key
 * hashes the key too, and one with video parameters hashes them, so the same prompt under another key or other parameters is
 * another request.
 */
export function requestHashOf(kind, prompt, idempotencyKey, params) {
  const parts = [kind, prompt];
  if (idempotencyKey !== undefined || params !== undefined) parts.push(idempotencyKey ?? null);
  if (params !== undefined) parts.push(params);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

const JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed'];

/** A stored job has the fields that the tool, the worker and the notice read. Any other file in the directory is not a job. */
function isJobShape(job, id) {
  return (
    job !== null &&
    typeof job === 'object' &&
    job.id === id &&
    MEDIA_KINDS.includes(job.kind) &&
    JOB_STATUSES.includes(job.status) &&
    typeof job.delivered === 'boolean' &&
    typeof job.createdAt === 'number' &&
    typeof job.updatedAt === 'number'
  );
}

/** The job with this id, or null when there is none, its file cannot be parsed or its shape is not a job. An id that is not a UUID is never read. */
export function readJob(omcRoot, id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null;
  const file = jobFileOf(omcRoot, id);
  if (!existsSync(file)) return null;
  let job;
  try {
    job = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  return isJobShape(job, id) ? job : null;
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
 * A new queued job. `candidates` is the provider chain in the order the worker tries it. `idempotencyKey` is the caller's
 * key for this request, if it gave one. `params` are the video parameters of the request (duration, resolution, aspect_ratio),
 * if it gave any.
 */
export function createJob(omcRoot, { kind, prompt, candidates, idempotencyKey, params }, now = Date.now()) {
  if (!MEDIA_KINDS.includes(kind)) throw new Error(`Unknown media kind: ${kind}`);
  return writeJob(omcRoot, {
    id: randomUUID(),
    kind,
    status: 'queued',
    requestHash: requestHashOf(kind, prompt, idempotencyKey, params),
    prompt,
    candidates,
    idempotencyKey: idempotencyKey ?? null,
    params: params ?? null,
    provider: null,
    attempts: [],
    outputPath: null,
    artifact: null,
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

const DETAIL_MAX_CHARS = 300;

/** One line of at most `max` characters. Control characters and line breaks become spaces, so a stored value cannot add lines. */
function plainText(value, max) {
  return String(value ?? '').replace(/\p{Cc}+/gu, ' ').trim().slice(0, max);
}

/** The notice text for these jobs, or null when there are none. The stored error and output path are flattened and bounded. */
function noticeOf(jobs) {
  if (jobs.length === 0) return null;
  const lines = jobs.map((job) => {
    const detail =
      job.status === 'succeeded'
        ? plainText(job.outputPath, DETAIL_MAX_CHARS) || 'no output path'
        : plainText(job.error, DETAIL_MAX_CHARS) || 'no error';
    return `- media job ${job.id} (${job.kind}) ${job.status}: ${detail}`;
  });
  return ['Finished media jobs not yet reported:', ...lines].join('\n');
}

/** The notice and the ids of the jobs it lists, without side effects. null when there is none. */
export function undeliveredNotice(omcRoot, limit = 5) {
  const jobs = undeliveredJobs(omcRoot, limit);
  const text = noticeOf(jobs);
  return text === null ? null : { text, jobIds: jobs.map((job) => job.id) };
}

/** The notice text without side effects. */
export function undeliveredSummary(omcRoot, limit = 5) {
  return undeliveredNotice(omcRoot, limit)?.text ?? null;
}

/**
 * Marks these jobs delivered. The caller does this only once their notice is in the SessionStart output. A job whose mark cannot
 * be written stays undelivered, so the next start reports it again; the other jobs are still marked.
 */
export function markMediaJobsDelivered(omcRoot, jobIds) {
  for (const id of jobIds) {
    try {
      updateJob(omcRoot, id, { delivered: true });
    } catch {
      // Left undelivered: the notice repeats at the next start.
    }
  }
}

/**
 * A job that answers the same request now: a queued or running one. A succeeded one is returned again for a keyed request at
 * any time, and for music within MUSIC_REUSE_WINDOW_MS when there is no key. Undefined when there is none, so the caller
 * creates a job. With `options.candidates` the job must also have the same provider chain, and with `options.liveMs` a queued
 * or running job must have been updated within it. `options.idempotencyKey` is the key of a keyed request
 * and `options.params` are the video parameters of the request; both enter the request hash.
 */
export function findReusableJob(omcRoot, kind, prompt, now = Date.now(), { candidates, liveMs, idempotencyKey, params } = {}) {
  const requestHash = requestHashOf(kind, prompt, idempotencyKey, params);
  return listJobs(omcRoot).find((job) => {
    if (job.requestHash !== requestHash) return false;
    if (candidates !== undefined && JSON.stringify(job.candidates) !== JSON.stringify(candidates)) return false;
    if (job.status === 'queued' || job.status === 'running') return liveMs === undefined || now - job.updatedAt <= liveMs;
    if (job.status !== 'succeeded') return false;
    if (idempotencyKey !== undefined) return true;
    return (
      kind === 'music' && typeof job.finishedAt === 'number' && now - job.finishedAt < MUSIC_REUSE_WINDOW_MS
    );
  });
}
