/* global process, console */
// PostToolUse hook for Read (switch OMC_VISION_BRIDGE=1). When the default model of the provider profile has no image input
// (vision false), the image or the PDF of a Read result is replaced by its description from the profile's vision model, as text.
// A PDF sends the pages that Read was asked for (tool_input.pages), with pdf-lib; without pages it sends every page, at most 20.
// A PDF read by pages comes back as parts (the page images are not in the result): its pages are read from the original file the same way.
// The replacement keeps the text shape of a Read result and holds the description inside the untrusted frame. Only the image and
// PDF shapes below are changed: a result of any other shape, a model with vision, a missing profile, a missing pdf-lib or a failed
// call keeps the result. The description is one call of the vision bridge (two attempts, the profile's vision timeout), so the hook
// has its own timeout in hooks/hooks.json.

import { Buffer } from 'node:buffer';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripJsoncComments } from './lib/agent-model-config.mjs';
import { readStdin } from './lib/stdin.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
// The untrusted frame of frameUntrusted (src/tools/tool-output.ts). The hook runs without the compiled sources, so the same text is here.
export const CLI_END = '--- END UNTRUSTED CLI RESPONSE ---';
export const CLI_END_ESCAPED = '--- END UNTRUSTED CLI RESPONSE ~~~';

/**
 * The image of a Read result as { media_type, data } (the image block form), or null when the result has another shape.
 * The known shape is { type: 'image', file: { base64, type } }. It is assumed: the owner's shape probe has not confirmed it yet.
 */
export function imageOfReadResult(toolResponse) {
  if (toolResponse === null || typeof toolResponse !== 'object') return null;
  const { type, file } = toolResponse;
  if (type !== 'image' || file === null || typeof file !== 'object') return null;
  if (typeof file.base64 !== 'string' || !IMAGE_MEDIA_TYPES.has(file.type)) return null;
  if (Buffer.byteLength(file.base64, 'base64') > MAX_IMAGE_BYTES) return null;
  return { media_type: file.type, data: file.base64 };
}

/**
 * The PDF of a Read result as base64, or null when the result has another shape. The known shape is { type: 'pdf', file: { base64 } }.
 * It is assumed, like the image shape: the owner's shape probe has not confirmed it yet.
 */
export function pdfOfReadResult(toolResponse) {
  if (toolResponse === null || typeof toolResponse !== 'object') return null;
  const { type, file } = toolResponse;
  if (type !== 'pdf' || file === null || typeof file !== 'object') return null;
  if (typeof file.base64 !== 'string' || Buffer.byteLength(file.base64, 'base64') > MAX_IMAGE_BYTES) return null;
  return file.base64;
}

/**
 * A PDF Read with a page range returns { type: 'parts', file: { filePath, count, outputDir } }: the page images stay out of the result.
 * It is assumed, like the pdf shape: the owner's shape probe has not confirmed it yet.
 */
export function isPdfPartsReadResult(toolResponse) {
  if (toolResponse === null || typeof toolResponse !== 'object') return false;
  return toolResponse.type === 'parts' && toolResponse.file !== null && typeof toolResponse.file === 'object';
}

// The bytes of the PDF at an absolute path, or null when it is not a PDF or is over the size limit.
async function originalPdfBytes(filePath) {
  if (typeof filePath !== 'string' || !isAbsolute(filePath)) return null;
  const { size } = await stat(filePath);
  if (size > MAX_IMAGE_BYTES) return null;
  const bytes = await readFile(filePath);
  return bytes.subarray(0, 5).toString('latin1') === '%PDF-' ? bytes : null;
}

// The security section of one config file says disableExternalLLM: true. A file that cannot be read or parsed says nothing, as in
// src/lib/security-config.ts loadSecurityFromConfigFiles.
function hasDisabledExternalLlm(path) {
  if (!existsSync(path)) return false;
  try {
    return JSON.parse(stripJsoncComments(readFileSync(path, 'utf8')))?.security?.disableExternalLLM === true;
  } catch {
    return false;
  }
}

// Mirrors isExternalLLMDisabled() in src/lib/security-config.ts, the setting vision_describe refuses on: OMC_SECURITY=strict, or
// disableExternalLLM true in the user config (claude-omc/config.jsonc) or the project config (.claude/omc.jsonc).
function externalLlmDisabled(env, data) {
  if (env.OMC_SECURITY === 'strict') return true;
  const configDir = process.platform === 'win32'
    ? env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    : env.XDG_CONFIG_HOME || join(homedir(), '.config');
  // The project config is read from CLAUDE_PROJECT_DIR, the payload cwd (the authoritative session directory), and the hook's
  // working directory: either file that disables external use is enough.
  const projectDirs = [env.CLAUDE_PROJECT_DIR, typeof data?.cwd === 'string' ? data.cwd : undefined, process.cwd()].filter(Boolean);
  const files = [join(configDir, 'claude-omc', 'config.jsonc'), ...projectDirs.map((dir) => join(dir, '.claude', 'omc.jsonc'))];
  return files.some(hasDisabledExternalLlm);
}

// OMC_SKIP_HOOKS names the hooks to skip: post-tool-use skips every PostToolUse script, vision-bridge skips this one.
function skipsVisionBridge(env) {
  return String(env.OMC_SKIP_HOOKS ?? '').split(',').some((token) => ['post-tool-use', 'vision-bridge'].includes(token.trim()));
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
  if (env.OMC_VISION_BRIDGE !== '1' || data.tool_name !== 'Read' || skipsVisionBridge(env)) return null;
  const image = imageOfReadResult(data.tool_response);
  const pdf = image === null ? pdfOfReadResult(data.tool_response) : null;
  const parts = image === null && pdf === null && isPdfPartsReadResult(data.tool_response);
  if (image === null && pdf === null && !parts) return null;
  // With external LLM use disabled the file never leaves the machine: the result is kept, as vision_describe refuses.
  if (externalLlmDisabled(env, data)) return null;
  // The provider modules load only past the switch and the shape checks, so a Read that is kept costs no module load.
  const { loadProfile } = await import('./provider/lib/profile.cjs');
  let profile;
  try {
    ({ profile } = loadProfile(env));
  } catch {
    return null;
  }
  // Only a default model that declares vision: false is replaced; an unset flag keeps the result.
  const tier = profile.models[profile.models.default] ?? profile.models.sonnet;
  if (tier.vision !== false) return null;
  // Only a session that runs on that default model is replaced: a plain Claude session keeps its files to itself.
  if (env.ANTHROPIC_MODEL !== tier.id) return null;
  const { describePdfPages, describeWithProfile } = await import('./provider/lib/vision.cjs');
  const model = env.OMC_VISION_MODEL;
  const pages = typeof data.tool_input?.pages === 'string' ? data.tool_input.pages : undefined;
  let description;
  if (image !== null) {
    description = await describeWithProfile({ type: 'image', source: { type: 'base64', ...image } }, { env, model });
  } else {
    const bytes = pdf !== null ? Buffer.from(pdf, 'base64') : await originalPdfBytes(data.tool_input?.file_path);
    if (bytes === null) return null;
    description = await describePdfPages(bytes, pages, { env, model });
  }
  return textResult(data.tool_input?.file_path ?? '', description);
}

async function main() {
  // Without the switch the hook prints nothing: run.cjs ends there without starting it, and both ways give the same output.
  if (process.env.OMC_VISION_BRIDGE !== '1') return;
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
