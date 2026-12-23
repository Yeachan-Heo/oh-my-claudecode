/**
 * video_generate and music_generate: a generation starts as a background job. generate answers at once with the job_id;
 * a detached worker (scripts/media-worker.mjs) runs it, and the wake hook and the status action report the result. Both
 * tools are registered only with the `media` group (OMC_ENABLE_TOOLS) and only when some provider is configured for them.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { ToolDef } from '../../mcp/tool-registry.js';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { getOmcRoot, validateWorkingDirectory } from '../../lib/worktree-paths.js';
import {
  TERMINAL_STATES,
  createJob,
  findReusableJob,
  listJobs,
  readJob,
  STALE_JOB_MARGIN_MS,
  updateJob,
  type MediaJob,
  type MediaKind,
} from '../../../scripts/lib/media-jobs.mjs';
import { providerChain, readMediaConfig, timeoutFor } from '../../../scripts/lib/media-providers.mjs';
import { checkVideoParams } from '../../../scripts/lib/media-letta.mjs';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

/**
 * The worker script: <package root>/scripts/media-worker.mjs. This module is in src/tools/media (three levels below the root) or,
 * in the bundled bridge script, in bridge/ (one level below the root). Same candidates as ghidraWorkerScriptPath.
 */
export function mediaWorkerScriptPath(
  moduleDir: string = typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url)),
): string | undefined {
  const candidates = [
    join(moduleDir, '..', '..', '..', 'scripts', 'media-worker.mjs'),
    join(moduleDir, '..', 'scripts', 'media-worker.mjs'),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}
const LIST_LIMIT = 20;

const ok = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const fail = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

export const mediaShape = {
  action: z
    .enum(['generate', 'status', 'list'])
    .describe('generate starts a job and returns its job_id; status reads one job by job_id; list shows the latest jobs'),
  prompt: z.string().min(1).max(4000).optional().describe('What to generate (generate)'),
  job_id: z.string().optional().describe('The job_id that generate returned (status)'),
  model: z
    .enum(['fal', 'command', 'gateway', 'letta'])
    .optional()
    .describe('Provider to try first (generate); without it the configured order is used'),
  idempotency_key: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('A stable key for one request (generate): a repeat with the same key returns the same job_id'),
  duration: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Video length in seconds (video_generate, letta provider): must be one of the model supported durations'),
  resolution: z
    .string()
    .min(1)
    .optional()
    .describe('Video resolution (video_generate, letta provider): must be one of the model supported resolutions'),
  aspect_ratio: z
    .string()
    .min(1)
    .optional()
    .describe('Video aspect ratio (video_generate, letta provider): must be one of the model supported aspect ratios'),
};

const mediaInput = z.object(mediaShape);

/** The job as the model sees it. The request prompt is not repeated. */
function view(job: MediaJob) {
  return {
    job_id: job.id,
    kind: job.kind,
    status: job.status,
    provider: job.provider,
    outputPath: job.outputPath,
    artifact: job.artifact,
    error: job.error,
    oversized: job.oversized ?? null,
    delivered: job.delivered,
    attempts: job.attempts.map(({ provider, status, error, message, cancelError }) => ({
      provider,
      status,
      error,
      message,
      cancelError,
    })),
  };
}

/** The worker runs detached and unreferenced: the tool answers without waiting for it. */
function startWorker(omcRoot: string, jobId: string, worker: string): void {
  const child = spawn(process.execPath, [worker, omcRoot, jobId], {
    detached: process.platform !== 'win32',
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.on('error', () => {
    updateJob(omcRoot, jobId, { status: 'failed', error: 'worker_error', finishedAt: Date.now() });
  });
  child.unref();
}

/** The attempt budget of the kind plus the margin; undefined when the media settings cannot be read. */
function liveMsOf(kind: MediaKind): number | undefined {
  try {
    return timeoutFor(kind, readMediaConfig()) + STALE_JOB_MARGIN_MS;
  } catch {
    return undefined;
  }
}

async function handleCall(kind: MediaKind, args: unknown): Promise<ToolResult> {
  const input = mediaInput.safeParse(args);
  if (!input.success) {
    const details = input.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
    return fail(`Invalid arguments: ${details}`);
  }
  const { action, prompt, job_id: jobId, model, idempotency_key: idempotencyKey } = input.data;
  const { duration, resolution, aspect_ratio: aspectRatio } = input.data;
  const hasVideoParams = duration !== undefined || resolution !== undefined || aspectRatio !== undefined;
  const omcRoot = getOmcRoot(validateWorkingDirectory());

  if (action === 'list') {
    return ok({ jobs: listJobs(omcRoot, kind).slice(0, LIST_LIMIT).map(view) });
  }

  if (action === 'status') {
    const job = readJob(omcRoot, jobId);
    if (!job || job.kind !== kind) return fail(`No ${kind} job has this job_id.`);
    // A queued or running job not updated within its attempt budget plus the margin has no live worker.
    const liveMs = liveMsOf(kind);
    if (liveMs !== undefined && !TERMINAL_STATES.includes(job.status) && Date.now() - job.updatedAt > liveMs) {
      return ok(view(updateJob(omcRoot, job.id, { status: 'failed', error: 'worker_lost', finishedAt: Date.now() }) ?? job));
    }
    // A finished job is delivered once its result has been read here or by the wake hook.
    const current = TERMINAL_STATES.includes(job.status) && !job.delivered ? updateJob(omcRoot, job.id, { delivered: true }) : job;
    return ok(view(current ?? job));
  }

  if (isExternalLLMDisabled()) {
    return fail(`${kind}_generate is refused: disableExternalLLM is set in the security configuration.`);
  }
  if (!prompt) return fail('generate needs a prompt.');
  if (kind === 'music' && hasVideoParams) {
    return fail('duration, resolution and aspect_ratio apply to video_generate only.');
  }
  const params = hasVideoParams ? { duration, resolution, aspect_ratio: aspectRatio } : undefined;

  let config;
  let candidates;
  try {
    config = readMediaConfig();
    candidates = providerChain(kind, config, process.env, model);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  // The video parameters are sent by letta only: with them the chain is letta alone, and a chain without letta is refused here.
  // The values are checked against the model's list before the job exists, so a wrong value costs nothing.
  if (params) {
    candidates = candidates.filter((name: string) => name === 'letta');
    if (candidates.length === 0) {
      return fail('duration, resolution and aspect_ratio need the letta provider: set OMC_VIDEO_PROVIDER=letta with LETTA_BASE_URL and LETTA_API_KEY.');
    }
    try {
      await checkVideoParams(config, process.env, params);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }
  if (candidates.length === 0) {
    const letta = kind === 'video' ? ', or OMC_VIDEO_PROVIDER=letta with LETTA_BASE_URL and LETTA_API_KEY' : '';
    return fail(
      `No provider for ${kind}: set media.models.${kind}.fal with FAL_KEY, media.models.${kind}.gateway with media.gatewayBaseUrl, or media.models.${kind}.command${letta}.`,
    );
  }
  // Checked before a job exists: without the worker script the job would stay queued until its budget runs out.
  const worker = mediaWorkerScriptPath();
  if (!worker) return fail('The media worker script (scripts/media-worker.mjs) is missing from the plugin.');

  // The same request (idempotency key and video parameters) for the same provider chain; a queued or running job must have been updated within the
  // attempt budget plus the margin.
  const existing = findReusableJob(omcRoot, kind, prompt, Date.now(), {
    candidates,
    liveMs: timeoutFor(kind, config) + STALE_JOB_MARGIN_MS,
    idempotencyKey,
    params,
  });
  if (existing) return ok({ job_id: existing.id, status: existing.status });

  const job = createJob(omcRoot, { kind, prompt, candidates, idempotencyKey, params });
  startWorker(omcRoot, job.id, worker);
  return ok({ job_id: job.id, status: job.status });
}

function mediaTool(kind: MediaKind, description: string): ToolDef {
  return {
    name: `${kind}_generate`,
    description,
    annotations: { openWorldHint: true },
    schema: mediaShape,
    handler: (args) => handleCall(kind, args),
  };
}

export const videoGenerateTool = mediaTool(
  'video',
  'Generate a video from a prompt in the background. generate returns a job_id at once and the session is woken when the file is ready; status and list read the jobs.',
);

export const musicGenerateTool = mediaTool(
  'music',
  'Generate music from a prompt in the background. generate returns a job_id at once and the session is woken when the file is ready; status and list read the jobs.',
);

/**
 * The media tools that have a provider in this environment. A video or music tool without one is left out of the list.
 * A config file that does not parse keeps the tools, so their calls report the error.
 */
export function mediaToolsFor(env: Record<string, string | undefined>): ToolDef[] {
  try {
    const config = readMediaConfig();
    return [
      ...(providerChain('video', config, env, undefined).length > 0 ? [videoGenerateTool] : []),
      ...(providerChain('music', config, env, undefined).length > 0 ? [musicGenerateTool] : []),
    ];
  } catch {
    return [videoGenerateTool, musicGenerateTool];
  }
}
