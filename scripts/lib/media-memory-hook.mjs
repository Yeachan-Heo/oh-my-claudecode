/**
 * Media memory answer for a PostToolUse payload (OMC_MEDIA_MEMORY=1, default off). It is called from the PostToolUse hook
 * that already runs on Read, so it adds no hook process. For a Read of a media file it records the file and returns the
 * additional context: the handle media:<sha8> for media_memory_recall, and the related handles of the side read when
 * OMC_MEDIA_RECALL=side. Any other payload, or the switch off, returns null without touching the disk.
 */

import { resolve } from 'node:path';
import { resolveOmcStateRoot } from './state-root.mjs';
import { addMediaFile, loadMediaDeps } from './media-memory.mjs';

// The handle the model passes to media_memory_recall, with the type and the size the header gave.
function handleLine(rec) {
  const size = rec.width && rec.height ? ` ${rec.width}x${rec.height}` : '';
  return `media:${rec.sha256.slice(0, 8)} ${rec.mime}${size} (recall: media_memory_recall)`;
}

/** The additional context for one PostToolUse payload, or null. Failures go to stderr and never block the Read. */
export async function mediaReadContext(data, env = process.env) {
  if (env.OMC_MEDIA_MEMORY !== '1') return null;
  const filePath = data?.tool_input?.file_path;
  if (data?.tool_name !== 'Read' || typeof filePath !== 'string' || filePath === '') return null;
  try {
    const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
    const payloadId = typeof data.session_id === 'string' ? data.session_id.trim() : '';
    const sessionId = payloadId || env.OMC_SESSION_ID?.trim() || 'unknown';
    const side = env.OMC_MEDIA_RECALL === 'side';
    const result = await addMediaFile({
      omcRoot: await resolveOmcStateRoot(cwd),
      sessionId,
      filePath: resolve(cwd, filePath),
      deps: side ? await loadMediaDeps(env) : {},
      side,
    });
    if (!result.recognized) return null;
    if (!result.policy.ok) process.stderr.write(`media-memory: ${result.policy.error}\n`);
    const lines = [handleLine(result.rec)];
    if (result.related?.ok && result.related.handles.length > 0) lines.push(`media-related: ${result.related.handles.join(' ')}`);
    if (result.related && !result.related.ok) process.stderr.write(`media-memory: side read gave no answer (${result.related.reason})\n`);
    return lines.join('\n');
  } catch (error) {
    process.stderr.write(`media-memory: ${error instanceof Error ? error.message : String(error)}\n`);
    return null;
  }
}
