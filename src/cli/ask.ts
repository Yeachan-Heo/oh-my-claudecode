import { spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { readFile, readdir } from 'fs/promises';
import { constants as osConstants } from 'os';
import { basename, dirname, isAbsolute, join } from 'path';
import { fileURLToPath } from 'url';
import { isExternalLLMDisabled } from '../lib/security-config.js';

export const ASK_USAGE = [
  'Usage: omc ask <claude|codex|gemini|antigravity|grok|cursor|muse|copilot|opencode|blackbox|openhands> <question or task>',
  '   or: omc ask <claude|codex|gemini|antigravity|grok|cursor|muse|copilot|opencode|blackbox|openhands> -p "<prompt>"',
  '   or: omc ask <claude|codex|gemini|antigravity|grok|cursor|muse|copilot|opencode|blackbox|openhands> --print "<prompt>"',
  '   or: omc ask <claude|codex|gemini|antigravity|grok|cursor|muse|copilot|opencode|blackbox|openhands> --prompt "<prompt>"',
  '   or: omc ask <claude|codex|gemini|antigravity|grok|cursor|muse|copilot|opencode|blackbox|openhands> --agent-prompt <role> "<prompt>"',
  '   or: omc ask <claude|codex|gemini|antigravity|grok|cursor|muse|copilot|opencode|blackbox|openhands> --agent-prompt=<role> --prompt "<prompt>"',
  'Agent roles analyst, architect, code-reviewer, critic, document-specialist, explore and security-reviewer run read-only by default on claude, codex and gemini; --allow-write gives write access.',
  'Put a prompt that names an ask flag (--read-only, --allow-write, --prompt-stdin, --agent-prompt) in quotes; unquoted, the flag name is read as the flag.',
].join('\n');

const ASK_PROVIDERS = [
  'claude', 'codex', 'gemini', 'antigravity', 'grok', 'cursor', 'muse', 'copilot', 'opencode', 'blackbox', 'openhands',
] as const;
export type AskProvider = (typeof ASK_PROVIDERS)[number];
const ASK_PROVIDER_SET = new Set<string>(ASK_PROVIDERS);

const ASK_AGENT_PROMPT_FLAG = '--agent-prompt';
const ASK_READ_ONLY_FLAG = '--read-only';
const ASK_ALLOW_WRITE_FLAG = '--allow-write';
// The whole prompt comes on stdin, not as an argument: a Windows command line holds 32 767 characters.
const ASK_PROMPT_STDIN_FLAG = '--prompt-stdin';
const ASK_OWN_FLAGS: ReadonlySet<string> = new Set([
  ASK_AGENT_PROMPT_FLAG, ASK_READ_ONLY_FLAG, ASK_ALLOW_WRITE_FLAG, ASK_PROMPT_STDIN_FLAG,
]);
// Roles whose advisor runs read-only unless the caller passes --allow-write. Same seven roles as the
// `readonly` profile. verifier and scientist are not listed: verifier runs tests itself.
export const ASK_READ_ONLY_ROLES: ReadonlySet<string> = new Set([
  'analyst',
  'architect',
  'code-reviewer',
  'critic',
  'document-specialist',
  'explore',
  'security-reviewer',
]);
const SAFE_ROLE_PATTERN = /^[a-z][a-z0-9-]*$/;
const ASK_ADVISOR_SCRIPT_ENV = 'OMC_ASK_ADVISOR_SCRIPT';
const ASK_ADVISOR_SCRIPT_ENV_ALIAS = 'OMX_ASK_ADVISOR_SCRIPT';
const ASK_ORIGINAL_TASK_ENV = 'OMC_ASK_ORIGINAL_TASK';
const ASK_ORIGINAL_TASK_ENV_ALIAS = 'OMX_ASK_ORIGINAL_TASK';

export interface ParsedAskArgs {
  provider: AskProvider;
  prompt: string;
  agentPromptRole?: string;
  readOnly?: boolean;
  promptFromStdin?: boolean;
}

function askUsageError(reason: string): Error {
  return new Error(`${reason}\n${ASK_USAGE}`);
}

function warnDeprecatedAlias(alias: string, canonical: string): void {
  process.stderr.write(`[ask] DEPRECATED: ${alias} is deprecated; use ${canonical} instead.\n`);
}

export function getPackageRoot(): string {
  if (typeof __dirname !== 'undefined' && __dirname) {
    const currentDirName = basename(__dirname);
    const parentDirName = basename(dirname(__dirname));

    if (currentDirName === 'bridge') {
      return join(__dirname, '..');
    }

    if (currentDirName === 'cli' && (parentDirName === 'src' || parentDirName === 'dist')) {
      return join(__dirname, '..', '..');
    }
  }

  try {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);
    return join(__dirname, '..', '..');
  } catch {
    return process.cwd();
  }
}

/** The directory of a role prompt: $CODEX_HOME/prompts when it holds the role's file, else the package agents. */
function resolveAskPromptsDir(role: string | undefined, packageRoot: string, env: NodeJS.ProcessEnv): string {
  const codexHome = env.CODEX_HOME?.trim();
  const normalizedRole = role?.trim().toLowerCase();
  if (codexHome && normalizedRole && SAFE_ROLE_PATTERN.test(normalizedRole)
    && existsSync(join(codexHome, 'prompts', `${normalizedRole}.md`))) {
    return join(codexHome, 'prompts');
  }
  return join(packageRoot, 'agents');
}

async function resolveAgentPromptContent(role: string, promptsDir: string): Promise<string> {
  const normalizedRole = role.trim().toLowerCase();
  if (!SAFE_ROLE_PATTERN.test(normalizedRole)) {
    throw new Error(`[ask] invalid --agent-prompt role "${role}". Expected lowercase role names like "executor" or "test-engineer".`);
  }

  if (!existsSync(promptsDir)) {
    throw new Error(`[ask] prompts directory not found: ${promptsDir}.`);
  }

  const promptPath = join(promptsDir, `${normalizedRole}.md`);
  if (!existsSync(promptPath)) {
    const files = await readdir(promptsDir).catch(() => [] as string[]);
    const availableRoles = files
      .filter((file) => file.endsWith('.md'))
      .map((file) => file.slice(0, -3))
      .sort();
    const availableSuffix = availableRoles.length > 0
      ? ` Available roles: ${availableRoles.join(', ')}.`
      : '';
    throw new Error(`[ask] --agent-prompt role "${normalizedRole}" not found in ${promptsDir}.${availableSuffix}`);
  }

  const content = (await readFile(promptPath, 'utf-8')).trim();
  if (!content) {
    throw new Error(`[ask] --agent-prompt role "${normalizedRole}" is empty: ${promptPath}`);
  }

  return content;
}

/** The prompt text of the arguments after a prompt flag. One of ask's own flags there would be sent as text and have no effect, so it is refused. */
function promptTextAfter(promptFlag: string, words: readonly string[]): string {
  // `--agent-prompt=<role>` holds one word, with or without spaces around it; a quoted prompt that only starts like it holds more.
  const late = words.map((word) => (/^--agent-prompt=\s*\S*\s*$/.test(word) ? ASK_AGENT_PROMPT_FLAG : word))
    .find((word) => ASK_OWN_FLAGS.has(word));
  if (late === ASK_PROMPT_STDIN_FLAG) {
    throw askUsageError(`${late} takes the whole prompt from stdin: use it in the place of ${promptFlag}, not after it. To write ${late} in the prompt, put the whole prompt in quotes.`);
  }
  if (late) {
    throw askUsageError(`Put ${late} before ${promptFlag}: every argument after ${promptFlag} is prompt text. To write ${late} in the prompt, put the whole prompt in quotes.`);
  }
  return words.join(' ').trim();
}

/** Text collected before a prompt flag would be replaced by the text after it, so the combination is refused. */
function refuseTextBeforePromptFlag(promptFlag: string, collectedPrompt: string): void {
  if (collectedPrompt) {
    throw askUsageError(`Text before ${promptFlag} would be dropped: give the whole prompt after ${promptFlag} and no text before it.`);
  }
}

export function parseAskArgs(args: readonly string[]): ParsedAskArgs {
  const [providerRaw, ...rest] = args;
  const provider = (providerRaw || '').toLowerCase();

  if (!provider || !ASK_PROVIDER_SET.has(provider)) {
    throw askUsageError(`Invalid provider "${providerRaw || ''}". Expected one of: ${ASK_PROVIDERS.join(', ')}.`);
  }

  if (rest.length === 0) {
    throw askUsageError('Missing prompt text.');
  }

  let agentPromptRole: string | undefined;
  let explicitReadOnly = false;
  let allowWrite = false;
  let promptFromStdin = false;
  let prompt = '';

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === ASK_READ_ONLY_FLAG) {
      explicitReadOnly = true;
      continue;
    }

    if (token === ASK_ALLOW_WRITE_FLAG) {
      allowWrite = true;
      continue;
    }

    if (token === ASK_PROMPT_STDIN_FLAG) {
      promptFromStdin = true;
      continue;
    }

    if (token === ASK_AGENT_PROMPT_FLAG) {
      const role = rest[i + 1]?.trim();
      if (!role || role.startsWith('-')) {
        throw askUsageError('Missing role after --agent-prompt.');
      }
      agentPromptRole = role;
      i += 1;
      continue;
    }

    if (token.startsWith(`${ASK_AGENT_PROMPT_FLAG}=`)) {
      const role = token.slice(`${ASK_AGENT_PROMPT_FLAG}=`.length).trim();
      if (!role) {
        throw askUsageError('Missing role after --agent-prompt=');
      }
      agentPromptRole = role;
      continue;
    }

    if (token === '-p' || token === '--print' || token === '--prompt') {
      refuseTextBeforePromptFlag(token, prompt);
      prompt = promptTextAfter(token, rest.slice(i + 1));
      break;
    }

    if (token.startsWith('-p=') || token.startsWith('--print=') || token.startsWith('--prompt=')) {
      const flagName = token.split('=')[0];
      refuseTextBeforePromptFlag(flagName, prompt);
      const inlinePrompt = token.split('=').slice(1).join('=').trim();
      const remainder = promptTextAfter(flagName, rest.slice(i + 1));
      prompt = [inlinePrompt, remainder].filter(Boolean).join(' ').trim();
      break;
    }

    prompt = [prompt, token].filter(Boolean).join(' ').trim();
  }

  if (promptFromStdin) {
    if (prompt || agentPromptRole) {
      throw askUsageError(`${ASK_PROMPT_STDIN_FLAG} takes the whole prompt from stdin; give no prompt text or --agent-prompt with it.`);
    }
  } else if (!prompt) {
    throw askUsageError('Missing prompt text.');
  }

  // --allow-write overrides both the explicit --read-only and the role default.
  const roleReadOnly = agentPromptRole !== undefined && ASK_READ_ONLY_ROLES.has(agentPromptRole.toLowerCase());
  const readOnly = !allowWrite && (explicitReadOnly || roleReadOnly);

  return {
    provider: provider as AskProvider,
    prompt,
    ...(agentPromptRole ? { agentPromptRole } : {}),
    ...(readOnly ? { readOnly } : {}),
    ...(promptFromStdin ? { promptFromStdin } : {}),
  };
}

export function resolveAskAdvisorScriptPath(
  packageRoot = getPackageRoot(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const canonical = env[ASK_ADVISOR_SCRIPT_ENV]?.trim();
  if (canonical) {
    return isAbsolute(canonical) ? canonical : join(packageRoot, canonical);
  }

  const alias = env[ASK_ADVISOR_SCRIPT_ENV_ALIAS]?.trim();
  if (alias) {
    warnDeprecatedAlias(ASK_ADVISOR_SCRIPT_ENV_ALIAS, ASK_ADVISOR_SCRIPT_ENV);
    return isAbsolute(alias) ? alias : join(packageRoot, alias);
  }

  return join(packageRoot, 'scripts', 'run-provider-advisor.js');
}

function resolveSignalExitCode(signal: NodeJS.Signals | null): number {
  if (!signal) return 1;

  const signalNumber = osConstants.signals[signal];
  if (typeof signalNumber === 'number' && Number.isFinite(signalNumber)) {
    return 128 + signalNumber;
  }

  return 1;
}

// The whole prompt of `--prompt-stdin`: all of stdin, trimmed. Empty stdin is an error, not an empty prompt.
async function readPromptFromStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) chunks.push(chunk);
  const prompt = Buffer.concat(chunks).toString('utf8').trim();
  if (!prompt) {
    throw new Error(`[ask] ${ASK_PROMPT_STDIN_FLAG}: stdin holds no prompt text.`);
  }
  return prompt;
}

export async function askCommand(args: string[]): Promise<void> {
  const parsed = parseAskArgs(args);

  if (parsed.provider !== 'claude' && isExternalLLMDisabled()) {
    throw new Error(
      `[ask] External LLM provider "${parsed.provider}" is blocked by security policy ` +
      `(disableExternalLLM). Only "claude" is allowed in the current security configuration.`,
    );
  }

  if (parsed.provider === 'copilot' && process.env.OMC_COPILOT_CLI !== '1') {
    throw new Error(
      '[ask] provider "copilot" is off. Set OMC_COPILOT_CLI=1 to enable it; it needs the copilot CLI on PATH and a login.',
    );
  }

  const packageRoot = getPackageRoot();
  const advisorScriptPath = resolveAskAdvisorScriptPath(packageRoot);
  const promptsDir = resolveAskPromptsDir(parsed.agentPromptRole, packageRoot, process.env);

  if (!existsSync(advisorScriptPath)) {
    throw new Error(`[ask] advisor script not found: ${advisorScriptPath}`);
  }

  const prompt = parsed.promptFromStdin ? await readPromptFromStdin() : parsed.prompt;
  let finalPrompt = prompt;
  if (parsed.agentPromptRole) {
    const agentPromptContent = await resolveAgentPromptContent(parsed.agentPromptRole, promptsDir);
    finalPrompt = `${agentPromptContent}\n\n${parsed.prompt}`;
  }

  // A stdin prompt is kept out of the argument list and the environment: Windows caps both. The advisor then takes the prompt it
  // receives as the original task, so the variables that carry the task are removed from its environment.
  const advisorArgs = [advisorScriptPath, ...(parsed.readOnly ? [ASK_READ_ONLY_FLAG] : []), parsed.provider];
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (parsed.promptFromStdin) {
    delete env[ASK_ORIGINAL_TASK_ENV];
    delete env[ASK_ORIGINAL_TASK_ENV_ALIAS];
  } else {
    env[ASK_ORIGINAL_TASK_ENV] = parsed.prompt;
  }
  const child = parsed.promptFromStdin
    ? spawnSync(process.execPath, [...advisorArgs, ASK_PROMPT_STDIN_FLAG], {
      cwd: process.cwd(),
      env,
      input: finalPrompt,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    : spawnSync(process.execPath, [...advisorArgs, finalPrompt], {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

  if (child.stdout && child.stdout.length > 0) {
    process.stdout.write(child.stdout);
  }
  if (child.stderr && child.stderr.length > 0) {
    process.stderr.write(child.stderr);
  }

  if (child.error) {
    throw new Error(`[ask] failed to launch advisor script: ${child.error.message}`);
  }

  const status = typeof child.status === 'number'
    ? child.status
    : resolveSignalExitCode(child.signal);

  if (status !== 0) {
    process.exitCode = status;
  }
}

// CLI entry: a refused or failed ask prints its one-line message instead of a stack trace.
export async function runAskCommand(args: string[]): Promise<void> {
  try {
    await askCommand(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
