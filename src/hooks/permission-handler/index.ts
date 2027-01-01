import * as fs from 'fs';
import * as path from 'path';
import { getGitTopLevel, getOmcRoot, probeGitTopLevel } from '../../lib/worktree-paths.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { consumeConsent, projectRootOf, type ConsentKind } from '../../lib/standing-consents.js';
import { tokenizeBash, wordValue } from '../../../scripts/lib/shell-parse.mjs';
import { isInsideReferenceClone } from '../../../scripts/lib/references.mjs';

export interface PermissionRequestInput {
  session_id: string;
  transcript_path: string;
  cwd: string;
  permission_mode: string;
  hook_event_name: 'PermissionRequest';
  tool_name: string;
  tool_input: {
    command?: string;
    file_path?: string;
    content?: string;
    [key: string]: unknown;
  };
  tool_use_id: string;
}

export interface HookOutput {
  continue: boolean;
  hookSpecificOutput?: {
    hookEventName: string;
    decision?:
      | { behavior: 'allow'; updatedInput?: unknown; updatedPermissions?: unknown }
      | { behavior: 'deny'; message?: string; interrupt?: boolean };
  };
}

const SAFE_PATTERNS = [
  /^git status$/,
  /^ls( |$)/,
  // REMOVED: cat, head, tail - they allow reading arbitrary files
];

// gh read commands are only safe while they stay on the current repository and cannot evaluate an
// environment reference. The arguments are checked separately in isSafeGhCommand().
const GH_SAFE_COMMAND_PATTERN = /^gh (issue|pr) (view|list|status)(?=$| )/;
const GH_SAFE_ACTIONS = new Set(['view', 'list', 'status']);
// The flags of these commands, by whether they take a value. Any other flag needs approval, including --repo and
// --hostname, which choose another repository or host.
const GH_VALUE_FLAGS = new Set([
  '--app', '--assignee', '--author', '--base', '--head', '--jq', '--json', '--label', '--limit', '--mention',
  '--milestone', '--search', '--state', '--template', '--type',
  '-a', '-A', '-B', '-H', '-q', '-l', '-L', '-m', '-S', '-s', '-t',
]);
const GH_BOOLEAN_FLAGS = new Set([
  '--comments', '--conflict-status', '--draft', '--help', '--web', '-c', '-d', '-h', '-w',
]);
const GH_OUTPUT_EXPRESSION_FLAGS = new Set(['--jq', '-q', '--template', '-t']);
// jq's env/$ENV and Go template env helpers can read process environment values such as tokens.
const GH_ENV_REFERENCE = /\benv\b/i;
// The value of these flags is a search. A qualifier in it that names another repository, owner or user makes gh read
// that scope, so it is never auto-approved.
const GH_SEARCH_FLAGS = new Set(['--search', '-S']);
// A qualifier starts the search or follows whitespace, a quote or an opening parenthesis; it may have a leading `-`.
const GH_SCOPE_QUALIFIER = /(?:^|[\s"'(])-?(?:repo|org|user|owner):/i;
// A host path without a scheme, such as github.com/owner/repo/issues/1. The host ends in a label that starts with a
// letter, or it is an IPv4 address, so a branch such as v1.2/fix is not a host.
const GH_HOST_PATH = /^(?:(?:[A-Za-z0-9-]+\.)+[A-Za-z][A-Za-z0-9-]*|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?\//;

// Shell metacharacters that enable command chaining and injection
// See GitHub Issue #146 for full list of dangerous characters
// Note: Quotes ("') intentionally excluded - they're needed for paths with spaces
// and command substitution is already caught by $ detection
const DANGEROUS_SHELL_CHARS = /[;&|`$()<>\n\r\t\0\\{}\[\]*?~!#]/;

// Whitespace other than the bash blanks: Unicode spaces, vertical tab, form feed and carriage return. The shell keeps
// such a character inside a word, so a command that contains one is never auto-allowed.
const NON_BASH_SPACE_CHARS = /[^\S \t\n]/;

const BASH_BLANKS = new Set([' ', '\t', '\n']);

// Bash splits words on space, tab and newline only. String.prototype.trim() also removes U+00A0, U+FEFF, U+2028 and other
// Unicode spaces that the shell keeps inside a word, so the checked command would differ from the one that runs.
function trimBashBlanks(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && BASH_BLANKS.has(text.charAt(start))) {
    start += 1;
  }
  while (end > start && BASH_BLANKS.has(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(start, end);
}

const SAFE_RIPGREP_FLAGS = new Set([
  '-n',
  '--line-number',
  '-S',
  '--smart-case',
  '-F',
  '--fixed-strings',
  '-i',
  '--ignore-case',
  '--no-heading',
]);

const BACKGROUND_MUTATION_SUBAGENTS = new Set([
  'executor',
  'designer',
  'writer',
  'debugger',
  'git-master',
  'test-engineer',
  'qa-tester',
  'document-specialist',
]);

function readPermissionStringEntries(filePath: string, key: 'allow' | 'ask'): string[] {
  try {
    if (!fs.existsSync(filePath)) {
      return [];
    }

    const settings = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as {
      permissions?: { allow?: unknown; ask?: unknown };
      allow?: unknown;
      ask?: unknown;
    };
    const entries = settings?.permissions?.[key] ?? settings?.[key];
    return Array.isArray(entries) ? entries.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

export function getClaudePermissionAllowEntries(directory: string): string[] {
  const projectSettingsPath = path.join(directory, '.claude', 'settings.local.json');
  const globalConfigDir = getClaudeConfigDir();
  const candidatePaths = [
    projectSettingsPath,
    path.join(directory, '.claude', 'settings.json'),
    path.join(globalConfigDir, 'settings.local.json'),
    path.join(globalConfigDir, 'settings.json'),
  ];

  const allowEntries = new Set<string>();
  for (const candidatePath of candidatePaths) {
    for (const entry of readPermissionStringEntries(candidatePath, 'allow')) {
      allowEntries.add(entry.trim());
    }
  }

  return [...allowEntries];
}

function hasGenericToolPermission(allowEntries: string[], toolName: string): boolean {
  return allowEntries.some(entry => entry === toolName || entry.startsWith(`${toolName}(`));
}

export function hasClaudePermissionApproval(
  directory: string,
  toolName: 'Edit' | 'Write' | 'Bash',
  command?: string,
): boolean {
  const allowEntries = getClaudePermissionAllowEntries(directory);

  if (toolName !== 'Bash') {
    return hasGenericToolPermission(allowEntries, toolName);
  }

  if (allowEntries.includes('Bash')) {
    return true;
  }

  const trimmedCommand = command && trimBashBlanks(command);
  if (!trimmedCommand) {
    return false;
  }

  return allowEntries.includes(`Bash(${trimmedCommand})`);
}


export function getClaudePermissionAskEntries(directory: string): string[] {
  const projectSettingsPath = path.join(directory, '.claude', 'settings.local.json');
  const globalConfigDir = getClaudeConfigDir();
  const candidatePaths = [
    projectSettingsPath,
    path.join(directory, '.claude', 'settings.json'),
    path.join(globalConfigDir, 'settings.local.json'),
    path.join(globalConfigDir, 'settings.json'),
  ];

  const askEntries = new Set<string>();
  for (const candidatePath of candidatePaths) {
    for (const entry of readPermissionStringEntries(candidatePath, 'ask')) {
      askEntries.add(entry.trim());
    }
  }

  return [...askEntries];
}

// Matches a glob in which each "*" stands for any run of characters. The literal pieces are found with indexOf,
// leftmost first, so the cost stays linear in the command length; a backtracking regex grows with every "*".
// With prefixOnly, the last piece may end the command or be followed by a word boundary, as a legacy ":*" suffix means.
function globMatchesCommand(command: string, glob: string, prefixOnly: boolean): boolean {
  const pieces = glob.split('*');
  const first = pieces[0];
  const last = pieces[pieces.length - 1];
  if (!command.startsWith(first)) {
    return false;
  }

  let position = first.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = command.indexOf(piece, position);
    if (found === -1) {
      return false;
    }
    position = found + piece.length;
  }

  if (!prefixOnly) {
    return command.length - last.length >= position && command.endsWith(last);
  }

  for (let found = command.indexOf(last, position); found !== -1; found = command.indexOf(last, found + 1)) {
    const end = found + last.length;
    if (end === command.length || /[\s:=(["']/.test(command.charAt(end))) {
      return true;
    }
  }
  return false;
}

function commandMatchesPermissionPattern(command: string, pattern: string): boolean {
  const trimmedPattern = pattern.trim();
  if (!trimmedPattern) {
    return false;
  }

  if (!trimmedPattern.includes('*')) {
    return command === trimmedPattern;
  }

  const normalizedPrefix = trimmedPattern.replace(/[\s:]*\*+$/, '').trimEnd();
  if (!normalizedPrefix) {
    return true;
  }

  // A wildcard inside the pattern (for example "cat *.ts" or "gh * view*") is a glob over the whole command.
  // A legacy ":*" suffix on such a pattern still marks a prefix match, so the glob is built from the prefix.
  if (normalizedPrefix.includes('*')) {
    return /:\*+$/.test(trimmedPattern)
      ? globMatchesCommand(command, normalizedPrefix, true)
      : globMatchesCommand(command, trimmedPattern, false);
  }

  if (!command.startsWith(normalizedPrefix)) {
    return false;
  }

  const nextChar = command.charAt(normalizedPrefix.length);
  return nextChar === '' || /[\s:=(["']/.test(nextChar);
}

export function hasClaudePermissionAsk(
  directory: string,
  toolName: 'Edit' | 'Write' | 'Bash',
  command?: string,
): boolean {
  const askEntries = getClaudePermissionAskEntries(directory);

  if (toolName !== 'Bash') {
    return hasGenericToolPermission(askEntries, toolName);
  }

  const trimmedCommand = command && trimBashBlanks(command);
  if (!trimmedCommand) {
    return false;
  }

  // The shell runs the words, not the raw text: "cat" src/a.ts runs cat, and ls  -la runs ls -la. Match the rules against
  // the words joined by one space as well, so that a quoted command name or extra spaces cannot slip past an ask rule.
  const commandForms = [trimmedCommand];
  const words = tokenizeShellCommand(trimmedCommand);
  if (words) {
    commandForms.push(words.join(' '));
  }

  return askEntries.some(entry => {
    if (entry === 'Bash') {
      return true;
    }

    if (!entry.startsWith('Bash(') || !entry.endsWith(')')) {
      return false;
    }

    const pattern = entry.slice(5, -1);
    return commandForms.some(form => commandMatchesPermissionPattern(form, pattern));
  });
}

export interface BackgroundPermissionFallbackResult {
  shouldFallback: boolean;
  missingTools: string[];
}

export function getBackgroundTaskPermissionFallback(
  directory: string,
  subagentType?: string,
): BackgroundPermissionFallbackResult {
  const normalizedSubagentType = subagentType?.trim().toLowerCase();
  if (!normalizedSubagentType || !BACKGROUND_MUTATION_SUBAGENTS.has(normalizedSubagentType)) {
    return { shouldFallback: false, missingTools: [] };
  }

  const missingTools = ['Edit', 'Write'].filter(
    toolName => !hasClaudePermissionApproval(directory, toolName as 'Edit' | 'Write'),
  );

  return {
    shouldFallback: missingTools.length > 0,
    missingTools,
  };
}

export function getBackgroundBashPermissionFallback(
  directory: string,
  command?: string,
): BackgroundPermissionFallbackResult {
  if (!command) {
    return { shouldFallback: false, missingTools: [] };
  }

  if (hasClaudePermissionAsk(directory, 'Bash', command)) {
    return { shouldFallback: true, missingTools: ['Bash'] };
  }

  if (isSafeAutoApprovedCommand(command, directory)) {
    return { shouldFallback: false, missingTools: [] };
  }

  return hasClaudePermissionApproval(directory, 'Bash', command)
    ? { shouldFallback: false, missingTools: [] }
    : { shouldFallback: true, missingTools: ['Bash'] };
}

// Words of a command as the shell splits them (scripts/lib/shell-parse.mjs, shared with the other shell guards).
// Returns null for anything that is not a plain run of words: an unclosed quote, an operator or a redirection, an
// empty word (the shell passes it as an argument, and dropping it would move the words after it into other argument
// positions, such as the pattern of rg), or a word with whitespace other than the space (the shell keeps it inside the
// word, and this guard does not check such names). Expansions do not reach this function: DANGEROUS_SHELL_CHARS
// rejects $, backtick, backslash and the glob, brace and tilde characters before it runs.
function tokenizeShellCommand(command: string): string[] | null {
  const parsed = tokenizeBash(command);
  if (parsed.errors.length > 0 || parsed.tokens.length === 0) {
    return null;
  }

  const words: string[] = [];
  for (const token of parsed.tokens) {
    if (token.type !== 'word') {
      return null;
    }
    const word = wordValue(token, command);
    if (word === '' || /[^\S ]/.test(word)) {
      return null;
    }
    words.push(word);
  }
  return words;
}

const SENSITIVE_REPO_BASENAMES = new Set([
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  '.npmrc',
  '.netrc',
  '.pgpass',
]);

const SENSITIVE_REPO_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx'];

function isSensitiveRepoRelativePath(repoRelativePath: string): boolean {
  const normalized = repoRelativePath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  if (!normalized || normalized === '.') {
    return false;
  }

  const basename = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (
    SENSITIVE_REPO_BASENAMES.has(basename) ||
    SENSITIVE_REPO_EXTENSIONS.some((extension) => basename.endsWith(extension))
  ) {
    return true;
  }

  return (
    normalized === '.git' ||
    normalized.startsWith('.git/') ||
    normalized.includes('/.git/') ||
    normalized.endsWith('/.git') ||
    normalized === '.ssh' ||
    normalized.startsWith('.ssh/') ||
    normalized.includes('/.ssh/') ||
    normalized.endsWith('/.ssh') ||
    normalized === 'secrets' ||
    normalized.startsWith('secrets/') ||
    normalized.includes('/secrets/') ||
    normalized.endsWith('/secrets') ||
    normalized === '.env' ||
    normalized.startsWith('.env.') ||
    normalized.includes('/.env') ||
    normalized.includes('/.env.') ||
    normalized === 'node_modules/.cache' ||
    normalized.startsWith('node_modules/.cache/') ||
    normalized.includes('/node_modules/.cache/') ||
    normalized.endsWith('/node_modules/.cache')
  );
}

function isSafeRepoPath(
  cwd: string,
  inputPath: string,
  options: { allowDirectory?: boolean; requireExisting?: boolean } = {},
): boolean {
  const { allowDirectory = false, requireExisting = true } = options;
  if (!inputPath) {
    return false;
  }

  // Literal git toplevel (no submodule→superproject climb) so the containment
  // boundary stays the actual repo the path lives in (#3349 / PR #3350).
  const worktreeProbe = probeGitTopLevel(cwd);
  if (worktreeProbe.status !== 'ok') {
    return false;
  }
  const worktreeRoot = worktreeProbe.root;
  const resolvedPath = path.resolve(cwd, inputPath);

  let canonicalPath = resolvedPath;
  const exists = fs.existsSync(resolvedPath);

  if (exists) {
    try {
      canonicalPath = fs.realpathSync(resolvedPath);
    } catch {
      return false;
    }
  } else if (requireExisting) {
    return false;
  }

  const relativePath = path.relative(worktreeRoot, canonicalPath);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    return false;
  }

  if (!relativePath || relativePath === '.') {
    return allowDirectory;
  }

  if (isSensitiveRepoRelativePath(relativePath)) {
    return false;
  }

  if (!allowDirectory && exists) {
    try {
      if (fs.statSync(resolvedPath).isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

function areSafeRepoPaths(
  cwd: string,
  args: string[],
  options: { allowDirectory?: boolean; requireExisting?: boolean } = {},
): boolean {
  const pathArgs = args.filter(arg => arg !== '--');
  return pathArgs.length > 0 && pathArgs.every(arg => !arg.startsWith('-') && isSafeRepoPath(cwd, arg, options));
}

function isSafeCatCommand(tokens: string[], cwd: string): boolean {
  return tokens[0] === 'cat' && areSafeRepoPaths(cwd, tokens.slice(1));
}

function isSafeHeadOrTailCommand(tokens: string[], cwd: string): boolean {
  if (tokens[0] !== 'head' && tokens[0] !== 'tail') {
    return false;
  }

  let index = 1;
  if (tokens[index] === '-n') {
    index += 2;
  } else if (/^-n\d+$/.test(tokens[index] ?? '')) {
    index += 1;
  }

  return areSafeRepoPaths(cwd, tokens.slice(index));
}

function isSafeSedInspectionCommand(tokens: string[], cwd: string): boolean {
  if (tokens[0] !== 'sed' || tokens[1] !== '-n') {
    return false;
  }

  const script = tokens[2];
  if (!script || !/^\d+(,\d+)?p$/.test(script)) {
    return false;
  }

  return areSafeRepoPaths(cwd, tokens.slice(3));
}

function isSafeRipgrepInspectionCommand(tokens: string[], cwd: string): boolean {
  if (tokens[0] !== 'rg') {
    return false;
  }

  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === '--') {
      index += 1;
      break;
    }
    if (!token.startsWith('-')) {
      break;
    }
    if (!SAFE_RIPGREP_FLAGS.has(token)) {
      return false;
    }
    index += 1;
  }

  const pattern = tokens[index];
  if (!pattern || pattern.startsWith('-')) {
    return false;
  }

  const searchPaths = tokens.slice(index + 1);
  return areSafeRepoPaths(cwd, searchPaths, { allowDirectory: false });
}

export function isSafeRepoInspectionCommand(command: string, cwd: string): boolean {
  const trimmed = trimBashBlanks(command);
  if (!trimmed || DANGEROUS_SHELL_CHARS.test(trimmed) || NON_BASH_SPACE_CHARS.test(trimmed)) {
    return false;
  }

  const tokens = tokenizeShellCommand(trimmed);
  if (!tokens) {
    return false;
  }

  return isSafeCatCommand(tokens, cwd)
    || isSafeHeadOrTailCommand(tokens, cwd)
    || isSafeSedInspectionCommand(tokens, cwd)
    || isSafeRipgrepInspectionCommand(tokens, cwd);
}

export function isSafeAutoApprovedCommand(command: string, cwd: string): boolean {
  return isSafeCommand(command)
    || isSafeRepoInspectionCommand(command, cwd);
}

/**
 * Splits gh arguments as gh does: `--flag value`, `--flag=value`, and bundled short flags, where the first flag that
 * takes a value gets the rest of the token (`-cqenv`, `-cq=env`) or the next one (`-cq env`). Null for an unknown flag
 * or a missing value.
 */
function parseGhArguments(args: string[]): { positionals: string[]; values: Array<{ flag: string; value: string }> } | null {
  const positionals: string[] = [];
  const values: Array<{ flag: string; value: string }> = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg);
      continue;
    }

    let flag: string | undefined;
    let attached: string | undefined;
    if (arg.startsWith('--')) {
      const equals = arg.indexOf('=');
      const name = equals === -1 ? arg : arg.slice(0, equals);
      if (GH_BOOLEAN_FLAGS.has(name)) continue;
      flag = name;
      attached = equals === -1 ? undefined : arg.slice(equals + 1);
    } else {
      for (let j = 1; j < arg.length; j += 1) {
        const name = `-${arg[j]}`;
        if (GH_BOOLEAN_FLAGS.has(name)) {
          // `-w=false` gives the rest of the token to the boolean flag.
          if (arg[j + 1] === '=') break;
          continue;
        }
        flag = name;
        const rest = arg.slice(j + 1);
        attached = rest === '' ? undefined : rest.replace(/^=/, '');
        break;
      }
      if (flag === undefined) continue;
    }

    if (!GH_VALUE_FLAGS.has(flag)) return null;
    if (attached === undefined) {
      i += 1;
      if (i >= args.length) return null;
      attached = args[i];
    }
    values.push({ flag, value: attached });
  }
  return { positionals, values };
}

function isSafeGhCommand(command: string): boolean {
  if (!GH_SAFE_COMMAND_PATTERN.test(command)) {
    return false;
  }

  const tokens = tokenizeShellCommand(command);
  if (!tokens || tokens.length < 3) {
    return false;
  }

  if (tokens[0] !== 'gh' || (tokens[1] !== 'issue' && tokens[1] !== 'pr') || !GH_SAFE_ACTIONS.has(tokens[2])) {
    return false;
  }

  const parsed = parseGhArguments(tokens.slice(3));
  if (!parsed) {
    return false;
  }

  // Full URLs and scheme-less host paths can send the request to a host named in the command. Only positional
  // arguments name what to view. A search such as `is:open` is the value of a flag and must not name another
  // repository, owner or user through a qualifier.
  if (parsed.positionals.some((arg) => (
    arg.includes('://') || arg.startsWith('//') || GH_HOST_PATH.test(arg) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(arg)
  ))) {
    return false;
  }

  if (parsed.values.some(({ flag, value }) => GH_SEARCH_FLAGS.has(flag) && GH_SCOPE_QUALIFIER.test(value))) {
    return false;
  }

  return !parsed.values.some(({ flag, value }) => GH_OUTPUT_EXPRESSION_FLAGS.has(flag) && GH_ENV_REFERENCE.test(value));
}

/**
 * Check if a command matches safe patterns
 */
export function isSafeCommand(command: string): boolean {
  const trimmed = trimBashBlanks(command);

  // SECURITY: Reject ANY command with shell metacharacters or whitespace the shell does not split on
  // These allow command chaining that bypasses safe pattern checks
  if (DANGEROUS_SHELL_CHARS.test(trimmed) || NON_BASH_SPACE_CHARS.test(trimmed)) {
    return false;
  }

  return isSafeGhCommand(trimmed) || SAFE_PATTERNS.some(pattern => pattern.test(trimmed));
}

/**
 * Check if an active supported mode is running
 */
export function isActiveModeRunning(directory: string): boolean {
  const stateDir = path.join(getOmcRoot(directory), 'state');

  if (!fs.existsSync(stateDir)) {
    return false;
  }

  const activeStateFiles = [
    'autopilot-state.json',
    'ralph-state.json',
    'team-state.json',
    'omc-teams-state.json',
  ];

  for (const stateFile of activeStateFiles) {
    const statePath = path.join(stateDir, stateFile);
    if (fs.existsSync(statePath)) {
      // JSON state files: check active/status fields
      try {
        const content = fs.readFileSync(statePath, 'utf-8');
        const state = JSON.parse(content);

        // Check if mode is active
        if (state.active === true || state.status === 'running' || state.status === 'active') {
          return true;
        }
      } catch (_error) {
        // Ignore parse errors, continue checking
        continue;
      }
    }
  }

  return false;
}

/**
 * Process permission request and decide whether to auto-allow
 */
const REFERENCE_READ_TOOLS = new Set(['Read', 'Grep', 'Glob']);

// A Glob pattern (and a Grep glob filter) is joined to the folder, so an absolute pattern or a `..` segment can reach
// outside the clone.
function isContainedPattern(pattern: unknown): boolean {
  if (pattern === undefined) return true;
  if (typeof pattern !== 'string') return false;
  return !path.posix.isAbsolute(pattern) && !path.win32.isAbsolute(pattern) && !pattern.split(/[\\/]+/).includes('..');
}

// Read, Grep and Glob inside a repository reference clone (OMC_REFERENCES=1) are allowed here. hooks/hooks.json routes
// those permission requests to this hook (its matcher includes Read|Grep|Glob); the hook starts only when a permission prompt is
// shown. Deny rules still win; writes are never granted here.
function referenceReadDecision(toolName: string, input: PermissionRequestInput): HookOutput {
  const target = toolName === 'Read' ? input.tool_input.file_path : input.tool_input.path;
  const pattern = toolName === 'Glob' ? input.tool_input.pattern : input.tool_input.glob;
  const patternContained = toolName === 'Glob' ? typeof pattern === 'string' && isContainedPattern(pattern) : isContainedPattern(pattern);
  if (typeof target === 'string' && patternContained && isInsideReferenceClone(target, input.cwd)) {
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow' },
      },
    };
  }
  return { continue: true };
}

export function processPermissionRequest(input: PermissionRequestInput): HookOutput {
  // Bash commands get safe auto-approval and standing consents; edits and WebFetch get standing consents only
  // Normalize tool name - handle both proxy_ prefixed and unprefixed versions
  const toolName = input.tool_name.replace(/^proxy_/, '');
  if (REFERENCE_READ_TOOLS.has(toolName)) {
    return referenceReadDecision(toolName, input);
  }
  if (toolName !== 'Bash') {
    return processStandingConsentForTool(toolName, input);
  }

  const command = input.tool_input.command;
  if (!command || typeof command !== 'string') {
    return { continue: true };
  }

  const shouldAskBashPermission = hasClaudePermissionAsk(input.cwd, 'Bash', command);

  // Auto-allow safe commands
  if (!shouldAskBashPermission && isSafeAutoApprovedCommand(command, input.cwd)) {
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
        },
      },
    };
  }

  // Standing consent: the user approved this exact command in advance
  if (standingConsentAllows('bash', command, input.cwd)) {
    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
        },
      },
    };
  }

  // Default: let normal permission flow handle it
  return { continue: true };
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// An edit consent covers the resolved path of the call; a WebFetch consent covers the host of its URL.
function processStandingConsentForTool(toolName: string, input: PermissionRequestInput): HookOutput {
  // With the switch off the input is not read at all, so the default path is the same as before the feature.
  if (process.env.OMC_STANDING_CONSENTS !== '1') return { continue: true };
  let kind: ConsentKind | null = null;
  let subject: string | null = null;
  try {
    if (EDIT_TOOLS.has(toolName)) {
      const filePath = input.tool_input.file_path ?? input.tool_input.notebook_path;
      if (typeof filePath === 'string' && filePath !== '') {
        const named = path.resolve(input.cwd, filePath);
        // A link on the way makes the consent name a path the write does not reach: no consent then.
        if (editPathIsUnlinked(named, input.cwd)) {
          kind = 'edit';
          subject = named;
        }
      }
    } else if (toolName === 'WebFetch') {
      kind = 'webfetch';
      subject = webFetchHost(input.tool_input.url);
    }
  } catch {
    // A request whose input or cwd cannot be read gets the normal permission flow, as any request without a consent.
    return { continue: true };
  }
  if (kind === null || subject === null || !standingConsentAllows(kind, subject, input.cwd)) {
    return { continue: true };
  }
  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: {
        behavior: 'allow',
      },
    },
  };
}

function webFetchHost(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === '' ? null : host;
  } catch {
    return null;
  }
}

// The path the kernel reaches for `target`: every link followed, a missing tail kept as text. A link that dangles, or a
// component that is not a directory, throws.
function realLocationOf(target: string): string {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    let exists = true;
    try {
      fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      exists = false;
    }
    if (exists) return path.join(fs.realpathSync(current), ...missing);
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`no existing ancestor of ${target}`);
    missing.unshift(path.basename(current));
    current = parent;
  }
}

// An edit consent covers the file the call names. The real location of that name must be the same file, read through the
// real project root: a link to another file, or to a file out of the project, is not covered.
function editPathIsUnlinked(named: string, cwd: string): boolean {
  const top = getGitTopLevel(cwd) ?? path.resolve(cwd);
  const relative = path.relative(top, named);
  const outside = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  const expected = outside ? named : path.join(realLocationOf(top), relative);
  return realLocationOf(named) === expected;
}

// Opt-in standing consents (OMC_STANDING_CONSENTS=1, src/lib/standing-consents.ts). A use is recorded before the decision.
// A log that cannot be read or locked in time decides nothing, so the normal permission flow asks.
function standingConsentAllows(kind: ConsentKind, subject: string, cwd: string): boolean {
  if (process.env.OMC_STANDING_CONSENTS !== '1') return false;
  try {
    return consumeConsent({ kind, subject, projectRoot: projectRootOf(cwd), now: new Date() }) !== null;
  } catch {
    return false;
  }
}

/**
 * Main hook entry point
 */
export async function handlePermissionRequest(input: PermissionRequestInput): Promise<HookOutput> {
  return processPermissionRequest(input);
}
