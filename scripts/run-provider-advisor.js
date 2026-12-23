#!/usr/bin/env node
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { mkdir, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import process from 'process';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { PROVIDER_BINARIES, buildProviderArgs, resolveCopilotModel } from './lib/provider-args.mjs';

hardenWindowsExeSearch();

// muse and grok parse a prompt value that begins with `-` (e.g. the YAML
// frontmatter `---` that every `--agent-prompt` role file starts with) as an
// option and abort before calling the model, and grok reserves stdin for ACP
// JSON-RPC. Both accept `--prompt-file`, so hand them the prompt in a private
// temp file instead of argv or stdin.
const PROMPT_FILE_PROVIDERS = new Set(['muse', 'grok']);

// Per-call read-only mode. `omc ask` passes it as the first argument, before the
// provider, only when the caller asked for it. Providers outside READ_ONLY_PROVIDERS
// are not wired for read-only and fail instead of running with write access.
const READ_ONLY_FLAG = '--read-only';
const READ_ONLY_PROVIDERS = ['claude', 'codex', 'gemini'];
const SHOULD_USE_WINDOWS_SHELL = process.platform === 'win32';

// Antigravity (`agy`) headless print mode has a known upstream non-TTY bug
// (google-antigravity/antigravity-cli#76) that, beyond the empty-exit-0 case,
// can hang indefinitely — and agy's own `--print-timeout` flag is non-functional.
// Bound the subprocess ourselves so a hang fails cleanly instead of blocking the
// whole `omc ask` / `/ccg` flow forever. Generous so it never trips a real answer.
// The kill MUST be SIGKILL: spawnSync does not return until the child exits, so a
// catchable SIGTERM would let a signal-trapping agy hang past the timeout.
const TIMEOUT_DEFAULT_MS = 300000;
const TIMEOUT_KILL_SIGNAL = 'SIGKILL';

function parseTimeoutMs(provider, envVarName, defaultMs) {
  const raw = process.env[envVarName];
  if (raw === undefined || raw === '') {
    return defaultMs;
  }
  const parsed = Number(raw);
  // Require a finite, integer, >=1000ms value; clamp to <=1h. Otherwise warn and
  // fall back to the default so a bad override can't disable or distort the bound.
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1000) {
    console.error(`[ask-${provider}] Ignoring invalid ${envVarName}="${raw}" (need an integer >= 1000); using ${defaultMs}ms.`);
    return defaultMs;
  }
  return Math.min(parsed, 3600000);
}

const ANTIGRAVITY_TIMEOUT_MS = parseTimeoutMs('antigravity', 'OMC_ANTIGRAVITY_TIMEOUT_MS', TIMEOUT_DEFAULT_MS);
const MUSE_TIMEOUT_MS = parseTimeoutMs('muse', 'OMC_MUSE_TIMEOUT_MS', TIMEOUT_DEFAULT_MS);

function shouldPipePromptViaStdin(provider, prompt) {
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

    return prompt.includes('\n') || prompt.length > 500 || /^\s*-/.test(prompt);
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

const ASK_ORIGINAL_TASK_ENV = 'OMC_ASK_ORIGINAL_TASK';
const ASK_ORIGINAL_TASK_ENV_ALIAS = 'OMX_ASK_ORIGINAL_TASK';

function usage() {
  console.error('Usage: omc ask <claude|codex|gemini|antigravity|grok|cursor|muse|copilot> "<prompt>"');
  console.error('Legacy direct usage: node scripts/run-provider-advisor.js <claude|codex|gemini|antigravity|grok|cursor|muse|copilot> <prompt...>');
  console.error('                 or: node scripts/run-provider-advisor.js claude --print "<prompt>"');
  console.error('                 or: node scripts/run-provider-advisor.js gemini --prompt "<prompt>"');
}

function slugify(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'task';
}

function timestampToken(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

function parseArgs(argv) {
  const readOnly = argv[0] === READ_ONLY_FLAG;
  const [providerRaw, ...rest] = readOnly ? argv.slice(1) : argv;
  const provider = (providerRaw || '').toLowerCase();

  if (!provider || !(provider in PROVIDER_BINARIES)) {
    usage();
    process.exit(1);
  }

  if (rest.length === 0) {
    usage();
    process.exit(1);
  }

  if (rest[0] === '-p' || rest[0] === '--print' || rest[0] === '--prompt') {
    const prompt = rest.slice(1).join(' ').trim();
    if (!prompt) {
      usage();
      process.exit(1);
    }
    return { provider, prompt, readOnly };
  }

  return { provider, prompt: rest.join(' ').trim(), readOnly };
}

// Strip Claude session markers so provider advisors do not detect or inherit the active Claude Code session.
const CLAUDE_SESSION_STRIPPED_ENV_VARS = new Set([
  'CLAUDECODE',
  'CLAUDE_SESSION_ID',
  'CLAUDECODE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT',
]);
const CODEX_STRIPPED_ENV_VARS = new Set(['RUST_LOG', 'RUST_BACKTRACE', 'RUST_LIB_BACKTRACE']);

function buildProviderEnv(provider, env = process.env) {
  const strippedEnvVars = provider === 'codex'
    ? new Set([...CLAUDE_SESSION_STRIPPED_ENV_VARS, ...CODEX_STRIPPED_ENV_VARS])
    : CLAUDE_SESSION_STRIPPED_ENV_VARS;

  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !strippedEnvVars.has(key)),
  );
}

// Antigravity (`agy`) headless print mode requires the prompt as an argv value
// (it cannot read the prompt from stdin). To avoid cmd.exe parsing issues on Windows,
// spawn agy without a shell (shell: false) — agy is a real executable and does not
// need shell preprocessing. This was fixed in agy 1.0.15/1.1.1 (closed upstream #76).
function guardProviderPlatform(provider) {
  // No platform-specific blocks; all providers are supported.
  // The Windows spawn path uses shell: false for antigravity to pass the prompt safely.
}

function ensureBinary(provider, binary) {
  const probe = spawnSync(binary, ['--version'], {
    stdio: 'ignore',
    encoding: 'utf8',
    env: buildProviderEnv(provider),
    shell: SHOULD_USE_WINDOWS_SHELL,
    windowsHide: true,
  });

  const isMissingOnWindowsShell = SHOULD_USE_WINDOWS_SHELL
    && probe.status !== 0
    && (() => {
      const whereResult = spawnSync('where', [binary], {
        encoding: 'utf8',
        env: buildProviderEnv(provider),
        windowsHide: true,
      });
      return whereResult.status !== 0 || !whereResult.stdout?.trim();
    })();

  if ((probe.error && probe.error.code === 'ENOENT') || isMissingOnWindowsShell) {
    const verify = `${binary} --version`;
    console.error(`[ask-${binary}] Missing required local CLI binary: ${binary}`);
    console.error(`[ask-${binary}] Install/configure ${binary} CLI, then verify with: ${verify}`);
    process.exit(1);
  }
}

function buildSummary(exitCode, output) {
  if (exitCode === 0) {
    return 'Provider completed successfully. Review the raw output for details.';
  }

  const firstLine = output
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);

  return firstLine
    ? `Provider command failed (exit ${exitCode}): ${firstLine}`
    : `Provider command failed with exit code ${exitCode}.`;
}

function buildActionItems(exitCode) {
  if (exitCode === 0) {
    return [
      'Review the response and extract decisions you want to apply.',
      'Capture follow-up implementation tasks if needed.',
    ];
  }

  return [
    'Inspect the raw output error details.',
    'Fix CLI/auth/environment issues and rerun the command.',
  ];
}

function resolveOriginalTask(prompt) {
  const canonical = process.env[ASK_ORIGINAL_TASK_ENV];
  if (canonical && canonical.trim()) {
    return canonical;
  }

  const alias = process.env[ASK_ORIGINAL_TASK_ENV_ALIAS];
  if (alias && alias.trim()) {
    console.error(`[ask] DEPRECATED: ${ASK_ORIGINAL_TASK_ENV_ALIAS} is deprecated; use ${ASK_ORIGINAL_TASK_ENV} instead.`);
    return alias;
  }

  return prompt;
}

async function writeArtifact({ provider, originalTask, finalPrompt, rawOutput, exitCode, stdout, stderr }) {
  const root = process.cwd();
  const artifactDir = join(await resolveOmcStateRoot(root), 'artifacts', 'ask');
  const slug = slugify(originalTask);
  const timestamp = timestampToken();
  const artifactPath = join(artifactDir, `${provider}-${slug}-${timestamp}.md`);

  const summary = buildSummary(exitCode, rawOutput);
  const actionItems = buildActionItems(exitCode);

  const body = [
    `# ${provider} advisor artifact`,
    '',
    `- Provider: ${provider}`,
    `- Exit code: ${exitCode}`,
    `- Created at: ${new Date().toISOString()}`,
    '',
    '## Original task',
    '',
    originalTask,
    '',
    '## Final prompt',
    '',
    finalPrompt,
    '',
    '## Raw output',
    '',
    '```text',
    rawOutput || '(no output)',
    '```',
    '',
    '## Concise summary',
    '',
    summary,
    '',
    '## Action items',
    '',
    ...actionItems.map((item) => `- ${item}`),
    '',
  ].join('\n');

  await mkdir(artifactDir, { recursive: true });
  await writeFile(artifactPath, body, 'utf8');
  // Same name with .json: the provider's own stdout and stderr, unwrapped, for callers that parse the answer. Written only
  // when the caller asks for it (the extragoal gate sets OMC_ASK_ARTIFACT_JSON=1); plain `omc ask` runs leave no sidecar.
  if (process.env.OMC_ASK_ARTIFACT_JSON === '1') {
    await writeFile(artifactPath.replace(/\.md$/, '.json'), JSON.stringify({ provider, exitCode, stdout, stderr }), 'utf8');
  }
  return artifactPath;
}

async function main() {
  const { provider, prompt, readOnly } = parseArgs(process.argv.slice(2));
  const binary = PROVIDER_BINARIES[provider];

  if (readOnly && !READ_ONLY_PROVIDERS.includes(provider)) {
    console.error(`[ask-${provider}] ${READ_ONLY_FLAG} is not supported for ${provider}; supported providers: ${READ_ONLY_PROVIDERS.join(', ')}. Pass --allow-write to omc ask to run it with write access.`);
    process.exit(1);
  }

  if (provider === 'copilot' && process.env.OMC_COPILOT_CLI !== '1') {
    console.error('[ask-copilot] provider "copilot" is off. Set OMC_COPILOT_CLI=1 to enable it; it needs the copilot CLI on PATH and a login.');
    process.exit(1);
  }
  guardProviderPlatform(provider);
  ensureBinary(provider, binary);
  const model = provider === 'copilot' ? resolveCopilotModel() : undefined;
  // The model is an argv value, and on Windows argv goes through cmd.exe: only plain model ids pass there.
  if (SHOULD_USE_WINDOWS_SHELL && model !== undefined && !/^[A-Za-z0-9._:/-]+$/.test(model)) {
    console.error(`[ask-copilot] model "${model}" has characters cmd.exe would interpret; use a plain model id on Windows.`);
    process.exit(1);
  }

  const pipePromptViaStdin = shouldPipePromptViaStdin(provider, prompt);
  // Antigravity on Windows: spawn without a shell to avoid cmd.exe prompt parsing.
  // The `-p <prompt>` format is safe as a direct argv value when spawned without
  // shell preprocessing (agy is a real executable, not a shell function or alias).
  const useShell = provider === 'antigravity' ? false : SHOULD_USE_WINDOWS_SHELL;
  const promptDir = PROMPT_FILE_PROVIDERS.has(provider) ? mkdtempSync(join(tmpdir(), 'omc-ask-')) : null;
  let run;
  try {
    let promptFile;
    if (promptDir) {
      promptFile = join(promptDir, 'prompt.md');
      writeFileSync(promptFile, prompt, { encoding: 'utf8', mode: 0o600 });
      // A shell spawn joins argv with spaces unquoted, so quote the path in case
      // the temp dir contains spaces (e.g. a Windows profile like "John Smith").
      if (useShell) {
        promptFile = `"${promptFile}"`;
      }
    }
    const providerArgs = buildProviderArgs(provider, prompt, { pipePromptViaStdin, promptFile, readOnly, model });
    run = spawnSync(binary, providerArgs, {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      env: buildProviderEnv(provider),
      shell: useShell,
      windowsHide: true,
      // Bound antigravity so an upstream non-TTY hang (#76) fails cleanly instead of
      // blocking forever; agy's own --print-timeout does not work. SIGKILL (not a
      // catchable SIGTERM) guarantees spawnSync returns even if agy traps signals.
      // Muse `exec` can also hang indefinitely; apply the same timeout bound.
      ...(provider === 'antigravity' ? { timeout: ANTIGRAVITY_TIMEOUT_MS, killSignal: TIMEOUT_KILL_SIGNAL } : {}),
      ...(provider === 'muse' ? { timeout: MUSE_TIMEOUT_MS, killSignal: TIMEOUT_KILL_SIGNAL } : {}),
      ...(pipePromptViaStdin ? { input: prompt } : { stdio: ['ignore', 'pipe', 'pipe'] }),
    });
  } finally {
    if (promptDir) {
      rmSync(promptDir, { recursive: true, force: true });
    }
  }

  const stdout = run.stdout || '';
  const stderr = run.stderr || '';
  const rawOutput = [stdout, stderr].filter(Boolean).join(stdout && stderr ? '\n\n' : '');
  let exitCode = typeof run.status === 'number' ? run.status : 1;

  // Antigravity (#76): the headless non-TTY bug surfaces two ways — a clean
  // zero-exit with NO output (output dropped on flush), or an indefinite hang.
  // The timeout above turns a hang into a killed/non-zero run; here we also turn
  // a zero-exit empty result into a failure, so the advisor never records
  // "(no output)" and reports success. (Empirically agy 1.0.10 returns output
  // under pipe capture; this surfaces the regression/refusal cases instead of
  // masking them.) No silent success, no infinite wait — see #76 for why neither
  // a PTY wrapper nor agy's --print-timeout is a usable workaround.
  if (provider === 'antigravity' && (run.error?.code === 'ETIMEDOUT' || run.signal === TIMEOUT_KILL_SIGNAL)) {
    console.error(`[ask-antigravity] agy timed out after ${ANTIGRAVITY_TIMEOUT_MS}ms with no completed response (see antigravity-cli#76).`);
    console.error('[ask-antigravity] agy headless print mode can hang on non-TTY; verify interactively with: agy -p "<prompt>"');
    exitCode = exitCode === 0 ? 1 : exitCode;
  } else if (provider === 'antigravity' && exitCode === 0 && rawOutput.trim() === '') {
    console.error('[ask-antigravity] agy exited 0 but produced no output under pipe capture.');
    console.error('[ask-antigravity] Treating as failure (see google-antigravity/antigravity-cli#76).');
    console.error('[ask-antigravity] Re-run, or verify interactively with: agy -p "<prompt>"');
    exitCode = 1;
  }

  // Muse `exec` can hang indefinitely if the backend is stalled. The timeout above
  // turns a hang into a killed/non-zero run; here we ensure the failure is logged
  // and the artifact is written even after timeout.
  if (provider === 'muse' && (run.error?.code === 'ETIMEDOUT' || run.signal === TIMEOUT_KILL_SIGNAL)) {
    console.error(`[ask-muse] muse timed out after ${MUSE_TIMEOUT_MS}ms with no completed response.`);
    exitCode = exitCode === 0 ? 1 : exitCode;
  }

  const artifactPath = await writeArtifact({
    provider,
    originalTask: resolveOriginalTask(prompt),
    finalPrompt: prompt,
    rawOutput,
    exitCode,
    stdout,
    stderr,
  });

  console.log(artifactPath);

  if (run.error) {
    console.error(`[ask-${provider}] ${run.error.message}`);
  }

  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

main().catch((error) => {
  console.error(`[run-provider-advisor] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
