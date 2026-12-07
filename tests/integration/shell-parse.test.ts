/**
 * Tests of scripts/lib/shell-parse.mjs, the tokenizers that the shell checks and the shell guards share.
 *
 * The corpus (tests/fixtures/shell-guards/corpus.json) is the reference: every case is split by the parser and
 * the split is compared with the one recorded for it, and the number of cases whose split differs from the
 * expected subcommands is compared with the counts recorded in the corpus meta. The subcommand views come from
 * shell-views.ts, the views shell-guards-corpus.test.ts uses too, so both tests read the corpus the same way.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tokenizeBash, tokenizePowerShell, walkBashParts, wordValue } from '../../scripts/lib/shell-parse.mjs';
import { bashSubcommands, psSegmentSubcommands, sameSubcommands } from './shell-views.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const parserSource = readFileSync(join(ROOT, 'scripts', 'lib', 'shell-parse.mjs'), 'utf8');
// The Bash view runs on the tokenizer and the word reader of the parser itself.
const bashLexer = { tokenizeBash, wordValue };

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

function splitOf(c: CorpusCase): string[][] {
  return c.shell === 'powershell' ? psSegmentSubcommands(tokenizePowerShell(c.command)) : bashSubcommands(bashLexer, c.command);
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
    const subs = (src: string) => bashSubcommands(bashLexer, src);
    expect(subs('a | b |& c ; d && e || f & g')).toEqual([['a'], ['b'], ['c'], ['d'], ['e'], ['f'], ['g']]);
    expect(subs('echo "a;b" && ls')).toEqual([['echo', 'a;b'], ['ls']]);
    expect(subs('ls # a ; b')).toEqual([['ls']]);
  });

  it('records a command substitution as its own subcommand after the word that holds it', () => {
    const src = 'echo $(ls -l)';
    expect(bashSubcommands(bashLexer, src)).toEqual([['echo', '$(ls -l)'], ['ls', '-l']]);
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

  it('splits PowerShell at the separators outside its quotes', () => {
    expect(psSegmentSubcommands(tokenizePowerShell("ssh h 'a;b'; ls"))).toEqual([['ssh', 'h', 'a;b'], ['ls']]);
  });
});
