#!/usr/bin/env node
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { mkdir, writeFile } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import process from 'process';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import {
  PROVIDER_BINARIES,
  buildProviderArgs,
  resolveCopilotModel,
  buildProviderEnv,
  extractOpenhandsAnswer,
  openhandsSettingsPath,
  shouldPipePromptViaStdin,
} from './lib/provider-args.mjs';
import { CLAUDE_EMPTY_MCP_CONFIG, readOnlyRestriction, restrictedSurfaceEnabled } from './lib/restricted-surface.mjs';
import { commandInvocation, findWindowsCommand } from './lib/windows-shim.mjs';
import { hostProcess } from './lib/session-recover.mjs';
import { processRegistryEnabled, registerOwned, unregisterOwned } from './lib/owned-processes.mjs';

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
// The whole prompt arrives on stdin (`omc ask --prompt-stdin` passes it this way): a Windows command line holds 32 767 characters.
const PROMPT_STDIN_FLAG = '--prompt-stdin';
const SHOULD_USE_WINDOWS_SHELL = process.platform === 'win32';

// Providers started without a shell on Windows. A shell spawn joins argv with spaces, unquoted, so cmd.exe would parse
// the prompt (`&&`, quotes, `%`, newlines). opencode and openhands are native executables there, so they are spawned
// directly. An npm .cmd shim cannot be started without a shell, so opencode uses the native executable of its npm
// install instead (NPM_NATIVE_BINARIES). Antigravity is spawned the same way.
const NO_SHELL_PROVIDERS = new Set(['antigravity', 'opencode', 'openhands']);
// The version probe of opencode and openhands runs without a shell too. The antigravity probe keeps its shell spawn.
const NO_SHELL_PROBE_PROVIDERS = new Set(['opencode', 'openhands']);

// npm installs whose Windows CLI is a `.cmd` shim that runs a Node launcher, and whose native executable sits in a
// platform package (`<platformPrefix><arch>`) that the launcher loads.
const NPM_NATIVE_BINARIES = {
  opencode: { npmPackage: 'opencode-ai', platformPrefix: 'opencode-windows-', exeName: 'opencode.exe' },
};
const NPM_NATIVE_ARCHES = new Set(['x64', 'arm64']);

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// The first PATH entry holding the exact file name, or undefined.
function findOnPath(fileName) {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (dir && isFile(join(dir, fileName))) {
      return join(dir, fileName);
    }
  }
  return undefined;
}

// The native executable of the npm install whose shim is shimPath. Node looks for the platform package from the
// launcher's directory: first <npm package>/node_modules, then the hoisted node_modules of the install prefix.
function findNpmNativeExecutable(shimPath, { npmPackage, platformPrefix, exeName }) {
  if (!NPM_NATIVE_ARCHES.has(process.arch)) {
    return undefined;
  }
  const prefixDir = dirname(shimPath);
  const platformPackage = `${platformPrefix}${process.arch}`;
  return [
    join(prefixDir, 'node_modules', npmPackage, 'node_modules', platformPackage, 'bin', exeName),
    join(prefixDir, 'node_modules', platformPackage, 'bin', exeName),
  ].find(isFile);
}

// Windows starts a no-shell provider by its bare name, which finds only .exe and .com files. An npm install leaves
// only <name>.cmd, so the native executable of that install is started instead. When it is missing the run stops
// here, before the prompt is sent.
function resolveNoShellBinary(provider, binary) {
  const npmBinary = NPM_NATIVE_BINARIES[provider];
  if (!SHOULD_USE_WINDOWS_SHELL || !NO_SHELL_PROVIDERS.has(provider) || !npmBinary) {
    return binary;
  }
  if (findOnPath(`${binary}.exe`) || findOnPath(`${binary}.com`)) {
    return binary;
  }
  const shimPath = findOnPath(`${binary}.cmd`);
  if (!shimPath) {
    return binary;
  }
  const native = findNpmNativeExecutable(shimPath, npmBinary);
  if (!native) {
    console.error(`[ask-${provider}] ${shimPath} is an npm shim, which cannot start without cmd.exe. Its ${npmBinary.exeName} was not found beside it in the ${npmBinary.npmPackage} npm package.`);
    console.error(`[ask-${provider}] Install ${provider} with its native Windows executable, or put ${npmBinary.exeName} on PATH, then verify with: ${binary} --version`);
    process.exit(1);
  }
  return native;
}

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
// The three CLIs that can block on a missing answer are bounded the same way: SIGKILL after the limit.
const BOUNDED_TIMEOUT_MS = {
  opencode: parseTimeoutMs('opencode', 'OMC_OPENCODE_TIMEOUT_MS', TIMEOUT_DEFAULT_MS),
  blackbox: parseTimeoutMs('blackbox', 'OMC_BLACKBOX_TIMEOUT_MS', TIMEOUT_DEFAULT_MS),
  openhands: parseTimeoutMs('openhands', 'OMC_OPENHANDS_TIMEOUT_MS', TIMEOUT_DEFAULT_MS),
};

// A run of a provider that has no limit above is recorded with a deadline this far after it starts.
const UNBOUNDED_RUN_MS = 24 * 60 * 60 * 1000;

// Records this run in the process registry as a child of the Claude session that started it, so the registry shows it as orphan once
// that session ends first. Nothing is searched while the registry is off, and nothing on Windows: finding the session there reads the
// process table through PowerShell. Null when no session is above the run, or when the search fails.
function registerRun(provider) {
  if (process.platform === 'win32' || !processRegistryEnabled(process.env)) return null;
  let host;
  try {
    host = hostProcess(process.ppid);
  } catch {
    return null;
  }
  if (host === null) return null;
  const limitMs = provider === 'antigravity' ? ANTIGRAVITY_TIMEOUT_MS : provider === 'muse' ? MUSE_TIMEOUT_MS : BOUNDED_TIMEOUT_MS[provider];
  return registerOwned({
    pid: process.pid,
    kind: 'ask',
    group: false,
    deadlineAt: new Date(Date.now() + (limitMs ?? UNBOUNDED_RUN_MS)).toISOString(),
    parent: { pid: host.pid },
  });
}

const ASK_ORIGINAL_TASK_ENV = 'OMC_ASK_ORIGINAL_TASK';
const ASK_ORIGINAL_TASK_ENV_ALIAS = 'OMX_ASK_ORIGINAL_TASK';

function usage() {
  console.error('Usage: omc ask <claude|codex|gemini|antigravity|grok|cursor|muse|copilot|opencode|blackbox|openhands> "<prompt>"');
  console.error('Legacy direct usage: node scripts/run-provider-advisor.js <claude|codex|gemini|antigravity|grok|cursor|muse|copilot|opencode|blackbox|openhands> <prompt...>');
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

  if (rest[0] === PROMPT_STDIN_FLAG) {
    if (rest.length !== 1) {
      usage();
      process.exit(1);
    }
    return { provider, prompt: '', readOnly, promptFromStdin: true };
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

// Antigravity (`agy`) headless print mode requires the prompt as an argv value
// (it cannot read the prompt from stdin). To avoid cmd.exe parsing issues on Windows,
// spawn agy without a shell (shell: false) — agy is a real executable and does not
// need shell preprocessing. This was fixed in agy 1.0.15/1.1.1 (closed upstream #76).
function guardProviderPlatform(provider) {
  // No platform-specific blocks; all providers are supported.
  // The Windows spawn path uses shell: false for antigravity to pass the prompt safely.
}

// blackbox hangs without a terminal (Hermes docs: blackbox.md:155), so it runs under script(1):
// BSD script on macOS, util-linux script on Linux. Windows has no such wrapper here.
function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

// script(1) runs its command in a new session, so the shell's pid is also its process group id. The shell writes
// that pid to pidFile before exec-ing blackbox, so a timeout can kill blackbox and its children, not only script.
function runUnderTerminal(binary, args, pidFile) {
  // util-linux script runs its command through $SHELL, and the command is sh syntax, so script gets SHELL=/bin/sh.
  // The command then sets the user's SHELL back for blackbox itself.
  const userShell = process.env.SHELL;
  const restoreShell = userShell ? `export SHELL=${shellQuote(userShell)}; ` : 'unset SHELL; ';
  const command = `echo $$ > ${shellQuote(pidFile)}; ${restoreShell}exec ${[binary, ...args].map(shellQuote).join(' ')}`;
  const env = { ...buildProviderEnv('blackbox'), SHELL: '/bin/sh' };
  if (process.platform === 'darwin') {
    return { command: 'script', args: ['-q', '/dev/null', 'sh', '-c', command], env };
  }
  return { command: 'script', args: ['-qfec', command, '/dev/null'], env };
}
function killProcessGroup(pidFile) {
  let pid;
  try {
    pid = Number(readFileSync(pidFile, 'utf8').trim());
  } catch {
    return;
  }
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, TIMEOUT_KILL_SIGNAL);
    } catch {
      // The group has already exited.
    }
  }
}

// Antigravity (`agy`) is a real executable and starts as it is. On Windows another provider may be an npm .cmd shim, and cmd.exe reads
// the prompt text it is handed, so the file is started by commandInvocation: a shim with a package bin script runs through node, and any
// other .cmd runs through cmd.exe with each argument quoted. A prompt cmd.exe cannot carry unchanged (a double quote, a percent sign or
// a bang) is refused before anything starts.
function windowsInvocation(provider, binary, args) {
  const file = SHOULD_USE_WINDOWS_SHELL && !NO_SHELL_PROVIDERS.has(provider) ? findWindowsCommand(binary) : null;
  if (file === null) return { file: binary, args, windowsVerbatimArguments: false };
  try {
    return commandInvocation(file, args);
  } catch (error) {
    // The message names the characters only: the prompt itself is never printed.
    throw new Error(`[ask-${provider}] ${error.message}. ${provider} starts through cmd.exe on Windows, so its prompt cannot hold these characters (see the omc ask section of docs/REFERENCE.md).`);
  }
}

function ensureBinary(provider, binary) {
  const probeUsesShell = SHOULD_USE_WINDOWS_SHELL && !NO_SHELL_PROBE_PROVIDERS.has(provider);
  const probe = spawnSync(binary, ['--version'], {
    stdio: 'ignore',
    encoding: 'utf8',
    env: buildProviderEnv(provider),
    shell: probeUsesShell,
    windowsHide: true,
  });

  const isMissingOnWindowsShell = probeUsesShell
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
    if (SHOULD_USE_WINDOWS_SHELL && NO_SHELL_PROVIDERS.has(provider)) {
      console.error(`[ask-${binary}] ${provider} is started without a shell on Windows, so it needs a native ${binary}.exe on PATH or in its npm package; an npm .cmd shim is not started.`);
    }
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
  // Codex: the stop gate reads its answer from `<artifact>.reply.json`. Codex writes its prompt to stderr, so this sidecar
  // holds the exit code and stdout alone; the prompt never reaches it.
  if (provider === 'codex') {
    await writeFile(artifactPath.replace(/\.md$/, '.reply.json'), JSON.stringify({ exitCode, stdout }), 'utf8');
  }
  return artifactPath;
}

// The prompt of `--prompt-stdin`: all of stdin, trimmed. Empty stdin is a usage error.
async function readPromptFromStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const prompt = Buffer.concat(chunks).toString('utf8').trim();
  if (!prompt) {
    usage();
    process.exit(1);
  }
  return prompt;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const { provider, readOnly } = parsed;
  const prompt = parsed.promptFromStdin ? await readPromptFromStdin() : parsed.prompt;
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
  if (provider === 'blackbox' && process.platform === 'win32') {
    console.error('[ask-blackbox] blackbox needs a terminal wrapper (script), which Windows does not provide here; run omc ask blackbox on Linux or macOS.');
    process.exit(1);
  }
  const binaryToRun = resolveNoShellBinary(provider, binary);
  ensureBinary(provider, binaryToRun);
  const model = provider === 'copilot' ? resolveCopilotModel() : undefined;
  // The model is an argv value. On Windows a .cmd provider without a package bin script starts through cmd.exe, which takes only plain model ids here.
  if (SHOULD_USE_WINDOWS_SHELL && model !== undefined && !/^[A-Za-z0-9._:/-]+$/.test(model)) {
    console.error(`[ask-copilot] model "${model}" has characters cmd.exe would interpret; use a plain model id on Windows.`);
    process.exit(1);
  }
  if (provider === 'blackbox' && spawnSync('script', ['--version'], { stdio: 'ignore' }).error?.code === 'ENOENT') {
    console.error('[ask-blackbox] script(1) is required to run blackbox under a terminal; install it and retry.');
    process.exit(1);
  }
  // openhands waits for input when no model is configured, so refuse before starting it.
  const openhandsSettings = openhandsSettingsPath(process.env, homedir());
  if (provider === 'openhands' && !process.env.LLM_MODEL && !existsSync(openhandsSettings)) {
    console.error(`[ask-openhands] openhands needs LLM_MODEL (with LLM_API_KEY) or an OpenHands settings file; without one it waits for input. Looked for ${openhandsSettings}.`);
    process.exit(1);
  }

  const pipePromptViaStdin = shouldPipePromptViaStdin(provider, prompt);
  const promptDir = PROMPT_FILE_PROVIDERS.has(provider) ? mkdtempSync(join(tmpdir(), 'omc-ask-')) : null;
  const pidDir = provider === 'blackbox' ? mkdtempSync(join(tmpdir(), 'omc-ask-pid-')) : null;
  // A shell spawn joins argv unquoted, so the Claude read-only configuration travels as a quoted file path there.
  const mcpDir = readOnly && provider === 'claude' && SHOULD_USE_WINDOWS_SHELL && restrictedSurfaceEnabled() ? mkdtempSync(join(tmpdir(), 'omc-ask-mcp-')) : null;
  let run;
  let registration = null;
  try {
    let promptFile;
    if (promptDir) {
      promptFile = join(promptDir, 'prompt.md');
      writeFileSync(promptFile, prompt, { encoding: 'utf8', mode: 0o600 });
    }
    const overrideWithEnvs = provider === 'openhands' && Boolean(process.env.LLM_MODEL);
    let mcpConfigFile;
    if (mcpDir) {
      mcpConfigFile = join(mcpDir, 'mcp-config.json');
      writeFileSync(mcpConfigFile, CLAUDE_EMPTY_MCP_CONFIG, { encoding: 'utf8', mode: 0o600 });
    }
    const restriction = readOnly ? readOnlyRestriction(provider, { mcpConfigFile }) : { args: [], skipped: [] };
    for (const note of restriction.skipped) {
      console.error(`[ask-${provider}] restricted surface: ${note}`);
    }
    const providerArgs = buildProviderArgs(provider, prompt, {
      pipePromptViaStdin,
      promptFile,
      readOnly,
      model,
      overrideWithEnvs,
      restrictArgs: restriction.args,
    });
    const invocation = windowsInvocation(provider, binaryToRun, providerArgs);
    const target = provider === 'blackbox'
      ? runUnderTerminal(binary, providerArgs, join(pidDir, 'pid'))
      : { command: invocation.file, args: invocation.args, env: buildProviderEnv(provider) };
    registration = registerRun(provider);
    run = spawnSync(target.command, target.args, {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      env: target.env,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      windowsHide: true,
      // Bound antigravity so an upstream non-TTY hang (#76) fails cleanly instead of
      // blocking forever; agy's own --print-timeout does not work. SIGKILL (not a
      // catchable SIGTERM) guarantees spawnSync returns even if agy traps signals.
      // Muse `exec` can also hang indefinitely; apply the same timeout bound.
      ...(provider === 'antigravity' ? { timeout: ANTIGRAVITY_TIMEOUT_MS, killSignal: TIMEOUT_KILL_SIGNAL } : {}),
      ...(provider === 'muse' ? { timeout: MUSE_TIMEOUT_MS, killSignal: TIMEOUT_KILL_SIGNAL } : {}),
      ...(BOUNDED_TIMEOUT_MS[provider] ? { timeout: BOUNDED_TIMEOUT_MS[provider], killSignal: TIMEOUT_KILL_SIGNAL } : {}),
      ...(pipePromptViaStdin ? { input: prompt } : { stdio: ['ignore', 'pipe', 'pipe'] }),
    });
    if (pidDir && (run.error?.code === 'ETIMEDOUT' || run.signal === TIMEOUT_KILL_SIGNAL)) {
      killProcessGroup(join(pidDir, 'pid'));
    }
  } finally {
    unregisterOwned(registration);
    if (promptDir) {
      rmSync(promptDir, { recursive: true, force: true });
    }
    if (pidDir) {
      rmSync(pidDir, { recursive: true, force: true });
    }
    if (mcpDir) {
      rmSync(mcpDir, { recursive: true, force: true });
    }
  }

  const stdout = run.stdout || '';
  const stderr = run.stderr || '';
  // openhands answers in a JSON event stream; the answer is its FinishAction message when there is one.
  const openhandsAnswer = provider === 'openhands' ? extractOpenhandsAnswer(stdout) : undefined;
  const rawOutput = openhandsAnswer ?? [stdout, stderr].filter(Boolean).join(stdout && stderr ? '\n\n' : '');
  let exitCode = typeof run.status === 'number' ? run.status : 1;
  // openhands reports its answer only as a FinishAction event, so exit 0 without one is a failed run, not an empty answer.
  if (provider === 'openhands' && exitCode === 0 && openhandsAnswer === undefined) {
    console.error('[ask-openhands] openhands exited 0 without a FinishAction event, so it produced no answer.');
    exitCode = 1;
  }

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

  if (BOUNDED_TIMEOUT_MS[provider] && (run.error?.code === 'ETIMEDOUT' || run.signal === TIMEOUT_KILL_SIGNAL)) {
    console.error(`[ask-${provider}] ${provider} timed out after ${BOUNDED_TIMEOUT_MS[provider]}ms with no completed response.`);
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
