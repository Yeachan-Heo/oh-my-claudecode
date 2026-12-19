/* global process, console */
// PostToolUse hook for Read (switch OMC_VISION_BRIDGE=1). When the default model of the provider profile has no image input
// (vision false), the image of a Read result is replaced by its description from the profile's vision model, as text. The
// replacement keeps the text shape of a Read result and holds the description inside the untrusted frame. Only the image shape
// below is changed: a result of any other shape, a model with vision, a missing profile or a failed call keeps the result.
// The description is one call of the vision bridge (two attempts, the profile's vision timeout), so the hook has its own timeout
// in hooks/hooks.json.

import { Buffer } from 'node:buffer';
import { pathToFileURL } from 'node:url';
import { readStdin } from './lib/stdin.mjs';
import { describeWithProfile, mainModelReadsImages } from './provider/lib/vision.cjs';
import { loadProfile } from './provider/lib/profile.cjs';

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
// The untrusted frame of frameUntrusted (src/tools/tool-output.ts). The hook runs without the compiled sources, so the same text is here.
const CLI_END = '--- END UNTRUSTED CLI RESPONSE ---';
const CLI_END_ESCAPED = '--- END UNTRUSTED CLI RESPONSE ~~~';

/**
 * The image of a Read result as { media_type, data } (the image block form), or null when the result has another shape.
 * The known shape is { type: 'image', file: { base64, type } }. It is assumed: the owner's shape probe (C1-04a) has not confirmed it yet.
 */
export function imageOfReadResult(toolResponse) {
  if (toolResponse === null || typeof toolResponse !== 'object') return null;
  const { type, file } = toolResponse;
  if (type !== 'image' || file === null || typeof file !== 'object') return null;
  if (typeof file.base64 !== 'string' || !IMAGE_MEDIA_TYPES.has(file.type)) return null;
  if (Buffer.byteLength(file.base64, 'base64') > MAX_IMAGE_BYTES) return null;
  return { media_type: file.type, data: file.base64 };
}

// The description inside the untrusted frame; a closing marker in the text is escaped first, so the frame has one end.
function frameDescription(text) {
  return `\n--- UNTRUSTED CLI RESPONSE (Read:vision-model) ---\n${text.split(CLI_END).join(CLI_END_ESCAPED)}\n${CLI_END}\n`;
}

// The Read result with the description: the text shape of a Read result, the description in file.content.
function textResult(filePath, description) {
  const content = frameDescription(description);
  const numLines = content.split('\n').length;
  return { type: 'text', file: { filePath, content, numLines, startLine: 1, totalLines: numLines } };
}

/**
 * The replacement of the tool output for a hook input, or null when the result stays. A failed vision call throws; the caller
 * keeps the result then.
 */
export async function visionReplacement(data, env = process.env) {
  if (env.OMC_VISION_BRIDGE !== '1' || data.tool_name !== 'Read') return null;
  const image = imageOfReadResult(data.tool_response);
  if (image === null) return null;
  let profile;
  try {
    ({ profile } = loadProfile(env));
  } catch {
    return null;
  }
  if (mainModelReadsImages(profile)) return null;
  const description = await describeWithProfile({ type: 'image', source: { type: 'base64', ...image } }, { env, model: env.OMC_VISION_MODEL });
  return textResult(data.tool_input?.file_path ?? '', description);
}

async function main() {
  try {
    const data = JSON.parse(await readStdin());
    const replacement = await visionReplacement(data);
    if (replacement === null) {
      console.log(JSON.stringify({ continue: true }));
      return;
    }
    console.log(JSON.stringify({ continue: true, hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: replacement } }));
  } catch {
    console.log(JSON.stringify({ continue: true }));
  }
}

// Only run when executed directly (not when imported for testing).
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
