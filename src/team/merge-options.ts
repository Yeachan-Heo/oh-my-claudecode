// Reads `branch.<name>.mergeOptions` as Git does.
import { spawnSync } from 'node:child_process';
import { asciiLowerCase } from './merge-config.js';
import { isGitSpace } from './merge-coordinator.js';


export function gitConfigBoolean(value: string | undefined): boolean {
  if (value === undefined) return true; // Implicit boolean key.
  if (value === '') return false;
  const normalized = asciiLowerCase(value);
  if (normalized === 'true' || normalized === 'yes' || normalized === 'on') return true;
  if (normalized === 'false' || normalized === 'no' || normalized === 'off') return false;
  // Git also accepts an integer with an optional unit suffix.
  const match = /^[\t\n\v\f\r ]*([+-]?)(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)([kKmMgG]?)$/.exec(value);
  // Unparsable values make Git reject the setting; keep verification enabled.
  if (!match) return true;
  const digits = match[2]!;
  const base = /^0[xX]/.test(digits) ? 16 : digits.length > 1 && digits.startsWith('0') ? 8 : 10;
  const magnitude = parseInt(digits, base);
  if (!Number.isFinite(magnitude) || magnitude > 2147483647) return true;
  const unit = asciiLowerCase(match[3]!);
  const factor = unit === '' ? 1 : unit === 'k' ? 1024 : unit === 'm' ? 1024 * 1024 : 1024 * 1024 * 1024;
  // Git rejects values that overflow a signed int after applying the unit.
  if (magnitude > Math.floor(2147483647 / factor)) return true;
  return magnitude !== 0;
}

/** Split a command line with Git's own quoting rules; undefined when Git would refuse it. */
export function splitGitCommandLine(value: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  let quote = '';
  for (let index = 0; index < value.length; index += 1) {
    let char = value[index]!;
    if (!quote && isGitSpace(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
      continue;
    }
    word ??= '';
    if (!quote && (char === '"' || char === "'")) {
      quote = char;
      continue;
    }
    if (char === quote) {
      quote = '';
      continue;
    }
    if (char === '\\' && quote !== "'") {
      index += 1;
      if (index >= value.length) return undefined;
      char = value[index]!;
    }
    word += char;
  }
  if (quote) return undefined;
  if (word !== undefined) words.push(word);
  return words;
}

type MergeOptionArgument = 'required' | 'optional' | 'none';

interface MergeOptionDefinition {
  name: string;
  argument: MergeOptionArgument;
  negatable?: boolean;
}

/** Option table of `git merge` (builtin/merge.c) with each option's argument kind. */
const MERGE_OPTION_DEFINITIONS: readonly MergeOptionDefinition[] = [
  { name: 'stat', argument: 'none' },
  { name: 'summary', argument: 'none' },
  { name: 'compact-summary', argument: 'none' },
  { name: 'log', argument: 'optional' },
  { name: 'squash', argument: 'none' },
  { name: 'commit', argument: 'none' },
  { name: 'edit', argument: 'none' },
  { name: 'cleanup', argument: 'required' },
  { name: 'ff', argument: 'none' },
  { name: 'ff-only', argument: 'none', negatable: false },
  { name: 'rerere-autoupdate', argument: 'none' },
  { name: 'verify-signatures', argument: 'none' },
  { name: 'strategy', argument: 'required' },
  { name: 'strategy-option', argument: 'required' },
  { name: 'message', argument: 'required' },
  { name: 'file', argument: 'required', negatable: false },
  { name: 'into-name', argument: 'required' },
  { name: 'verbose', argument: 'none' },
  { name: 'quiet', argument: 'none' },
  { name: 'abort', argument: 'none' },
  { name: 'quit', argument: 'none' },
  { name: 'continue', argument: 'none' },
  { name: 'allow-unrelated-histories', argument: 'none' },
  { name: 'progress', argument: 'none' },
  { name: 'gpg-sign', argument: 'optional' },
  { name: 'autostash', argument: 'none' },
  { name: 'overwrite-ignore', argument: 'none' },
  { name: 'signoff', argument: 'none' },
  { name: 'verify', argument: 'none' },
  { name: 'no-verify', argument: 'none' },
];

let installedMergeOptionDefinitions: readonly MergeOptionDefinition[] | undefined;

/** Long options listed by the installed Git's `git merge -h`. */
function installedMergeLongOptionNames(): ReadonlySet<string> | undefined {
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync('git', ['merge', '-h'], {
      encoding: 'utf-8',
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      windowsHide: true,
    });
  } catch {
    return undefined;
  }
  if (result.error) return undefined;
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const names = new Set<string>();
  for (const match of output.matchAll(/^[ \t]+(?:-[A-Za-z0-9],?[ \t]+)?--(?:\[no-\])?([A-Za-z][A-Za-z0-9-]*)/gm)) {
    names.add(match[1]!);
  }
  return names.size > 0 ? names : undefined;
}

/**
 * Long options of the installed Git's merge. Options added in newer Git must
 * not make an abbreviation ambiguous for an older installed Git: `--com` is
 * `--commit` when the installed Git has no `--compact-summary`. Older help
 * also omits `--verify` while still accepting it.
 */
function mergeOptionDefinitions(): readonly MergeOptionDefinition[] {
  if (!installedMergeOptionDefinitions) {
    const names = installedMergeLongOptionNames();
    installedMergeOptionDefinitions = names
      ? MERGE_OPTION_DEFINITIONS.filter(option => option.name === 'verify' || names.has(option.name))
      : MERGE_OPTION_DEFINITIONS;
  }
  return installedMergeOptionDefinitions;
}

const MERGE_SHORT_OPTIONS: Readonly<Record<string, MergeOptionArgument>> = {
  n: 'none',
  e: 'none',
  v: 'none',
  q: 'none',
  s: 'required',
  X: 'required',
  m: 'required',
  F: 'required',
  S: 'optional',
};

interface ResolvedMergeOption {
  option: MergeOptionDefinition;
  negated: boolean;
}

/** Resolve a long option name the way parse-options does: exact, negation, then unique abbreviation. */
function resolveMergeLongOption(name: string): ResolvedMergeOption | undefined {
  const definitions = mergeOptionDefinitions();
  const exact = definitions.find(option => option.name === name);
  if (exact) return { option: exact, negated: false };
  const negatedName = name.startsWith('no-') ? name.slice(3) : undefined;
  if (negatedName) {
    const negatedExact = definitions.find(
      option => option.name === negatedName && option.negatable !== false,
    );
    if (negatedExact) return { option: negatedExact, negated: true };
  }
  const candidates: ResolvedMergeOption[] = [];
  for (const option of definitions) {
    if (option.name.startsWith(name)) candidates.push({ option, negated: false });
    if (negatedName && option.negatable !== false && option.name.startsWith(negatedName)) {
      candidates.push({ option, negated: true });
    }
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

interface MergeOptionValue {
  tokenIndex: number;
  prefix: string;
  text: string;
}

/**
 * Walk branch merge options with Git's option parsing, calling visit for each
 * option with its argument when one is present. Returns false when the options
 * cannot be interpreted the way Git does.
 */
export function parseMergeOptions(
  options: string[],
  visit: (name: string, negated: boolean, value: MergeOptionValue | undefined) => void,
): boolean {
  let index = 0;
  while (index < options.length) {
    const tokenIndex = index;
    const token = options[index]!;
    index += 1;
    if (token === '--') break;
    if (token.length <= 1 || !token.startsWith('-')) continue;
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const separator = body.indexOf('=');
      const name = separator < 0 ? body : body.slice(0, separator);
      if (!name) return false;
      const resolved = resolveMergeLongOption(name);
      if (!resolved) return false;
      const { option, negated } = resolved;
      const attached = separator >= 0;
      if (attached && option.argument === 'none') return false;
      if (negated && attached && option.argument === 'required') return false;
      let value: MergeOptionValue | undefined;
      if (attached) {
        value = { tokenIndex, prefix: token.slice(0, 2 + separator + 1), text: body.slice(separator + 1) };
      } else if (!negated && option.argument === 'required') {
        if (index >= options.length) return false;
        value = { tokenIndex: index, prefix: '', text: options[index]! };
        index += 1;
      }
      visit(option.name, negated, value);
      continue;
    }
    const shortOptions = token.slice(1);
    for (let position = 0; position < shortOptions.length; position += 1) {
      const name = shortOptions[position]!;
      const argument = MERGE_SHORT_OPTIONS[name];
      if (!argument) return false;
      let value: MergeOptionValue | undefined;
      if (argument === 'required' && position + 1 === shortOptions.length) {
        if (index >= options.length) return false;
        value = { tokenIndex: index, prefix: '', text: options[index]! };
        index += 1;
      } else if (argument !== 'none') {
        const rest = shortOptions.slice(position + 1);
        if (rest) value = { tokenIndex, prefix: token.slice(0, 2 + position), text: rest };
      }
      visit(name, false, value);
      // A required argument takes the rest of the token, and an optional
      // argument never takes the next token, so bundle parsing ends here.
      if (argument !== 'none') break;
    }
  }
  return true;
}

/**
 * Apply Git's option parsing to branch merge options and return whether
 * --verify-signatures is enabled, or undefined when the options cannot be
 * interpreted with certainty.
 */
export function mergeOptionsVerifySignatures(options: string[], initial: boolean): boolean | undefined {
  let verify = initial;
  const parsed = parseMergeOptions(options, (name, negated) => {
    if (name === 'verify-signatures') verify = !negated;
  });
  return parsed ? verify : undefined;
}

export function quoteGitCommandLineWord(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replace(/'/g, "'\\''")}'`;
}
