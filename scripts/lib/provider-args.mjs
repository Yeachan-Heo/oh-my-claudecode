// Provider CLI argument builders for scripts/run-provider-advisor.js.
// Pure functions only: no I/O and no process state, so they can be unit-tested directly.
// The opencode, blackbox and openhands argument lists and the openhands JSON answer come from the
// Hermes agent docs (MIT): hermes-agent/apps/docs/content/en/user-guide/skills/optional/autonomous-ai-agents/
// autonomous-ai-agents-{opencode,blackbox,openhands}.md.

import { join } from 'node:path';

export const PROVIDER_BINARIES = {
  claude: 'claude',
  codex: 'codex',
  gemini: 'gemini',
  antigravity: 'agy',
  grok: 'grok',
  cursor: 'cursor-agent',
  muse: 'muse',
  copilot: 'copilot',
  opencode: 'opencode',
  blackbox: 'blackbox',
  openhands: 'openhands',
};

// Strip Claude session markers so provider advisors do not detect or inherit the active Claude Code session.
const CLAUDE_SESSION_STRIPPED_ENV_VARS = new Set([
  'CLAUDECODE',
  'CLAUDE_SESSION_ID',
  'CLAUDECODE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT',
]);
const CODEX_STRIPPED_ENV_VARS = new Set(['RUST_LOG', 'RUST_BACKTRACE', 'RUST_LIB_BACKTRACE']);

/** The environment a provider CLI runs with: the caller's environment without the session markers. */
export function buildProviderEnv(provider, env = process.env) {
  const strippedEnvVars = provider === 'codex'
    ? new Set([...CLAUDE_SESSION_STRIPPED_ENV_VARS, ...CODEX_STRIPPED_ENV_VARS])
    : CLAUDE_SESSION_STRIPPED_ENV_VARS;

  const kept = Object.fromEntries(
    Object.entries(env).filter(([key]) => !strippedEnvVars.has(key)),
  );
  // openhands prints a multi-line SDK banner on every run; the banner is noise in the answer.
  return provider === 'openhands' ? { ...kept, OPENHANDS_SUPPRESS_BANNER: '1' } : kept;
}

/**
 * Model for `omc ask copilot`: OMC_EXTERNAL_MODELS_DEFAULT_COPILOT_MODEL first, then
 * OMC_COPILOT_DEFAULT_MODEL, the same order the team worker defaults use. Undefined when neither is set.
 */
export function resolveCopilotModel(env = process.env) {
  for (const key of ['OMC_EXTERNAL_MODELS_DEFAULT_COPILOT_MODEL', 'OMC_COPILOT_DEFAULT_MODEL']) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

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
 * - copilot: `copilot -p <prompt> --no-ask-user`, or `copilot --no-ask-user` with the prompt on stdin, plus `--model <model>`
 *   when a model is set (GitHub Copilot CLI programmatic mode; no read-only mode)
 * - opencode: `opencode run <prompt>`; a prompt that starts with `-` follows a `--` end-of-options marker
 * - blackbox: `blackbox --yolo --prompt=<prompt>` (run under a terminal, see run-provider-advisor.js)
 * - openhands: `openhands --headless --json --exit-without-confirmation [--override-with-envs] --task=<prompt>`;
 *   `--override-with-envs` only when the caller sets `overrideWithEnvs` (LLM_MODEL is set)
 * `restrictArgs` (from scripts/lib/restricted-surface.mjs) is added to the read-only codex and claude arguments only.
 */
export function buildProviderArgs(provider, prompt, { pipePromptViaStdin = false, promptFile, readOnly = false, model, overrideWithEnvs = false, restrictArgs = [] } = {}) {
  if (provider === 'codex') {
    if (readOnly) {
      return ['exec', '--sandbox', 'read-only', ...restrictArgs, pipePromptViaStdin ? '-' : prompt];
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
  if (provider === 'copilot') {
    // Copilot CLI programmatic mode. --no-ask-user stops it from waiting for input. With pipePromptViaStdin the prompt arrives on
    // stdin (the documented `echo "..." | copilot`), so the prompt text never reaches argv.
    const args = pipePromptViaStdin ? ['--no-ask-user'] : ['-p', prompt, '--no-ask-user'];
    return model ? [...args, '--model', model] : args;
  }
  if (provider === 'opencode') {
    // A role prompt begins with YAML frontmatter (`---`), which the CLI would read as an option.
    return prompt.startsWith('-') ? ['run', '--', prompt] : ['run', prompt];
  }
  if (provider === 'blackbox') {
    // One argument: a separate `--prompt` value that starts with `-` (a role's `---`) is read as an option.
    return ['--yolo', `--prompt=${prompt}`];
  }
  if (provider === 'openhands') {
    const envArgs = overrideWithEnvs ? ['--override-with-envs'] : [];
    // One argument, for the same reason as blackbox: argparse reads a separate value that starts with `-` as an option.
    // `-t, --task` is declared in OpenHands-CLI, openhands_cli/argparsers/main_parser.py.
    return ['--headless', '--json', '--exit-without-confirmation', ...envArgs, `--task=${prompt}`];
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
    const readOnlyArgs = ['--permission-mode', 'plan', '--no-session-persistence', '--tools', 'Read,Grep,Glob', ...restrictArgs];
    return pipePromptViaStdin ? ['-p', ...readOnlyArgs] : ['-p', prompt, ...readOnlyArgs];
  }
  return pipePromptViaStdin ? ['-p'] : ['-p', prompt];
}

const SHOULD_USE_WINDOWS_SHELL = process.platform === 'win32';

// Whether the prompt goes to the provider over stdin instead of argv. Shared by omc ask and omc council.
export function shouldPipePromptViaStdin(provider, prompt) {
  if (provider === 'codex' || provider === 'gemini') {
    if (typeof prompt === 'string' && (prompt.includes('\n') || prompt.length > 500)) {
      return true;
    }

    return SHOULD_USE_WINDOWS_SHELL;
  }

  // antigravity (`agy`): `-p` requires its prompt as an arg value and errors if
  // the prompt is piped via stdin, so it never uses the stdin pipe path. Long /
  // multiline prompts are safe as a single argv value (spawn without a shell).

  // #3221: long/multiline/frontmatter prompts must not be passed to Claude as a
  // raw argv value. Claude's CLI parses a leading `-`/`--`/`---` (YAML
  // frontmatter) token as an option and either errors out or drops the prompt.
  // Route those over stdin (`claude -p` reads the prompt from stdin). Short,
  // single-line, non-option prompts keep the existing `-p <prompt>` behavior.
  if (provider === 'claude') {
    if (typeof prompt !== 'string') {
      return false;
    }

    // On Windows claude.cmd starts through cmd.exe, which reads the prompt text, so the prompt always goes over stdin there.
    return SHOULD_USE_WINDOWS_SHELL || prompt.includes('\n') || prompt.length > 500 || /^\s*-/.test(prompt);
  }

  // copilot on Windows: the prompt goes on stdin, as the Copilot CLI documents (`echo "..." | copilot`). Through cmd.exe the prompt
  // text would be split at spaces, and its & | < > " characters and newlines would be interpreted.
  if (provider === 'copilot') {
    return SHOULD_USE_WINDOWS_SHELL;
  }

  // grok and muse (prompt file), cursor-agent (interactive stdin), and any other
  // provider never pipe the prompt.

  return false;
}

/**
 * The openhands settings file that `openhands` reads when LLM_MODEL is unset: agent_settings.json in
 * OPENHANDS_PERSISTENCE_DIR when that is set, otherwise in ~/.openhands.
 */
export function openhandsSettingsPath(env, home) {
  const persistenceDir = env.OPENHANDS_PERSISTENCE_DIR?.trim();
  return join(persistenceDir || join(home, '.openhands'), 'agent_settings.json');
}

/**
 * The answer of an `openhands --json` run: the message of the last FinishAction event. An event is a JSON object
 * on one line or on several (indented); banner and header text between events is skipped. Undefined when there is none.
 */
export function extractOpenhandsAnswer(stdout) {
  let answer;
  for (const event of openhandsEvents(String(stdout ?? ''))) {
    if (event?.action?.kind === 'FinishAction' && typeof event.action.message === 'string') {
      answer = event.action.message;
    }
  }
  return answer;
}

// Top-level JSON objects of the stream. An object opens at a `{` that is the first text on its line and lies outside
// another object. Quotes outside an object are not tracked, so banner text cannot open or close a string.
function* openhandsEvents(text) {
  let depth = 0;
  let start = 0;
  let inString = false;
  let escaped = false;
  let lineHasText = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '\n') {
      lineHasText = false;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') continue;
    const firstOnLine = !lineHasText;
    lineHasText = true;
    if (depth === 0) {
      if (ch === '{' && firstOnLine) {
        depth = 1;
        start = i;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        let event;
        try {
          event = JSON.parse(text.slice(start, i + 1));
        } catch {
          event = undefined;
        }
        if (event !== undefined) yield event;
      }
    }
  }
}
