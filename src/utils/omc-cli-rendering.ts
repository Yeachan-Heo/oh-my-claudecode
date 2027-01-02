import { spawnSync } from 'child_process';

const OMC_CLI_BINARY = 'omc';
const OMC_PLUGIN_BRIDGE_PREFIX = 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs';

export interface OmcCliRenderOptions {
  env?: NodeJS.ProcessEnv;
  omcAvailable?: boolean;
}

function commandExists(command: string, env: NodeJS.ProcessEnv): boolean {
  const lookupCommand = process.platform === 'win32' ? 'where' : 'which';
  const result = spawnSync(lookupCommand, [command], {
    stdio: 'ignore',
    env,
  });
  return result.status === 0;
}

export function resolveOmcCliPrefix(options: OmcCliRenderOptions = {}): string {
  const env = options.env ?? process.env;
  const omcAvailable = options.omcAvailable ?? commandExists(OMC_CLI_BINARY, env);
  if (omcAvailable) {
    return OMC_CLI_BINARY;
  }

  const pluginRoot = typeof env.CLAUDE_PLUGIN_ROOT === 'string' ? env.CLAUDE_PLUGIN_ROOT.trim() : '';
  if (pluginRoot) {
    return OMC_PLUGIN_BRIDGE_PREFIX;
  }

  return OMC_CLI_BINARY;
}

function resolveInvocationPrefix(
  commandSuffix: string,
  options: OmcCliRenderOptions = {},
): string {
  void commandSuffix;
  return resolveOmcCliPrefix(options);
}

export function formatOmcCliInvocation(
  commandSuffix: string,
  options: OmcCliRenderOptions = {},
): string {
  const suffix = commandSuffix.trim().replace(/^omc\s+/, '');
  return `${resolveInvocationPrefix(suffix, options)} ${suffix}`.trim();
}

export function rewriteOmcCliInvocations(
  text: string,
  options: OmcCliRenderOptions = {},
): string {
  if (!text.includes('omc ')) {
    return text;
  }

  return text
    .replace(/`omc ([^`\r\n]+)`/g, (_match, suffix: string) => {
      const prefix = resolveInvocationPrefix(suffix, options);
      return `\`${prefix} ${suffix}\``;
    })
    .replace(/(^|\n)([ \t>*-]*)omc ([^\n]+)/g, (_match, lineStart: string, leader: string, suffix: string) => {
      const prefix = resolveInvocationPrefix(suffix, options);
      return `${lineStart}${leader}${prefix} ${suffix}`;
    });
}

/** The shell a command is written for. */
export type OmcCommandShell = 'bash' | 'powershell';

/**
 * Quotes a text as one literal word of the shell. bash closes and reopens its single quotes around each
 * apostrophe; PowerShell doubles it inside single quotes.
 */
function quoteShellLiteral(text: string, shell: OmcCommandShell): string {
  return shell === 'powershell'
    ? `'${text.replace(/'/g, "''")}'`
    : `'${text.replace(/'/g, "'\\''")}'`;
}

/**
 * Puts the encoding of the pipe into omc in UTF-8 before the JSON, so text outside ASCII reaches omc unchanged under
 * Windows PowerShell 5.1. The dollar sign is literal: the text is only concatenated, never used as a replacement pattern.
 */
const POWERSHELL_UTF8_PREFIX = '$OutputEncoding=[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false); ';

/**
 * The `omc team api <operation>` command that takes `input` as its JSON object, written for `shell`. bash passes
 * the JSON as an argument. PowerShell pipes it into `--input -`, because Windows PowerShell 5.1 drops the double
 * quotes inside an argument of a native command; the pipe is preceded by POWERSHELL_UTF8_PREFIX.
 */
export function formatOmcTeamApiCommand(
  operation: string,
  input: Record<string, unknown>,
  shell: OmcCommandShell,
): string {
  const json = quoteShellLiteral(JSON.stringify(input), shell);
  return shell === 'powershell'
    ? `${POWERSHELL_UTF8_PREFIX}${json} | ${OMC_CLI_BINARY} team api ${operation} --input - --json`
    : `${OMC_CLI_BINARY} team api ${operation} --input ${json} --json`;
}
