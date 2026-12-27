/** Types for scripts/lib/progress-draft.mjs, the hook side of the channel stream. */

export const CHANNEL_STREAM_FLAGS: readonly string[];
export const PROGRESS_ROW_MAX_BYTES: number;
export const PROGRESS_ROTATE_BYTES: number;

export function channelStreamFlags(env?: NodeJS.ProcessEnv): Set<string>;

export function recordChannelStreamRow(
  event: string,
  data: Record<string, unknown>,
  directory: string,
  env?: NodeJS.ProcessEnv,
): boolean;
