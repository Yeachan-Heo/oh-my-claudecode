#!/usr/bin/env node

/**
 * Code pointers hook (UserPromptSubmit). With OMC_CODE_POINTERS=1 the index pointers of a task prompt go into the
 * context as additionalContext. The block comes from dist/lib/code-index/pointers.js and is bounded to 2.5 s; any
 * failure, a prompt without a block, or the switch off gives no block, and the prompt goes on unchanged.
 */

import { readStdin } from './lib/stdin.mjs';

const SILENT = { continue: true, suppressOutput: true };

const skipHooks = (process.env.OMC_SKIP_HOOKS || '').split(',').map((token) => token.trim());
const isDisabled =
  process.env.DISABLE_OMC === '1' || process.env.DISABLE_OMC === 'true' || skipHooks.includes('code-pointers');

async function main() {
  if (isDisabled) return SILENT;
  let payload;
  try {
    payload = JSON.parse((await readStdin(2000)) || '{}');
  } catch {
    return SILENT;
  }
  const pointers = await import('../dist/lib/code-index/pointers.js');
  if (payload.hook_event_name !== 'UserPromptSubmit' || !pointers.codePointersEnabled()) return SILENT;
  const block = await pointers.pointerBlockWithin(payload.cwd || process.cwd(), String(payload.prompt ?? ''));
  if (block === '') return SILENT;
  return {
    continue: true,
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: block },
  };
}

main().then(
  (output) => {
    console.log(JSON.stringify(output));
    process.exit(0);
  },
  () => {
    console.log(JSON.stringify(SILENT));
    process.exit(0);
  },
);
