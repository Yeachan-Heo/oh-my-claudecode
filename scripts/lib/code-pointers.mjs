/**
 * Code pointers for the host hooks. skill-injector (UserPromptSubmit) adds the index pointers of a task prompt when
 * OMC_CODE_POINTERS=1; pre-tool-enforcer (PreToolUse on Agent and Task) adds the same block to the subagent prompt when
 * OMC_CODE_POINTERS_AGENTS=1. The block comes from dist/lib/code-index/pointers.js and is bounded to 2.5 s. Any failure or
 * no block leaves the prompt unchanged. With a switch off nothing is imported and nothing runs.
 */

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hardenWindowsExeSearch } from './windows-search.mjs';

const POINTERS_MODULE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'lib', 'code-index', 'pointers.js');

function skipped() {
  return (process.env.OMC_SKIP_HOOKS || '').split(',').map((token) => token.trim()).includes('code-pointers');
}

async function pointerBlock(cwd, text) {
  // The pointer module runs git: the Windows executable search must not start from the working directory.
  hardenWindowsExeSearch();
  try {
    const pointers = await import(pathToFileURL(POINTERS_MODULE).href);
    return await pointers.pointerBlockWithin(cwd, text);
  } catch {
    return '';
  }
}

// The block for a task prompt, or '' while OMC_CODE_POINTERS is not 1.
export async function promptPointerBlock(cwd, prompt) {
  if (process.env.OMC_CODE_POINTERS !== '1' || skipped() || prompt === '') return '';
  return pointerBlock(cwd, prompt);
}

// The block for a subagent prompt, or '' while OMC_CODE_POINTERS_AGENTS is not 1.
export async function agentPointerBlock(cwd, prompt) {
  if (process.env.OMC_CODE_POINTERS_AGENTS !== '1' || skipped() || prompt === '') return '';
  return pointerBlock(cwd, prompt);
}
