/**
 * video_generate and music_generate: a generation starts as a background job. generate answers at once with the job_id;
 * a detached worker (scripts/media-worker.mjs) runs it, and the wake hook and the status action report the result. Both
 * tools are registered only with the `media` group (OMC_ENABLE_TOOLS) and only when some provider is configured for them.
 */
import { z } from 'zod';
import type { ToolDef } from '../../mcp/tool-registry.js';
import { type MediaJob, type MediaKind, type MediaRequestOptions } from '../../../scripts/lib/media-jobs.mjs';
/**
 * The worker script: <package root>/scripts/media-worker.mjs. This module is in src/tools/media (three levels below the root) or,
 * in the bundled bridge script, in bridge/ (one level below the root). Same candidates as ghidraWorkerScriptPath.
 */
export declare function mediaWorkerScriptPath(moduleDir?: string): string | undefined;
export declare const mediaShape: {
    action: z.ZodEnum<["generate", "status", "list"]>;
    prompt: z.ZodOptional<z.ZodString>;
    job_id: z.ZodOptional<z.ZodString>;
    model: z.ZodOptional<z.ZodEnum<["fal", "command", "gateway", "letta"]>>;
    idempotency_key: z.ZodOptional<z.ZodString>;
    duration: z.ZodOptional<z.ZodNumber>;
    resolution: z.ZodOptional<z.ZodString>;
    aspect_ratio: z.ZodOptional<z.ZodString>;
};
/** A queued or running job not updated within its attempt budget plus the margin has no live worker: it is failed as worker_lost. */
export declare function failLostJob(omcRoot: string, kind: MediaKind, job: MediaJob): MediaJob;
export type GenerationOutcome = {
    job: MediaJob;
} | {
    error: {
        code: 'external_llm_disabled' | 'config_error' | 'no_provider';
        message: string;
    };
};
/**
 * Starts a generation: the same request returns its reusable job, otherwise a queued job is created and a detached worker
 * runs it. The policy, the settings and the provider chain are checked before any job exists. `only` cuts the chain down to
 * that provider.
 */
export declare function startGeneration(omcRoot: string, kind: MediaKind, prompt: string | undefined, model: string | undefined, options?: MediaRequestOptions, idempotencyKey?: string, only?: 'letta'): GenerationOutcome;
export declare const videoGenerateTool: ToolDef;
export declare const musicGenerateTool: ToolDef;
/**
 * The media tools that have a provider in this environment. A video or music tool without one is left out of the list.
 * A config file that does not parse keeps the tools, so their calls report the error.
 */
export declare function mediaToolsFor(env: Record<string, string | undefined>): ToolDef[];
