// Command families of the omc session discover command. A family is the first word of a simple shell command after its environment
// assignments and the wrappers of DEV_WRAPPERS (scripts/lib/shell-wrappers.mjs); for git, npm, pnpm, cargo, go and docker it is the
// first word with the subcommand after it. Commands joined by ;, &&, || or a pipe give one family per segment. Only the family is
// kept: the arguments of a command never leave this module.

import { tokenizeBash, wordValue } from '../../../scripts/lib/shell-parse.mjs';
import { DEV_WRAPPERS, wrapperTakesValue } from '../../../scripts/lib/shell-wrappers.mjs';

export const UNPARSED_FAMILY = 'unparsed';
export const ASSIGNMENT_FAMILY = '(assignment)';

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SEPARATORS: ReadonlySet<string> = new Set([';', ';;', ';&', ';;&', '&&', '||', '|', '|&', '&', '(', ')', '\n']);
const SUBCOMMAND_TOOLS: ReadonlySet<string> = new Set(['git', 'npm', 'pnpm', 'cargo', 'go', 'docker']);
// Options that take a value before the subcommand, such as git -C DIR or docker --context NAME.
const VALUE_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  git: ['-C', '-c', '--git-dir', '--work-tree', '--namespace'],
  docker: ['-H', '--host', '--context', '--config', '-c', '-l', '--log-level'],
  pnpm: ['-C', '--dir', '-F', '--filter'],
};

const baseName = (word: string): string => word.replace(/\/+$/, '').split('/').pop() ?? word;

// The words of a simple command without its leading assignments and wrappers; empty when nothing runs.
function commandWords(words: string[]): string[] {
  let at = 0;
  for (;;) {
    while (at < words.length && ASSIGNMENT.test(words[at])) at += 1;
    if (at >= words.length) return [];
    const spec = Object.hasOwn(DEV_WRAPPERS, baseName(words[at])) ? DEV_WRAPPERS[baseName(words[at])] : null;
    if (!spec) return words.slice(at);
    at += 1;
    while (at < words.length && words[at].startsWith('-')) {
      const option = words[at];
      at += 1;
      if (option === '--') break;
      if (wrapperTakesValue(spec.val, option)) at += 1;
    }
    at += spec.skip ?? 0;
  }
}

function familyOf(words: string[]): string {
  const name = baseName(words[0]);
  if (!SUBCOMMAND_TOOLS.has(name)) return name;
  const values = VALUE_OPTIONS[name] ?? [];
  for (let i = 1; i < words.length; i += 1) {
    if (values.includes(words[i])) {
      i += 1;
      continue;
    }
    if (words[i].startsWith('-')) continue;
    return `${name} ${words[i]}`;
  }
  return name;
}

// One family per simple command of a Bash text, in order. A text the tokenizer cannot read gives the unparsed family.
export function commandFamilies(command: string): string[] {
  const parsed = tokenizeBash(command);
  if (parsed.errors.length > 0) return [UNPARSED_FAMILY];
  const segments: string[][] = [[]];
  for (const token of parsed.tokens) {
    if (token.type === 'op' && SEPARATORS.has(token.value)) {
      segments.push([]);
    } else if (token.type === 'word') {
      segments[segments.length - 1].push(wordValue(token, command));
    }
  }
  const families: string[] = [];
  for (const words of segments) {
    if (words.length === 0) continue;
    const simple = commandWords(words);
    families.push(simple.length === 0 ? ASSIGNMENT_FAMILY : familyOf(simple));
  }
  return families;
}
