// Provider CLI argument builders for scripts/run-provider-advisor.js.
// Pure functions only: no I/O and no process state, so they can be unit-tested directly.

export const PROVIDER_BINARIES = {
  claude: 'claude',
  codex: 'codex',
  gemini: 'gemini',
  antigravity: 'agy',
  grok: 'grok',
  cursor: 'cursor-agent',
  muse: 'muse',
};

/**
 * Build CLI args for a given provider.
 * - claude: `claude -p <prompt>` (or `claude -p` reading the prompt from stdin)
 * - codex: `codex exec --dangerously-bypass-approvals-and-sandbox <prompt>`
 *   (read-only: `codex exec --sandbox read-only <prompt>`)
 * - gemini: `gemini -p <prompt> --yolo` (read-only: `--approval-mode plan` instead of `--yolo`)
 * - antigravity: `agy --dangerously-skip-permissions -p <prompt>` (Antigravity CLI;
 *   `-p` takes the prompt as its value and cannot read it from stdin, so the
 *   prompt is always passed as an arg with approval flags first)
 * - grok: `grok --prompt-file <file> --always-approve` (single-turn headless
 *   mode; grok's stdin is reserved for ACP JSON-RPC, never the prompt)
 * - cursor: `cursor-agent --print --force --trust --sandbox disabled <prompt>`
 * - muse: `muse exec --prompt-file <file> --approval-mode never --user-input-auto-resolve`
 *   (headless; preserves Muse's configured sandbox behavior)
 */
export function buildProviderArgs(provider, prompt, { pipePromptViaStdin = false, promptFile, readOnly = false } = {}) {
  if (provider === 'codex') {
    if (readOnly) {
      return ['exec', '--sandbox', 'read-only', pipePromptViaStdin ? '-' : prompt];
    }
    return ['exec', '--dangerously-bypass-approvals-and-sandbox', pipePromptViaStdin ? '-' : prompt];
  }
  if (provider === 'gemini') {
    const modeArgs = readOnly ? ['--approval-mode', 'plan'] : ['--yolo'];
    return pipePromptViaStdin ? modeArgs : ['-p', prompt, ...modeArgs];
  }
  if (provider === 'antigravity') {
    // Antigravity (`agy`): `-p`/`--print` takes the prompt as its VALUE (next
    // token), not as a boolean, and it does NOT read the prompt from stdin
    // (`agy -p` with no value errors "flag needs an argument"). So always pass
    // the prompt as the `-p` value with approval flags first.
    // Verified on agy 1.0.10.
    return ['--dangerously-skip-permissions', '-p', prompt];
  }
  if (provider === 'grok') {
    // Grok's stdin is for ACP JSON-RPC, not the prompt, and `-p <prompt>` rejects
    // a dash-leading prompt, so the prompt always arrives via --prompt-file.
    return ['--prompt-file', promptFile, '--always-approve'];
  }
  if (provider === 'muse') {
    return ['exec', '--prompt-file', promptFile, '--approval-mode', 'never', '--user-input-auto-resolve'];
  }
  if (provider === 'cursor') {
    // Cursor Agent's print mode takes the prompt as a positional arg. Keep stdin
    // closed so it cannot interpret advisor prompt bytes as interactive input.
    return ['--print', '--force', '--trust', '--sandbox', 'disabled', prompt];
  }
  // claude: `claude -p` reads the prompt from stdin when no prompt arg is given.
  if (readOnly) {
    // Plan permission mode plus read-only tools. `--tools` is variadic, so the
    // prompt must come before it or the prompt would be parsed as a tool name.
    // No session is written to disk: nothing resumes a read-only advisor (its answer is in the artifact), and a saved
    // session would be read back as a project session by session grading.
    const readOnlyArgs = ['--permission-mode', 'plan', '--no-session-persistence', '--tools', 'Read,Grep,Glob'];
    return pipePromptViaStdin ? ['-p', ...readOnlyArgs] : ['-p', prompt, ...readOnlyArgs];
  }
  return pipePromptViaStdin ? ['-p'] : ['-p', prompt];
}
