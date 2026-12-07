/**
 * Tests of scripts/lib/shell-parse.mjs, the tokenizers that the shell checks and the shell guards share.
 *
 * The corpus (tests/fixtures/shell-guards/corpus.json) is the reference: every case is split by the parser and
 * the split is compared with the one recorded for it, and the number of cases whose split differs from the
 * expected subcommands is compared with the counts recorded in the corpus meta. The subcommand views below
 * repeat the ones of shell-guards-corpus.test.ts, which keeps its own copy, so this file reads the parser
 * directly.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tokenizeBash, tokenizePowerShell, walkBashParts, wordValue } from '../../scripts/lib/shell-parse.mjs';
import type { PowerShellSegment, Part, Token } from '../../scripts/lib/shell-parse.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const parserSource = readFileSync(join(ROOT, 'scripts', 'lib', 'shell-parse.mjs'), 'utf8');

type CorpusCase = {
  id: string;
  shell: 'bash' | 'powershell';
  command: string;
  expectedSubcommands: string[][];
  splits: { shellChecks: string[][] | null };
};

const corpus: { meta: { splitDivergence: { shellChecks: { bash: number; powershell: number } } }; cases: CorpusCase[] } = JSON.parse(
  readFileSync(join(ROOT, 'tests', 'fixtures', 'shell-guards', 'corpus.json'), 'utf8'),
);

// Subcommand view of a Bash token list: the operators are the boundaries, redirections and comments carry no
// subcommand, a word is its value as written in the source, and the command and backtick substitutions inside a
// word are recorded after the subcommand that holds them.
function bashSubcommands(source: string, tokens: Token[]): string[][] {
  const subs: string[][] = [];
  let current: string[] = [];
  let pending: string[][] = [];
  const nested = (parts: Part[]): void => {
    for (const p of parts) {
      if ('tokens' in p) pending.push(...bashSubcommands(p.kind === 'backtick' ? p.text.replace(/\\([`\\$])/g, '$1') : source, p.tokens));
      if ('parts' in p && p.parts) nested(p.parts);
    }
  };
  for (const token of tokens) {
    if (token.type === 'word') {
      current.push(wordValue(token, source));
      nested(token.parts);
    } else if (token.type === 'op') {
      if (current.length) subs.push(current);
      subs.push(...pending);
      current = [];
      pending = [];
    }
  }
  if (current.length) subs.push(current);
  subs.push(...pending);
  return subs;
}

// Subcommand view of the PowerShell segments: code is split at ; | ( ) and line breaks, a quoted string or a
// here-string is one word of the subcommand it sits in (its quotes removed), and a comment carries nothing.
function psSubcommands(segments: PowerShellSegment[]): string[][] {
  const subs: string[][] = [];
  let current: string[] = [];
  for (const segment of segments) {
    if (segment.kind === 'code') {
      const pieces: string[] = segment.text.split(/[;|()\n]+/);
      pieces.forEach((piece, index) => {
        for (const word of piece.trim().split(/\s+/)) if (word) current.push(word);
        if (index < pieces.length - 1 && current.length) {
          subs.push(current);
          current = [];
        }
      });
    } else if (segment.kind === 'single' || segment.kind === 'double') {
      current.push(segment.text.slice(1, -1));
    } else if (segment.kind === 'here-single' || segment.kind === 'here-double') {
      current.push(segment.text.slice(2, -2));
    }
  }
  if (current.length) subs.push(current);
  return subs;
}

// Comparison view: trimmed words, empty words and empty subcommands dropped.
function normalized(subcommands: string[][] | null): string[][] {
  return (subcommands ?? [])
    .map((words) => words.map((word) => String(word).trim()).filter((word) => word.length > 0))
    .filter((words) => words.length > 0);
}

function sameSubcommands(a: string[][] | null, b: string[][] | null): boolean {
  return JSON.stringify(normalized(a)) === JSON.stringify(normalized(b));
}

function splitOf(c: CorpusCase): string[][] {
  return c.shell === 'powershell'
    ? psSubcommands(tokenizePowerShell(c.command))
    : bashSubcommands(c.command, tokenizeBash(c.command).tokens);
}

describe('shell-parse.mjs', () => {
  it('has no imports and no require, so a hook module, a CommonJS file and a TypeScript file can all load it', () => {
    expect(parserSource).not.toMatch(/^\s*import\b/m);
    expect(parserSource).not.toMatch(/\bimport\s*\(/);
    expect(parserSource).not.toMatch(/\brequire\s*\(/);
    expect(parserSource).not.toMatch(/\bfrom\s+['"]/);
  });

  it.each(corpus.cases.map((c) => [c.id, c] as const))('%s: the split is the one recorded in the corpus', (_id, c) => {
    expect(splitOf(c), `${c.id} split`).toEqual(c.splits.shellChecks);
  });

  it('differs from the expected subcommands in exactly the cases the corpus meta records', () => {
    const differing = { bash: 0, powershell: 0 };
    for (const c of corpus.cases) {
      if (!sameSubcommands(splitOf(c), c.expectedSubcommands)) differing[c.shell === 'powershell' ? 'powershell' : 'bash'] += 1;
    }
    expect(differing).toEqual(corpus.meta.splitDivergence.shellChecks);
  });

  it('splits Bash at the operators and keeps a quoted string in one word', () => {
    const subs = (src: string) => bashSubcommands(src, tokenizeBash(src).tokens);
    expect(subs('a | b |& c ; d && e || f & g')).toEqual([['a'], ['b'], ['c'], ['d'], ['e'], ['f'], ['g']]);
    expect(subs('echo "a;b" && ls')).toEqual([['echo', 'a;b'], ['ls']]);
    expect(subs('ls # a ; b')).toEqual([['ls']]);
  });

  it('records a command substitution as its own subcommand after the word that holds it', () => {
    const src = 'echo $(ls -l)';
    expect(bashSubcommands(src, tokenizeBash(src).tokens)).toEqual([['echo', '$(ls -l)'], ['ls', '-l']]);
  });

  it('walks the parts of a word depth first, the parts of a substitution included', () => {
    const kinds: string[] = [];
    walkBashParts(tokenizeBash('echo "a$(b)"').tokens, (part) => {
      kinds.push(part.kind);
    });
    expect(kinds).toEqual(['lit', 'double', 'lit', 'cmdsub', 'lit']);
  });

  it('reads a here-document body up to its closing line', () => {
    const t = tokenizeBash('cat <<EOF\nhi\nEOF');
    expect(t.heredocs).toHaveLength(1);
    expect(t.heredocs[0]).toMatchObject({ delimiter: 'EOF', terminated: true, quoted: false, body: 'hi\n' });
    expect(t.errors).toEqual([]);
  });

  it('reports an unterminated quote and ends the word at the end of the text', () => {
    expect(tokenizeBash('echo "x').errors).toEqual([{ kind: 'unterminated', what: '"', start: 5 }]);
  });

  it('reads the expansions of an arithmetic expansion, a group and a backtick text into their parts', () => {
    const word = (src: string) => tokenizeBash(src).tokens[1].parts[0];
    expect(word('echo $((1 + $(a)))')).toMatchObject({ kind: 'arith', parts: [{ kind: 'cmdsub' }] });
    expect(word('echo $[$(a)]')).toMatchObject({ kind: 'arith', parts: [{ kind: 'cmdsub' }] });
    expect(tokenizeBash('(( $(a) ))').tokens[0].parts[0]).toMatchObject({ kind: 'arith', parts: [{ kind: 'cmdsub' }] });
    expect(tokenizeBash('x=($(a))').tokens[0].parts[1]).toMatchObject({ kind: 'group', closed: true, parts: [{ kind: 'cmdsub' }] });
    const back = tokenizeBash('echo `cat <<EOF\nhi\nEOF\n`').tokens[1].parts[0];
    expect(back).toMatchObject({ kind: 'backtick' });
    expect(back.heredocs).toHaveLength(1);
  });

  it('keeps the quotes of an array assignment inside its group once, and an unclosed group has no parts', () => {
    const group = tokenizeBash("x=(\"a\" 'b' $(c))").tokens[0].parts[1];
    expect(group.parts.map((p: Part) => p.kind)).toEqual(['double', 'single', 'cmdsub']);
    expect(tokenizeBash('x=(a').tokens[0].parts[1]).not.toHaveProperty('parts');
  });

  it('reads the quotes of ${...} as data in a here-document body and as quotes elsewhere', () => {
    const inBody = tokenizeBash("cat <<EOF\n${x:-it's $(git push)}\nEOF").heredocs[0].parts;
    expect(inBody.some((p: Part) => p.kind === 'param')).toBe(true);
    const param = inBody.find((p: Part) => p.kind === 'param');
    expect(param.parts.map((p: Part) => p.kind)).toContain('cmdsub');
    const bare = tokenizeBash("echo ${x:-'$(git push)'}").tokens[1].parts[0];
    expect(bare.parts.map((p: Part) => p.kind)).toEqual(['lit', 'single']);
  });

  it('ends $[...] at the bracket that is not inside a quote or a substitution', () => {
    const t = tokenizeBash('echo $[ "]" $(echo ]) ] tail');
    const arith = t.tokens[1].parts[0];
    expect(arith).toMatchObject({ kind: 'arith', closed: true });
    expect(arith.text).toBe(' "]" $(echo ]) ');
    expect(t.errors).toEqual([]);
  });

  it('takes a nest of substitutions past the tokenizer limit as too-deep', () => {
    const deep = tokenizeBash(`echo ${'$('.repeat(65)}x${')'.repeat(65)}`);
    expect(deep.errors.some((e: { kind: string }) => e.kind === 'too-deep')).toBe(true);
  });

  it('reads a process substitution inside an array assignment or an extglob group as a part of the group', () => {
    const group = tokenizeBash('x=(<(git push origin main))').tokens[0].parts[1];
    expect(group).toMatchObject({ kind: 'group', closed: true });
    expect(group.parts).toMatchObject([{ kind: 'procsub', op: '<(', closed: true }]);
    expect(group.parts[0].tokens.filter((t: Token) => t.type === 'word')).toHaveLength(4);
    const ext = tokenizeBash('echo @(>(git push))').tokens[1].parts[1];
    expect(ext).toMatchObject({ kind: 'group', closed: true, parts: [{ kind: 'procsub', op: '>(' }] });
    // A '<(' glued to a word inside a group is a substitution too: the group reads it wherever it stands, as the top level does.
    const glued = tokenizeBash('x=(a<(b))').tokens[0].parts[1];
    expect(glued.parts.map((p: Part) => p.kind)).toEqual(['lit', 'procsub']);
    expect(glued.parts[1]).toMatchObject({ kind: 'procsub', op: '<(', closed: true });
    const assigned = tokenizeBash('x=(k=<(b))').tokens[0].parts[1];
    expect(assigned.parts.map((p: Part) => p.kind)).toEqual(['lit', 'procsub']);
  });

  it('splits PowerShell at the separators outside its quotes', () => {
    expect(psSubcommands(tokenizePowerShell("ssh h 'a;b'; ls"))).toEqual([['ssh', 'h', 'a;b'], ['ls']]);
  });
});
