/**
 * Background media jobs (video_generate, music_generate): the job store, the provider chain and adapters, the worker
 * that runs a job, the wake hook and the delivery at session start. Provider HTTP is a real local server; no test
 * reaches an external service.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MUSIC_REUSE_WINDOW_MS,
  createJob,
  findReusableJob,
  jobsDirOf,
  listJobs,
  readJob,
  requestHashOf,
  updateJob,
} from '../../../../scripts/lib/media-jobs.mjs';

let root = '';
let omcRoot = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-media-'));
  omcRoot = join(root, '.omc');
  mkdirSync(omcRoot, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('media jobs: the job store (08.1)', () => {
  it('creates a queued job file under state/media-jobs with the fields of the plan', () => {
    const job = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates: ['fal'] });

    expect(job.status).toBe('queued');
    expect(job.delivered).toBe(false);
    expect(job.attempts).toEqual([]);
    expect(job.outputPath).toBeNull();
    expect(job.requestHash).toBe(requestHashOf('video', 'x'));
    const onDisk = JSON.parse(readFileSync(join(jobsDirOf(omcRoot), `${job.id}.json`), 'utf8'));
    expect(onDisk).toMatchObject({ id: job.id, kind: 'video', status: 'queued', requestHash: job.requestHash });
  });

  it('returns the same job for the same request while it is queued or running', () => {
    const first = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates: ['fal'] });

    expect(findReusableJob(omcRoot, 'video', 'x', Date.now())?.id).toBe(first.id);
    updateJob(omcRoot, first.id, { status: 'running' });
    expect(findReusableJob(omcRoot, 'video', 'x', Date.now())?.id).toBe(first.id);
    expect(findReusableJob(omcRoot, 'video', 'other prompt', Date.now())).toBeUndefined();
  });

  it('reuses a finished music job for 120 s, but not a finished video job', () => {
    const music = createJob(omcRoot, { kind: 'music', prompt: 'x', candidates: ['fal'] });
    const video = createJob(omcRoot, { kind: 'video', prompt: 'x', candidates: ['fal'] });
    const finishedAt = Date.now();
    updateJob(omcRoot, music.id, { status: 'succeeded', finishedAt });
    updateJob(omcRoot, video.id, { status: 'succeeded', finishedAt });

    expect(findReusableJob(omcRoot, 'music', 'x', finishedAt + MUSIC_REUSE_WINDOW_MS - 1)?.id).toBe(music.id);
    expect(findReusableJob(omcRoot, 'music', 'x', finishedAt + MUSIC_REUSE_WINDOW_MS)).toBeUndefined();
    expect(findReusableJob(omcRoot, 'video', 'x', finishedAt)).toBeUndefined();
  });

  it('does not read a job whose id is not a UUID, so an id cannot point outside the jobs directory', () => {
    expect(readJob(omcRoot, '../../secret')).toBeNull();
    expect(readJob(omcRoot, 'not-a-uuid')).toBeNull();
  });

  it('lists jobs of one kind, newest first, and leaves no temporary file behind', () => {
    const older = createJob(omcRoot, { kind: 'video', prompt: 'a', candidates: ['fal'] }, 1_000);
    const newer = createJob(omcRoot, { kind: 'video', prompt: 'b', candidates: ['fal'] }, 2_000);
    createJob(omcRoot, { kind: 'music', prompt: 'c', candidates: ['fal'] }, 3_000);

    expect(listJobs(omcRoot, 'video').map((job) => job.id)).toEqual([newer.id, older.id]);
    expect(readdirSync(jobsDirOf(omcRoot)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
