export type MediaKind = 'video' | 'music';
export type MediaJobState = 'queued' | 'running' | 'succeeded' | 'failed';

export interface MediaAttempt {
  provider: string;
  status: 'running' | 'succeeded' | 'failed';
  startedAt: number;
  error?: string;
  message?: string;
  cancelError?: string | null;
}

/** Options of one request. Each one is passed to the adapter that supports it; an unset one is left out. */
export interface MediaRequestOptions {
  duration?: number;
  resolution?: string;
  aspectRatio?: string;
}

/** The saved output's type and checksum. Its path is the job's outputPath. */
export interface MediaArtifact {
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

export interface MediaJob {
  id: string;
  kind: MediaKind;
  status: MediaJobState;
  requestHash: string;
  prompt: string;
  options: MediaRequestOptions;
  candidates: string[];
  idempotencyKey: string | null;
  provider: string | null;
  attempts: MediaAttempt[];
  outputPath: string | null;
  artifact: MediaArtifact | null;
  error: string | null;
  delivered: boolean;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  oversized?: { location: string; limitBytes: number } | null;
}

export const MEDIA_KINDS: readonly MediaKind[];
export const TERMINAL_STATES: readonly MediaJobState[];
export const MUSIC_REUSE_WINDOW_MS: number;
export const STALE_JOB_MARGIN_MS: number;
export function jobsDirOf(omcRoot: string): string;
export function requestHashOf(kind: MediaKind, prompt: string, idempotencyKey?: string): string;
export function readJob(omcRoot: string, id: unknown): MediaJob | null;
export function writeJob(omcRoot: string, job: MediaJob): MediaJob;
export function updateJob(omcRoot: string, id: string, patch: Partial<MediaJob>): MediaJob | null;
export function createJob(
  omcRoot: string,
  request: { kind: MediaKind; prompt: string; candidates: string[]; options?: MediaRequestOptions; idempotencyKey?: string },
  now?: number,
): MediaJob;
export function listJobs(omcRoot: string, kind?: MediaKind): MediaJob[];
export function undeliveredSummary(omcRoot: string, limit?: number): string | null;
export function undeliveredNotice(omcRoot: string, limit?: number): { text: string; jobIds: string[] } | null;
export function markMediaJobsDelivered(omcRoot: string, jobIds: string[]): void;
export function findReusableJob(
  omcRoot: string,
  kind: MediaKind,
  prompt: string,
  now?: number,
  options?: { candidates?: string[]; liveMs?: number; options?: MediaRequestOptions; idempotencyKey?: string },
): MediaJob | undefined;
