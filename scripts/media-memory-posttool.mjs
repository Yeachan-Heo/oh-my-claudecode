#!/usr/bin/env node
/* global process */

/**
 * PostToolUse hook for Read (OMC_MEDIA_MEMORY=1, default off). When Read opens an image, the file is recognised and its
 * metadata is recorded in the session media memory (FileRecognized). The answer names the handle media:<sha8>, which
 * media_memory_recall accepts. With the switch off the hook is silent and writes nothing.
 */

import { resolve } from 'node:path';
import { readStdin } from './lib/stdin.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { addMediaFile, loadMediaDeps } from './lib/media-memory.mjs';

const SILENT = JSON.stringify({ continue: true, suppressOutput: true });

async function readPayload() {
  const input = await readStdin();
  try {
    return input.trim() ? JSON.parse(input) : {};
  } catch {
    return {}; // A payload that is not JSON is treated as empty.
  }
}

// The handle the model passes to media_memory_recall, with the type and the size the header gave.
function handleLine(rec) {
  const size = rec.width && rec.height ? ` ${rec.width}x${rec.height}` : '';
  return `media:${rec.sha256.slice(0, 8)} ${rec.mime}${size} (recall: media_memory_recall)`;
}

async function main() {
  if (process.env.OMC_MEDIA_MEMORY !== '1') return console.log(SILENT);
  const data = await readPayload();
  const filePath = data.tool_input?.file_path;
  if (data.tool_name !== 'Read' || typeof filePath !== 'string' || filePath === '') return console.log(SILENT);

  const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
  const payloadId = typeof data.session_id === 'string' ? data.session_id.trim() : '';
  const sessionId = payloadId || process.env.OMC_SESSION_ID?.trim() || 'unknown';

  const side = process.env.OMC_MEDIA_RECALL === 'side';
  const result = await addMediaFile({
    omcRoot: await resolveOmcStateRoot(cwd),
    sessionId,
    filePath: resolve(cwd, filePath),
    deps: side ? await loadMediaDeps(process.env) : {},
    side,
  });
  if (!result.recognized) return console.log(SILENT);
  if (!result.policy.ok) process.stderr.write(`media-memory: ${result.policy.error}\n`);
  const lines = [handleLine(result.rec)];
  if (result.related?.ok && result.related.handles.length > 0) lines.push(`media-related: ${result.related.handles.join(' ')}`);
  if (result.related && !result.related.ok) process.stderr.write(`media-memory: side read gave no answer (${result.related.reason})\n`);
  console.log(JSON.stringify({
    continue: true,
    hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: lines.join('\n') },
  }));
}

try {
  await main();
} catch (error) {
  // A failed record never blocks the Read: the error goes to stderr and the answer stays silent.
  process.stderr.write(`media-memory: ${error instanceof Error ? error.message : String(error)}\n`);
  console.log(SILENT);
}
