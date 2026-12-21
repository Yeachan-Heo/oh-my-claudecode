// One model call for the memory imports: a claude child with no tools, no hooks and no session written to disk (see
// scripts/provider/lib/claude-child.cjs). The TypeScript import code calls it; tests replace the binary through OMC_CLAUDE_CHILD_BIN.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runClaudeChild } = require('../provider/lib/claude-child.cjs');

/** Runs one call and resolves { stdout, stderr, code, timedOut, error }. Never rejects. */
export function runMemoryModelCall({ env, role, model, prompt, timeoutMs }) {
  return runClaudeChild({ env, role, model, prompt, timeoutMs });
}
