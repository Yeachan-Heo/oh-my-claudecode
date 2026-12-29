import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { text } from 'node:stream/consumers';
// @ts-expect-error the script module has no type declarations
import { destructiveCommandTargets } from '../../scripts/git-guardrails.mjs';
// @ts-expect-error the script module has no type declarations
import { carefulLabel } from '../../scripts/lib/session-guard.mjs';

// The guards read a command without running it, so their reading can differ from the one of bash. This test asks bash: each text holds one
// destructive command, bash runs the text with a stub in place of the program, and every text whose stub ran must be refused by the guard.
// The runner sets PATH to the stubs before it reads a text, so no real rm or git can start.

type Wrap = (command: string) => string;

const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

const SPELLINGS: Record<string, (words: string[]) => string> = {
  plain: (words) => words.join(' '),
  'single-quoted words': (words) => words.map(quoted).join(' '),
  'double-quoted words': (words) => words.map((word) => `"${word}"`).join(' '),
  'ANSI-C words': (words) => words.map((word) => `$'${word}'`).join(' '),
  'escaped letter': (words) => words.map((word) => `${word.slice(0, -1)}\\${word.slice(-1)}`).join(' '),
  'empty quotes in a word': (words) => words.map((word) => `${word.slice(0, 1)}''${word.slice(1)}`).join('\t'),
  'line continuation in a word': (words) => words.map((word) => `${word.slice(0, 1)}\\\n${word.slice(1)}`).join(' \\\n'),
  assignment: (words) => `V=1 W="a b" ${words.join(' ')}`,
  'leading redirection': (words) => `2>&1 >/dev/null ${words.join(' ')}`,
  'trailing redirection': (words) => `${words.join(' ')}>/dev/null 2>&1`,
  comment: (words) => `${words.join(' ')} # it's`,
  negation: (words) => `! ${words.join(' ')}`,
  time: (words) => `time ${words.join(' ')}`,
  command: (words) => `command ${words.join(' ')}`,
};

const WRAPS: Record<string, Wrap> = {
  'after ;': (c) => `: "it's"; ${c}`,
  'before ;': (c) => `${c}\n: 'a;b'`,
  'after &&': (c) => `true && ${c}`,
  'after ||': (c) => `false || ${c}`,
  'after a pipe': (c) => `echo a | ${c}`,
  background: (c) => `{ ${c}\n} & wait`,
  subshell: (c) => `(${c}\n)`,
  group: (c) => `{ ${c}\n}`,
  '$(...)': (c) => `: $(${c}\n)`,
  '"$(...)"': (c) => `: "$(${c}\n)"`,
  backticks: (c) => `: \`${c.replace(/[\\`$]/g, '\\$&')}\n\``,
  'process substitution': (c) => `: <(${c}\n)`,
  'assigned $(...)': (c) => `V=$(${c}\n)`,
  'array element': (c) => `a=(1 $(${c}\n))`,
  'array subscript': (c) => `a[$(${c}\n)]=1`,
  'parameter default': (c) => `: "\${UNSET:-$(${c}\n)}"`,
  'arithmetic expansion': (c) => `: $(( $(${c}\n) + 1 ))`,
  'arithmetic command': (c) => `(( $(${c}\n) + 1 ))`,
  '[[ ]]': (c) => `[[ -z $(${c}\n) ]]`,
  'redirection target': (c) => `: 2>"/dev/null$(${c}\n)"`,
  'here-string': (c) => `: <<<"$(${c}\n)"`,
  'here-document': (c) => `: <<E${c.length}\n$(${c}\n)\nE${c.length}`,
  'if condition': (c) => `if ${c}\nthen :; fi`,
  'if body': (c) => `if true; then ${c}\nfi`,
  'else body': (c) => `if false; then :; else ${c}\nfi`,
  'for list': (c) => `for i in $(${c}\n); do :; done`,
  'for body': (c) => `for i in 1; do ${c}\ndone`,
  'while condition': (c) => `while ${c}\ndo break; done`,
  'until condition': (c) => `until ${c}\ndo break; done`,
  'case word': (c) => `case $(${c}\n) in *) :;; esac`,
  'case body': (c) => `case a in (b) :;; a|c) ${c}\nesac`,
  'function f()': (c) => `f() { ${c}\n}; f`,
  'function keyword': (c) => `function f { ${c}\n}; f`,
  'trap EXIT': (c) => `trap ${quoted(c)} EXIT`,
  'trap -- on two signals': (c) => `trap -- ${quoted(c)} INT EXIT`,
  'builtin trap': (c) => `builtin trap ${quoted(c)} 0`,
  'trap with an encoded --': (c) => `trap $'\\x2d\\x2d' ${quoted(c)} EXIT`,
  'trap DEBUG': (c) => `trap ${quoted(c)} DEBUG; :`,
  eval: (c) => `eval ${quoted(c)}`,
};

// The careful mode does not read a command run by eval (docs/HOOKS.md, limits of the session guard). It asks about any [[ ]], (( )), array subscript and
// ANSI-C command word, whatever they hold, so for these forms this test shows only that the call is not let through.
const { eval: _eval, ...WRAPS_WITHOUT_EVAL } = WRAPS;

// Every spelling in every wrap, and every wrap in every wrap.
function commandsOf(words: string[], wraps: Record<string, Wrap>): string[] {
  const all = Object.values(wraps);
  const spelled = Object.values(SPELLINGS).map((spell) => spell(words));
  const nested = all.map((wrap) => wrap(words.join(' ')));
  return [...new Set([...spelled, ...[...spelled, ...nested].flatMap((command) => all.map((wrap) => wrap(command)))])];
}

// Reads the texts from stdin, each ended by a NUL, and runs each in a subshell. A stub writes the number of its text to descriptor 9.
const RUNNER = `
PATH=$STUBS
exec 9>&1
export CASE=0
while IFS= read -r -d '' text; do
  ( eval "$text" ) </dev/null >/dev/null 2>&1
  CASE=$((CASE + 1))
done
`;

let root = '';
let stubs = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'guard-bash-differential-'));
  stubs = join(root, 'bin');
  mkdirSync(stubs);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// The texts that make bash start `words`.
async function runByBash(words: string[], commands: string[]): Promise<string[]> {
  const stub = join(stubs, words[0]);
  writeFileSync(stub, `#!/bin/sh\n[ "$*" = "${words.slice(1).join(' ')}" ] && echo "$CASE" >&9\nexit 0\n`);
  chmodSync(stub, 0o755);
  const bash = spawn('bash', ['--norc', '--noprofile', '-c', RUNNER], {
    cwd: root,
    env: { PATH: process.env.PATH, STUBS: stubs, HOME: root },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(bash, 'close');
  bash.stdin.end(commands.map((command) => `${command}\0`).join(''));
  const started = await text(bash.stdout);
  expect(await closed).toEqual([0, null]);
  return [...new Set(started.split('\n').filter(Boolean))].map((index) => commands[Number(index)]);
}

describe.skipIf(process.platform === 'win32')('the guards refuse a destructive command in every form that bash runs', () => {
  it.concurrent.each([
    { guard: 'git guardrails', words: ['git', 'reset', '--hard'], wraps: WRAPS, refuses: (command: string) => destructiveCommandTargets(command, root).length > 0 },
    { guard: 'careful mode', words: ['rm', '-rf', 'build'], wraps: WRAPS_WITHOUT_EVAL, refuses: (command: string) => carefulLabel(command) !== null },
  ])('$guard', async ({ words, wraps, refuses }) => {
    const commands = commandsOf(words, wraps);
    const ran = await runByBash(words, commands);
    // Every form must start the program on its own and most pairs must too, so a form that bash rejects does not pass as "nothing missed".
    const forms = { ...SPELLINGS, ...Object.fromEntries(Object.entries(wraps).map(([name, wrap]) => [name, (plain: string[]) => wrap(plain.join(' '))])) };
    expect(Object.keys(forms).filter((name) => !ran.includes(forms[name](words)))).toEqual([]);
    expect(ran.length).toBeGreaterThan(commands.length * 0.9);
    expect(ran.filter((command) => !refuses(command))).toEqual([]);
  }, 120_000);
});
