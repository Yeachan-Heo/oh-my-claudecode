/**
 * Subcommand views shared by tests/integration/shell-parse.test.ts (the parser read on its own) and
 * tests/integration/shell-guards-corpus.test.ts (the guards). Both compare the split of every corpus case
 * (tests/fixtures/shell-guards/corpus.json) with the recorded one, so both read the here-document parts and the
 * PowerShell segments through these functions and nowhere else.
 */
import type { BashParse, PowerShellSegment, WordToken } from '../../scripts/lib/shell-parse.mjs';

// The two functions of shell-parse.mjs that the Bash view calls. shell-checks.mjs re-exports both.
export interface BashLexer {
  tokenizeBash(src: string): BashParse;
  wordValue(word: WordToken, src?: string): string;
}

// Subcommand view over the lexer result of shell-checks.mjs: op tokens are the boundaries,
// redirections and comments carry no subcommand. Word values keep the source text: wordValue
// with the source spells every expansion as written. Command substitutions and backticks in word
// parts, and the parts of an unquoted here-document body (heredocs[].parts, matched to their
// redirection by redirStart), carry nested token streams. Their subcommands are recorded after the
// subcommand that owns the word or the redirection, in the order the parts appear, so a change of
// the nested parsing alters the snapshot.
export function bashSubcommands(lexer: BashLexer, source: string): string[][] {
  const result = lexer.tokenizeBash(source);
  return subcommandsOf(lexer, source, result.tokens, heredocsByStart(result.heredocs));
}

// The here-document of each redirection start. A start can repeat (the nested lexers of $(...) share
// the list with their parent), so the first entry of a start wins, as in dev-guard.mjs.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function heredocsByStart(heredocs: any[]): Map<number, any> {
  const byStart = new Map<number, any>();
  for (const doc of heredocs) if (!byStart.has(doc.redirStart)) byStart.set(doc.redirStart, doc);
  return byStart;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function subcommandsOf(lexer: BashLexer, source: string, tokens: any[], heredocs: Map<number, any>): string[][] {
  const subs: string[][] = [];
  let current: string[] = [];
  let pending: string[][] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const nested = (parts: any[]): void => {
    for (const p of parts) {
      if (p.kind === 'backtick') {
        // The token list of a backtick is lexed without its here-documents, so they come from a
        // separate tokenization of the same (unescaped) text.
        const text = p.text.replace(/\\([`\\$])/g, '$1');
        pending.push(...subcommandsOf(lexer, text, p.tokens, heredocsByStart(lexer.tokenizeBash(text).heredocs)));
      } else if (p.tokens) {
        pending.push(...subcommandsOf(lexer, source, p.tokens, heredocs));
      }
      if (p.parts) nested(p.parts);
    }
  };
  for (const token of tokens) {
    if (token.type === 'word') {
      current.push(lexer.wordValue(token, source));
      nested(token.parts);
    } else if (token.type === 'redir') {
      // A quoted here-document has no parts: its body is literal text.
      const doc = heredocs.get(token.start);
      if (doc?.parts) nested(doc.parts);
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

// Subcommand view over the segment list of tokenizePowerShell: code segments split on the
// operator characters except &, the call operator, which stays a word of its subcommand (the
// corpus convention), quoted spans join as single words, comments carry nothing.
export function psSegmentSubcommands(segments: PowerShellSegment[]): string[][] {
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
export function normalized(subcommands: string[][] | null): string[][] {
  return (subcommands ?? [])
    .map((words) => words.map((word) => String(word).trim()).filter((word) => word.length > 0))
    .filter((words) => words.length > 0);
}

export function sameSubcommands(a: string[][] | null, b: string[][] | null): boolean {
  return JSON.stringify(normalized(a)) === JSON.stringify(normalized(b));
}
