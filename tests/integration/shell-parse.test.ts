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
import type { Part, Token } from '../../scripts/lib/shell-parse.mjs';
import { bashSubcommands, psSegmentSubcommands, sameSubcommands } from './shell-views.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const parserSource = readFileSync(join(ROOT, 'scripts', 'lib', 'shell-parse.mjs'), 'utf8');
// The Bash view runs on the tokenizer and the word reader of the parser itself.
const bashLexer = { tokenizeBash, wordValue };

// The assertions on parts name the expressions, so the literal text between them (spaces, names, '=') is not compared.
const exprs = (parts: Part[] = []): Part[] => parts.filter((p) => p.kind !== 'lit');
const withoutLit = (node: Part) => ({ ...node, parts: exprs(node.parts) });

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

  it('reads the delimiter of a here-document with ANSI-C escapes as bash does, and refuses an escape it does not decode', () => {
    expect(tokenizeBash("cat <<$'E\\x4fF'\nhi\nEOF\n").heredocs[0]).toMatchObject({ delimiter: 'EOF', terminated: true, quoted: true });
    expect(tokenizeBash("cat <<$'E\\x4fF'\nhi\nEOF\n").errors).toEqual([]);
    expect(tokenizeBash("cat <<$'EOF'\nhi\nEOF\n").heredocs[0]).toMatchObject({ delimiter: 'EOF', terminated: true });
    expect(tokenizeBash("cat <<$'E\\q'\nhi\nE\\q\n").errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 6 });
    expect(tokenizeBash("cat <<$'E\\0F'\nhi\n").errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 6 });
  });

  it('joins a backslash-newline into the closing line of an unquoted here-document as bash does, and marks a disagreement ambiguous', () => {
    expect(tokenizeBash('cat <<EOF\na\\\nb\nEOF\n').errors).toEqual([]);
    expect(tokenizeBash('cat <<EOF\na\\\nb\nEOF\n').heredocs[0]).toMatchObject({ terminated: true, body: 'a\\\nb\n' });
    expect(tokenizeBash('cat <<EOF\nab\\\\\nEOF\n').errors).toEqual([]);
    expect(tokenizeBash("cat <<'EOF'\nab\\\nEOF\n").errors).toEqual([]);
    expect(tokenizeBash("cat <<'EOF'\nab\\\nEOF\n").heredocs[0]).toMatchObject({ terminated: true, body: 'ab\\\n' });
    // 'EO\' and 'F' join into EOF, which bash reads as the closing line; this lexer reads on to the end of the text.
    expect(tokenizeBash('cat <<EOF\nEO\\\nF\nhi\n').errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 4 });
    // 'ab\' and the closing line: bash joins them into abEOF and reads on, this lexer closes at the raw line.
    expect(tokenizeBash('cat <<EOF\nab\\\nEOF\necho done\n').errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 4 });
    // A delimiter with a backslash-newline is ambiguous, whatever its body holds: bash joins it, and the quoting it gets is not decided here.
    expect(tokenizeBash("cat <<EO\\\nF\ndon't\n$(git push origin main)\nEOF\n").errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 6 });
    // Inside $( ) 'EO\' and 'F)' join into 'EOF)' for bash, which closes the $( ) there. This lexer reads the raw 'F)' (no closing line) and the joined 'EOF)' (a closing line): the readings differ, so the text is ambiguous.
    expect(tokenizeBash('x=$(cat <<EOF\nEO\\\nF)\necho done\n').heredocs[0]).toMatchObject({ terminated: false });
    expect(tokenizeBash('x=$(cat <<EOF\nEO\\\nF)\necho done\n').errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 8 });
    // 'ab\' and 'EOF)': bash joins them into 'abEOF)', which is no closing line, so the body runs on. This lexer closes at the raw 'EOF)' line, and the readings differ: ambiguous.
    expect(tokenizeBash('x=$(cat <<EOF\nab\\\nEOF)\necho done\n').heredocs[0]).toMatchObject({ terminated: true, body: 'ab\\\n' });
    expect(tokenizeBash('x=$(cat <<EOF\nab\\\nEOF)\necho done\n').errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 8 });
  });

  it('marks a here-document delimiter with a backslash-newline ambiguous wherever it stands', () => {
    // The operator <<- and the quotes around the word do not change the rule: the word holds the backslash-newline.
    expect(tokenizeBash('cat <<-EO\\\nF\nhi\n').errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 7 });
    expect(tokenizeBash("cat <<'EO\\\nF'\nhi\n").errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 6 });
    expect(tokenizeBash('cat <<"EO\\\nF"\nhi\n').errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 6 });
    // Inside $( ), and in a backtick text (the error reaches the parent with its kind and what), the same word is refused.
    expect(tokenizeBash('x=$(cat <<EO\\\nF\nhi\n)').errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 10 });
    expect(tokenizeBash('echo `cat <<EO\\\nF\nhi\n`').errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: '<<' }));
    // In the body of an unquoted here-document, the $( ) of the body is read by the same lexer.
    expect(tokenizeBash('cat <<EOF\nx $(cat <<EO\\\nF)\nEOF\n').errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: '<<' }));
  });

  it('marks a redirection operator that a backslash-newline splits ambiguous, since bash reads the joined operator', () => {
    // '<' and '<' with a backslash-newline between them are '<<' for bash, a here-document this lexer does not read.
    expect(tokenizeBash('cat <\\\n<EOF\nhi\nEOF\n').errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 4 });
    expect(tokenizeBash('cat <\\\n<<EOF\nhi\nEOF\n').errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 4 });
    // '<<' and '-' are '<<-' for bash; '<' and '(' are a process substitution.
    expect(tokenizeBash('cat <<\\\n-EOF\nhi\nEOF\n').errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 4 });
    expect(tokenizeBash('cat <\\\n(echo a)\n').errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 4 });
    // '>' and '|' are the clobber '>|' for bash.
    expect(tokenizeBash('echo x >\\\n|/dev/sda\n').errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 7 });
    // A join before a redirection operator, after it, or before '|' leaves the operator as it is: no split, no error.
    expect(tokenizeBash('echo a \\\n> f\n').errors).toEqual([]);
    expect(tokenizeBash('echo a >\\\nf\n').errors).toEqual([]);
    expect(tokenizeBash('a \\\n| b\n').errors).toEqual([]);
    // A join that leaves the operator as it is ('<' then a word) is no split.
    expect(tokenizeBash('cat <\\\nfile\n').errors).toEqual([]);
    // A backslash-newline between '<<' and its delimiter starts the delimiter word, which holds it: the delimiter rule marks it at the word.
    expect(tokenizeBash('cat <<\\\n EOF\nhi\nEOF\n').errors).toContainEqual({ kind: 'ambiguous', what: '<<', start: 6 });
  });

  it('reads an ordinary here-document closed by EOF) inside $( ) without an error, with or without a tab before the closing line', () => {
    // The closing line 'EOF)' ends the body, and the ')' after the delimiter closes the $( ): nothing is ambiguous.
    expect(tokenizeBash('x=$(cat <<EOF\nhi\nEOF)\n').errors).toEqual([]);
    expect(tokenizeBash('x=$(cat <<EOF\nhi\nEOF)\n').heredocs[0]).toMatchObject({ terminated: true, body: 'hi\n' });
    expect(tokenizeBash('x=$(cat <<EOF\nEOF)\n').errors).toEqual([]);
    expect(tokenizeBash('x=$(cat <<EOF\nEOF)\n').heredocs[0]).toMatchObject({ terminated: true, body: '' });
    expect(tokenizeBash('x=$(cat <<-EOF\n\thi\n\tEOF)\n').errors).toEqual([]);
    expect(tokenizeBash('x=$(cat <<-EOF\n\thi\n\tEOF)\n').heredocs[0]).toMatchObject({ terminated: true, body: '\thi\n' });
  });

  it('gives a here-document opened in a substitution its own queue: a newline inside the substitution reads no outer body', () => {
    // Bash reads the body of the outer here-document after the line that ends the command, not after the newline inside $( ).
    const src = "cat <<A\nit's\nA\ncat <<EOF $(echo a\ngit push origin main)\nx\nEOF\n";
    const t = tokenizeBash(src);
    expect(t.errors).toEqual([]);
    expect(t.heredocs.find((h) => h.delimiter === 'EOF')).toMatchObject({ terminated: true, body: 'x\n' });
    const subs: Part[] = [];
    walkBashParts(t.tokens, (part) => {
      if (part.kind === 'cmdsub') subs.push(part);
    });
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({ closed: true });
    expect(subs[0].tokens?.some((tok) => tok.type === 'word' && wordValue(tok, src) === 'git')).toBe(true);
    // A here-document that the substitution opens and never reads is unterminated, not left for the text after it. The body after the
    // outer newline is closed by EOF: the old reading gave it terminated: true, body 'foo\n', and the fix gives no body here.
    // The body is unread: the lines after the substitution are read as outer commands, so the guards refuse the text.
    const open = tokenizeBash('x=$(cat <<EOF)\nfoo\nEOF\n');
    expect(open.errors).toEqual([]);
    expect(open.heredocs).toHaveLength(1);
    expect(open.heredocs[0]).toMatchObject({ delimiter: 'EOF', terminated: false, nested: true, unread: true, body: '' });
  });

  it('reports an unterminated quote and ends the word at the end of the text', () => {
    expect(tokenizeBash('echo "x').errors).toEqual([{ kind: 'unterminated', what: '"', start: 5 }]);
  });

  it('reads the expansions of an arithmetic expansion, a group and a backtick text into their parts', () => {
    const word = (src: string) => tokenizeBash(src).tokens[1].parts[0];
    expect(withoutLit(word('echo $((1 + $(a)))'))).toMatchObject({ kind: 'arith', parts: [{ kind: 'cmdsub' }] });
    expect(withoutLit(word('echo $[$(a)]'))).toMatchObject({ kind: 'arith', parts: [{ kind: 'cmdsub' }] });
    expect(withoutLit(tokenizeBash('(( $(a) ))').tokens[0].parts[0])).toMatchObject({ kind: 'arith', parts: [{ kind: 'cmdsub' }] });
    expect(withoutLit(tokenizeBash('x=($(a))').tokens[0].parts[1])).toMatchObject({ kind: 'group', closed: true, parts: [{ kind: 'cmdsub' }] });
    const back = tokenizeBash('echo `cat <<EOF\nhi\nEOF\n`').tokens[1].parts[0];
    expect(back).toMatchObject({ kind: 'backtick' });
    expect(back.heredocs).toHaveLength(1);
  });

  it('keeps the quotes of an array assignment inside its group once, and an unclosed group keeps the parts read before the end', () => {
    const group = tokenizeBash("x=(\"a\" 'b' $(c))").tokens[0].parts[1];
    expect(exprs(group.parts).map((p: Part) => p.kind)).toEqual(['double', 'single', 'cmdsub']);
    const open = tokenizeBash('x=(a $(git push)').tokens[0].parts[1];
    expect(open).toMatchObject({ kind: 'group', closed: false });
    expect(exprs(open.parts).map((p: Part) => p.kind)).toEqual(['cmdsub']);
  });

  it('reads the quotes of ${...} as data in a here-document body and as quotes elsewhere', () => {
    const inBody = tokenizeBash("cat <<EOF\n${x:-it's $(git push)}\nEOF").heredocs[0].parts;
    expect(inBody.some((p: Part) => p.kind === 'param')).toBe(true);
    const param = inBody.find((p: Part) => p.kind === 'param');
    expect(exprs(param.parts).map((p: Part) => p.kind)).toContain('cmdsub');
    const bare = tokenizeBash("echo ${x:-'$(git push)'}").tokens[1].parts[0];
    expect(exprs(bare.parts).map((p: Part) => p.kind)).toEqual(['single']);
  });

  it("reads $'...' inside ${...} as ANSI-C, in double quotes and in a here-document body", () => {
    const quoted = tokenizeBash('echo "${l%$\'\\r\'}"').tokens[1].parts[0];
    expect(quoted).toMatchObject({ kind: 'double' });
    expect(withoutLit(exprs(quoted.parts)[0])).toMatchObject({ kind: 'param', parts: [{ kind: 'ansi', text: '\\r', closed: true }] });
    const body = tokenizeBash("cat <<EOF\n${l%$'\\r'}\nEOF").heredocs[0].parts;
    expect(withoutLit(exprs(body)[0])).toMatchObject({ kind: 'param', parts: [{ kind: 'ansi', text: '\\r', closed: true }] });
  });

  it('ends $[...] at the bracket that is not inside a quote or a substitution', () => {
    const t = tokenizeBash('echo $[ "]" $(echo ]) ] tail');
    const arith = t.tokens[1].parts[0];
    expect(arith).toMatchObject({ kind: 'arith', closed: true });
    expect(arith.text).toBe(' "]" $(echo ]) ');
    expect(t.errors).toEqual([]);
  });

  it("reads a substitution between two apostrophes in $[...], $((...)) and ((...)) as a part, since a quote is data there", () => {
    const first = (src: string, index: number) => tokenizeBash(src).tokens[index].parts[0];
    expect(withoutLit(first("echo $[ '$(git push origin main)' ]", 1))).toMatchObject({ kind: 'arith', closed: true, parts: [{ kind: 'cmdsub' }] });
    expect(withoutLit(first("echo $(( '$(git push origin main)' ))", 1))).toMatchObject({ kind: 'arith', parts: [{ kind: 'cmdsub' }] });
    expect(withoutLit(first("(( '$(git push origin main)' ))", 0))).toMatchObject({ kind: 'arith', parts: [{ kind: 'cmdsub' }] });
  });

  it('ends $((...)) and (( )) with the two readings of $[...]: a scan cut before its end, or readings that differ, is ambiguous', () => {
    const ambiguous = (src: string, what: string, start: number) =>
      expect(tokenizeBash(src).errors).toContainEqual({ kind: 'ambiguous', what, start });
    ambiguous("(( ')' ))", '((', 0);
    ambiguous("$(( ')' ))", '$((', 0);
    // The scan reaches its limit (2000 characters) before the expression ends: the text is ambiguous, not two subshells.
    const long = ' '.repeat(2100);
    ambiguous(`echo $(( '$(git push origin main)' ${long}))`, '$((', 5);
    ambiguous(`(( '$(git push origin main)' ${long}))`, '((', 0);
    // Double quotes are read the same way in both readings: the ')' inside them is text, and the expression ends at the last '))'.
    const quoted = tokenizeBash("echo $(( \"a))b '$(git push origin main)' c\" ))");
    expect(quoted.errors).toEqual([]);
    expect(quoted.tokens[1].parts[0]).toMatchObject({ kind: 'arith', closed: true });
  });

  it('reads a $[...] probe without a trace: its here-documents and errors are dropped', () => {
    const probed = tokenizeBash('echo $[ $(cat <<EOF\nx\nEOF\n) ]');
    expect(probed.heredocs).toHaveLength(1);
    expect(probed.heredocs[0]).toMatchObject({ delimiter: 'EOF', terminated: true });
    expect(probed.errors).toEqual([]);
    expect(tokenizeBash("cat <<EOF\ndon't\nEOF\necho $[ ']' ]").errors).toContainEqual({ kind: 'ambiguous', what: '$[', start: 25 });
  });

  it('refuses a backslash-newline inside the opener of $[, $(( or (( as ambiguous, since bash joins it and this lexer does not', () => {
    expect(tokenizeBash('echo $\\\n[ 1 ]').errors).toContainEqual({ kind: 'ambiguous', what: '$[', start: 5 });
    expect(tokenizeBash('echo $\\\n(( 1 ))').errors).toContainEqual({ kind: 'ambiguous', what: '$((', start: 5 });
    expect(tokenizeBash('(\\\n( 1 ))').errors).toContainEqual({ kind: 'ambiguous', what: '((', start: 0 });
  });

  it('refuses a backslash-newline in the text read for the end of $(( or (( as ambiguous: bash joins it into the end, this lexer does not', () => {
    // Between the two ')' that close the expression the apostrophe as data and the apostrophe as a quote both end at the backslash, so there is
    // no end and the lexer falls back to a subshell. bash joins the backslash-newline, ends the expression at '))' and runs the substitution after the quote.
    expect(tokenizeBash("echo $(( '$(git push origin main)' )\\\n)").errors).toContainEqual({ kind: 'ambiguous', what: '$((', start: 5 });
    expect(tokenizeBash("(( '$(git push origin main)' )\\\n)").errors).toContainEqual({ kind: 'ambiguous', what: '((', start: 0 });
    // Inside the expression the same rule refuses it (a cost: bash runs nothing here). A backslash-newline after the expression is not in its text.
    expect(tokenizeBash('echo $((1+\\\n2))').errors).toContainEqual({ kind: 'ambiguous', what: '$((', start: 5 });
    expect(tokenizeBash('echo $((1+2)) \\\n ls').errors).toEqual([]);
    expect(tokenizeBash('((i++)); echo $((1+2))').errors).toEqual([]);
    // $[...] has no such check: its end is one ']' that a backslash-newline cannot split.
    expect(tokenizeBash('echo $[1\\\n+2]').errors).toEqual([]);
  });

  it("refuses a $'...' inside ${...} or $[...] in double quotes or a here-document body (a $[...] anywhere) whose text holds structure, and reads the rest as ANSI-C", () => {
    // The apostrophe may be data there: the substitution in the text may run, and the end of the construct may differ with it.
    expect(tokenizeBash("cat <<EOF\n${x:-$'$(git push origin main)'}\nEOF").errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: "$'" }));
    expect(tokenizeBash('echo "${x:-$\'$(git push origin main)\'}"').errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: "$'" }));
    expect(tokenizeBash("cat <<EOF\n${x:-$'`git push origin main`'}\nEOF").errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: "$'" }));
    expect(tokenizeBash("cat <<EOF\n$[ $'$(git push origin main)' ]\nEOF").errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: "$'" }));
    // An unclosed $' has no end in either reading.
    expect(tokenizeBash('echo "${x:-$\'a"').errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: "$'" }));
    // A back quote text in a here-document body: the refusal of the text in it reaches the outer lexer.
    expect(tokenizeBash("cat <<EOF\n`echo \"${x:-$'$(git push origin main)'}\"`\nEOF").errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: "$'" }));
    // Without a substitution or a structure character the two readings agree: no error, and the ANSI-C part keeps its shape.
    expect(tokenizeBash("cat <<EOF\n${l%$'\\r'} ${x:-$'\\n'}\nEOF").errors).toEqual([]);
    expect(tokenizeBash('echo "${l%$\'\\r\'}"').errors).toEqual([]);
    // A '}' in the ANSI-C word closes ${...} for the reading with the apostrophe as data, so the two readings differ there.
    expect(tokenizeBash('echo "${x:-$\'}\'}"').errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: "$'" }));
    // The ANSI-C part keeps its kind and text, which the CR check of shell-checks.mjs reads.
    const heredocParts = tokenizeBash("cat <<EOF\n${l%$'\\r'}\nEOF").heredocs[0].parts;
    expect(withoutLit(exprs(heredocParts)[0])).toMatchObject({ kind: 'param', parts: [{ kind: 'ansi', text: '\\r', closed: true }] });
    // Unquoted, the operand is a command's ANSI-C word, as before: no error.
    expect(tokenizeBash("echo ${x:-$'a$b'}").errors).toEqual([]);
    expect(tokenizeBash("echo $'a\\nb'").errors).toEqual([]);
    expect(tokenizeBash('echo ${x:-default}').errors).toEqual([]);
    // The forms of the family: a substitution in the ANSI-C operand of :+, :?, % and nested ${...} in a here-document body is refused as well.
    expect(tokenizeBash("cat <<EOF\n${x:+$'$(git push origin main)'}\nEOF").errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: "$'" }));
    expect(tokenizeBash("cat <<EOF\n${x:?$'$(git push origin main)'}\nEOF").errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: "$'" }));
    expect(tokenizeBash("cat <<EOF\n${x%$'$(git push origin main)'}\nEOF").errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: "$'" }));
    expect(tokenizeBash("cat <<EOF\n${x:-${y:-$'$(git push origin main)'}}\nEOF").errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: "$'" }));
  });

  it('refuses a $((...)) in double quotes whose $\'...\' holds structure, though both readings of its end agree', () => {
    // The probes drop their errors, so the structure is counted, and the expression has no end that this lexer gives.
    expect(tokenizeBash('echo "$(( $\'()\' ))"').errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous', what: '$((' }));
    // Unquoted, the same text is an expression that ends after its ANSI-C word.
    expect(tokenizeBash("echo $(( $'()' ))").errors).toEqual([]);
  });

  it("refuses a backslash-newline between $ and an apostrophe as ambiguous: bash joins them and reads $'...' as ANSI-C", () => {
    // Joined, bash reads the ANSI-C word $'...' with two escaped quotes, so the $(git push origin main) after it is a live substitution.
    expect(tokenizeBash("echo $\x5c\n'\x5c'\x5c'' $(git push origin main) \x5c'").errors).toContainEqual({ kind: 'ambiguous', what: "$'", start: 5 });
    expect(tokenizeBash("echo $'\x5c'\x5c''").errors).toEqual([]);
  });

  it('reads a backslash-newline between $ and ( or { as the substitution or expansion bash joins, and refuses the other joined openers', () => {
    // bash joins '$' '\' newline '(' into '$(' and the same with '{' into '${', so the text holds a command substitution or a parameter expansion.
    expect(tokenizeBash('echo "$\\\n(git push origin main)"').errors).toEqual([]);
    expect(tokenizeBash('echo "$\\\n(git push origin main)"').tokens[1]).toMatchObject({
      parts: [{ kind: 'double', parts: [{ kind: 'cmdsub', start: 6, end: 31, closed: true }] }],
    });
    expect(tokenizeBash('echo $\\\n(git push origin main)').errors).toEqual([]);
    expect(tokenizeBash('echo $\\\n(git push origin main)').tokens[1]).toMatchObject({
      parts: [{ kind: 'cmdsub', start: 5, end: 30, closed: true }],
    });
    expect(tokenizeBash('echo "$\\\n{x:-$(git push origin main)}"').errors).toEqual([]);
    expect(tokenizeBash('echo "$\\\n{x}"').tokens[1]).toMatchObject({
      parts: [{ kind: 'double', parts: [{ kind: 'param', text: '$\\\n{x}' }] }],
    });
    // A backslash-newline between $ and a double quote is joined into $" for bash: the quote after it is not a closing quote, so the text is refused.
    expect(tokenizeBash('echo "a$\\\n"b"').errors).toContainEqual({ kind: 'ambiguous', what: '$"', start: 7 });
    expect(tokenizeBash('echo $\\\n"x"').errors).toContainEqual({ kind: 'ambiguous', what: '$"', start: 5 });
    // A backslash-newline after a $ that opens nothing is not a join of an operator, in double quotes, in single quotes or after an escaped $.
    expect(tokenizeBash('echo $\\\nx').errors).toEqual([]);
    expect(tokenizeBash('echo "\\$\\\n(x)"').errors).toEqual([]);
    expect(tokenizeBash("echo '$\\\n(x)'").errors).toEqual([]);
    // The same in backticks, in $( ) and in an unquoted here-document body.
    expect(tokenizeBash('echo `echo $\\\n(git push origin main)`').errors).toEqual([]);
    expect(tokenizeBash('echo $(echo "$\\\n(git push origin main)")').errors).toEqual([]);
    expect(tokenizeBash('cat <<EOF\n$\\\n(git push origin main)\nEOF\n').errors).toEqual([]);
    expect(tokenizeBash('cat <<EOF\n$\\\n"x"\nEOF\n').errors).toContainEqual({ kind: 'ambiguous', what: '$"', start: 10 });
    // Inside an extglob group a backslash-newline between < and ( is refused: bash reads a process substitution there.
    expect(tokenizeBash('echo @(<\\\n(git push origin main))').errors).toContainEqual({ kind: 'ambiguous', what: '<(', start: 7 });
    expect(tokenizeBash('echo @(>\\\n(git push origin main))').errors).toContainEqual({ kind: 'ambiguous', what: '<(', start: 7 });
    // Two backslash-newlines between $ and ( or { are joined too: bash reads the same substitution or expansion as with one.
    expect(tokenizeBash('echo "$\\\n\\\n(git push origin main)"').errors).toEqual([]);
    expect(tokenizeBash('echo "$\\\n\\\n(git push origin main)"').tokens[1]).toMatchObject({
      parts: [{ kind: 'double', parts: [{ kind: 'cmdsub', start: 6, end: 33, closed: true }] }],
    });
    expect(tokenizeBash('echo "$\\\n\\\n{x}"').errors).toEqual([]);
    // A joined $( followed by a joined '(' is bash's $((: refused where the '$' is, as for the other joined openers.
    expect(tokenizeBash('echo $(\\\n(x))').errors).toContainEqual({ kind: 'ambiguous', what: '$((', start: 5 });
    expect(tokenizeBash('echo "${\\\nx}"').errors).toEqual([]);
    // The joined '(' of an array assignment is a substitution in the group's parts; a backtick text in double quotes reads its joined $( too.
    expect(exprs(tokenizeBash('echo a=($\\\n(git push origin main))').tokens[1].parts[1].parts)).toMatchObject([{ kind: 'cmdsub', start: 8, end: 33, closed: true }]);
    expect(exprs(tokenizeBash('echo @($\\\n(git push origin main))').tokens[1].parts[1].parts)).toMatchObject([{ kind: 'cmdsub', start: 7, end: 32, closed: true }]);
    expect(tokenizeBash('echo "`echo $\\\n(git push origin main)`"').errors).toEqual([]);
    // Unquoted here-document body (the body starts at index 10): a joined $[ or $(( is refused where its $ is.
    expect(tokenizeBash('cat <<EOF\n$\\\n[1]\nEOF\n').errors).toContainEqual({ kind: 'ambiguous', what: '$[', start: 10 });
    expect(tokenizeBash('cat <<EOF\n$\\\n((1))\nEOF\n').errors).toContainEqual({ kind: 'ambiguous', what: '$((', start: 10 });
    // A joined ${ with no closing brace in double quotes: the quote after x is read as a nested one, so the ${ is unterminated.
    expect(tokenizeBash('echo "$\\\n{x" ; git push origin main').errors).toContainEqual({ kind: 'unterminated', what: '${', start: 6 });
  });

  it('ends $((...)) and (( )) at the end of the text as ambiguous, and reads a ) in backticks or a backslash-escaped ) the same in both readings', () => {
    expect(tokenizeBash('echo $((1+2)').errors).toContainEqual({ kind: 'ambiguous', what: '$((', start: 5 });
    expect(tokenizeBash('((x').errors).toContainEqual({ kind: 'ambiguous', what: '((', start: 0 });
    expect(tokenizeBash("echo $(( `echo ')'` ))").errors).toEqual([]);
    expect(tokenizeBash("echo $(( a\x5c)) $(git push origin main) ))").errors).toEqual([]);
  });

  it('charges every (( ... )) and $((...)) scan of one text to one budget: the expression that runs past it is ambiguous', () => {
    // Each expression is 1997 characters: $((, 1990 spaces, 1)) and a space. Its two readings read 1992 characters each, so the budget of 200000
    // pays for 50 of them (50 x 3984). The 51st has 800 characters left, cannot end there, and is ambiguous at its '$'.
    const expression = `$((${' '.repeat(1990)}1)) `;
    expect(tokenizeBash(`echo ${expression.repeat(60)}`).errors).toContainEqual({ kind: 'ambiguous', what: '$((', start: 5 + 50 * 1997 });
  });

  it('reads nested backticks with (( ) and $[ openers on the budget of the whole text: the nest is ambiguous and finishes fast', () => {
    // Six levels. Each text holds openers that read to its end (no ')' or ']' anywhere), then the next text, escaped as bash escapes it inside another backtick.
    const escape = (s: string) => s.replace(/[\x5c`]/g, '\x5c$&');
    let text = 'echo done';
    for (let level = 0; level < 6; level++) text = '(( $[ '.repeat(8) + '`' + escape(text) + '`';
    const started = Date.now();
    const parsed = tokenizeBash(text);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(parsed.errors).toContainEqual(expect.objectContaining({ kind: 'ambiguous' }));
    expect(parsed.errors.some((e: { kind: string }) => e.kind === 'too-deep')).toBe(false);
  });

  it('takes a nest of substitutions past the tokenizer limit as too-deep', () => {
    const deep = tokenizeBash(`echo ${'$('.repeat(65)}x${')'.repeat(65)}`);
    expect(deep.errors.some((e: { kind: string }) => e.kind === 'too-deep')).toBe(true);
  });

  it('reads 64 nested substitutions in an array assignment, since the group takes no level, and takes the 65th as too-deep', () => {
    const nest = (n: number) => `a=(${'$('.repeat(n)}x${')'.repeat(n)})`;
    expect(tokenizeBash(nest(64)).errors).toEqual([]);
    expect(tokenizeBash(nest(65)).errors.some((e: { kind: string }) => e.kind === 'too-deep')).toBe(true);
  });

  it('reads a process substitution inside an array assignment or an extglob group as a part of the group', () => {
    const group = tokenizeBash('x=(<(git push origin main))').tokens[0].parts[1];
    expect(group).toMatchObject({ kind: 'group', closed: true });
    expect(exprs(group.parts)).toMatchObject([{ kind: 'procsub', op: '<(', closed: true }]);
    expect(exprs(group.parts)[0].tokens.filter((t: Token) => t.type === 'word')).toHaveLength(4);
    const ext = tokenizeBash('echo @(>(git push))').tokens[1].parts[1];
    expect(withoutLit(ext)).toMatchObject({ kind: 'group', closed: true, parts: [{ kind: 'procsub', op: '>(' }] });
    // A '<(' glued to a word inside a group is a substitution too: the group reads it wherever it stands, as the top level does.
    const glued = tokenizeBash('x=(a<(b))').tokens[0].parts[1];
    expect(exprs(glued.parts)).toMatchObject([{ kind: 'procsub', op: '<(', closed: true }]);
    const assigned = tokenizeBash('x=(k=<(b))').tokens[0].parts[1];
    expect(exprs(assigned.parts)).toMatchObject([{ kind: 'procsub', op: '<(', closed: true }]);
  });

  it('takes a # that starts a word of an array assignment as a comment, and the text of the comment gives no part', () => {
    const group = (src: string) => tokenizeBash(src).tokens[0].parts[1];
    // The comment runs to the end of the line: a ')' or a substitution inside it is not read, and the group closes on the next line.
    expect(group('a=(# $(git push origin main)\n true)')).toMatchObject({ kind: 'group', closed: true });
    expect(exprs(group('a=(# $(git push origin main)\n true)').parts)).toEqual([]);
    expect(group('a=(x #$(git push)\n y)')).toMatchObject({ kind: 'group', closed: true });
    expect(exprs(group('a=(x #$(git push)\n y)').parts)).toEqual([]);
    expect(exprs(group('a+=(# $(git push))\n y)').parts)).toEqual([]);
    // A '#' inside a parenthesis nested in the group is a character: the comment rule holds at the group's own level only, so the
    // substitution after it is read, for each extglob operator and for a bare '(' too.
    const nestedExt = group('a=(@( # $(git push origin main)\n x))');
    expect(nestedExt).toMatchObject({ kind: 'group', closed: true });
    expect(exprs(nestedExt.parts).map((p: Part) => p.kind)).toEqual(['cmdsub']);
    expect(exprs(group('a=(?( # $(git push))\n x)').parts)).toMatchObject([{ kind: 'cmdsub' }]);
    expect(exprs(group('a=(*( # $(git push))\n x)').parts)).toMatchObject([{ kind: 'cmdsub' }]);
    expect(exprs(group('a=(+( # $(git push))\n x)').parts)).toMatchObject([{ kind: 'cmdsub' }]);
    expect(exprs(group('a=(!( # $(git push))\n x)').parts)).toMatchObject([{ kind: 'cmdsub' }]);
    expect(exprs(group('a=(( # $(git push))\n x)').parts)).toMatchObject([{ kind: 'cmdsub' }]);
    // The nested parenthesis closes: the group's own level is back, so a '#' after it starts a comment again.
    expect(group('a=(@(x) # $(git push origin main)\n y)')).toMatchObject({ kind: 'group', closed: true });
    expect(exprs(group('a=(@(x) # $(git push origin main)\n y)').parts)).toEqual([]);
    // A '(' in a comment is not counted: the group closes where bash closes it, and the substitution after the comment is read.
    expect(group('a=(# (\n$(git push origin main))')).toMatchObject({ kind: 'group', closed: true });
    expect(exprs(group('a=(# (\n$(git push origin main))').parts).map((p: Part) => p.kind)).toEqual(['cmdsub']);
    expect(group('a=(# )\n x)')).toMatchObject({ kind: 'group', closed: true });
    expect(exprs(group('a=(# )\n x)').parts)).toEqual([]);
    // A backslash-newline does not change where a word starts: after 'x ' the '#' is a comment, after 'x' it is a character.
    expect(exprs(group('a=(x \\\n# (\n$(git push origin main))').parts).map((p: Part) => p.kind)).toEqual(['cmdsub']);
    expect(exprs(group('a=(x\\\n#$(git push))').parts).map((p: Part) => p.kind)).toEqual(['cmdsub']);
    // A '#' inside a word is a character: after 'x', after an escaped blank, and after a carriage return (bash takes none of them as a blank).
    expect(exprs(group('a=(x#$(git push))').parts)).toMatchObject([{ kind: 'cmdsub' }]);
    expect(exprs(group('a=(x\\ #$(git push))').parts)).toMatchObject([{ kind: 'cmdsub' }]);
    expect(exprs(group('a=(x\r# $(git push))').parts)).toMatchObject([{ kind: 'cmdsub' }]);
    // $# and ${#x} are not comments either: the '#' is read by the expansion that holds it.
    expect(exprs(group('a=($# ${#x} $(git push))').parts).map((p: Part) => p.kind)).toEqual(['param', 'param', 'cmdsub']);
    // In an extglob group a '#' that starts a word is a character.
    expect(exprs(tokenizeBash('echo @(# $(git push))').tokens[1].parts[1].parts)).toMatchObject([{ kind: 'cmdsub' }]);
  });

  it('refuses a process substitution in an unquoted ${...} as ambiguous, and reads the same text as text where bash does', () => {
    // bash runs the substitution in the word of ${x:-...}; this lexer does not read it there, so the text is refused at its '<' or '>'.
    expect(tokenizeBash('echo ${x:-<(git push origin main)}').errors).toContainEqual({ kind: 'ambiguous', what: '<(', start: 10 });
    expect(tokenizeBash('echo ${x:->(git push origin main)}').errors).toContainEqual({ kind: 'ambiguous', what: '<(', start: 10 });
    // A backslash-newline between < and ( is joined by bash into the same substitution, so it is refused too.
    expect(tokenizeBash('echo ${x:-<\\\n(git push origin main)}').errors).toContainEqual({ kind: 'ambiguous', what: '<(', start: 10 });
    // A ${...} inside another one is unquoted as well.
    expect(tokenizeBash('echo ${x:-${y:-<(git push)}}').errors).toContainEqual({ kind: 'ambiguous', what: '<(', start: 15 });
    // In double quotes, in a here-document body, in $[...] and in an arithmetic expansion the text is not a substitution: no error.
    expect(tokenizeBash('echo "${x:-<(git push origin main)}"').errors).toEqual([]);
    expect(tokenizeBash('cat <<EOF\n${x:-<(git push origin main)}\nEOF\n').errors).toEqual([]);
    expect(tokenizeBash('echo $[1<(git push origin main)]').errors).toEqual([]);
    expect(tokenizeBash('echo $(( ${x:-<(2)} ))').errors).toEqual([]);
    // The other operators of a parameter expansion read the same way: a '<(' there is refused at its '<' (index 10; 9 after '#').
    expect(tokenizeBash('echo ${x:+<(git push origin main)}').errors).toContainEqual({ kind: 'ambiguous', what: '<(', start: 10 });
    expect(tokenizeBash('echo ${x:=<(git push origin main)}').errors).toContainEqual({ kind: 'ambiguous', what: '<(', start: 10 });
    expect(tokenizeBash('echo ${x#<(git push origin main)}').errors).toContainEqual({ kind: 'ambiguous', what: '<(', start: 9 });
    expect(tokenizeBash('echo ${x:-<(sort a)}').errors).toContainEqual({ kind: 'ambiguous', what: '<(', start: 10 });
    // Double quotes inside ${...} are quoted text, and the probe of $[...] drops the error of its unquoted reading: no error in these.
    expect(tokenizeBash('echo ${x:-"<(sort a)"}').errors).toEqual([]);
    expect(tokenizeBash('echo "${x:-<(sort a)}"').errors).toEqual([]);
    expect(tokenizeBash('echo $[ ${x:-<(2)} ]').errors).toEqual([]);
    // A command substitution in double quotes is read as a command list, so its unquoted ${...} is refused at the '<' (index 18).
    expect(tokenizeBash('echo "$(echo ${x:-<(cmd)})"').errors).toContainEqual({ kind: 'ambiguous', what: '<(', start: 18 });
    // A command substitution inside ${...} is a command list of its own, where its '<(' is read; a quoted '<(' and an escaped '<' are text.
    expect(tokenizeBash('echo ${x:-$(cat <(git push origin main))}').errors).toEqual([]);
    expect(tokenizeBash("echo ${x:-'<(git push origin main)'}").errors).toEqual([]);
    expect(tokenizeBash('echo ${x:-\\<(git push origin main)}').errors).toEqual([]);
  });

  it('splits PowerShell at the separators outside its quotes', () => {
    expect(psSegmentSubcommands(tokenizePowerShell("ssh h 'a;b'; ls"))).toEqual([['ssh', 'h', 'a;b'], ['ls']]);
  });

  it('stops a PowerShell tokenization that runs past its time limit, even in one large segment', () => {
    // The nth call of checkTime throws. Calls 1-13 are the start of the tokenizer (one per 4096 characters of the 50 016 or 50 018 characters);
    // call 14 is the next one: the loop at its 4096th character in the first text, and the scan of the quoted string at its 4096th character
    // in the second.
    const throwsOnCall = (n: number) => {
      let calls = 0;
      return () => {
        calls += 1;
        if (calls === n) throw new RangeError('reading it takes too long');
      };
    };
    expect(() => tokenizePowerShell(`git push origin ${'a'.repeat(50_000)}`, false, false, throwsOnCall(14))).toThrow(RangeError);
    expect(() => tokenizePowerShell(`git push origin '${'a'.repeat(50_000)}'`, false, false, throwsOnCall(14))).toThrow(RangeError);
  });
});
