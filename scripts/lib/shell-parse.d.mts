/**
 * Types of scripts/lib/shell-parse.mjs. The shapes follow the code there; the comment that starts the
 * Bash tokenizer describes them too.
 */

/** A span of the source text: start is inclusive, end is exclusive. */
export interface Span {
  start: number;
  end: number;
}

/** Unquoted text; backslash escapes are kept as written. */
export interface LitPart extends Span {
  kind: 'lit';
  text: string;
}

/** '...' */
export interface SinglePart extends Span {
  kind: 'single';
  text: string;
  closed: boolean;
}

/** $'...' */
export interface AnsiPart extends Span {
  kind: 'ansi';
  text: string;
  closed: boolean;
}

/** "..." or $"..." (locale is true for $"..."). parts holds the literal text and the expansions inside the quotes. */
export interface DoublePart extends Span {
  kind: 'double';
  parts: Part[];
  closed: boolean;
  locale: boolean;
}

/** $name, $1, $@ and ${...}; parts and closed are set for ${...} only. */
export interface ParamPart extends Span {
  kind: 'param';
  text: string;
  parts?: Part[];
  closed?: boolean;
}

/** $(...) */
export interface CmdsubPart extends Span {
  kind: 'cmdsub';
  tokens: Token[];
  closed: boolean;
}

/** <(...) or >(...) */
export interface ProcsubPart extends Span {
  kind: 'procsub';
  op: '<(' | '>(';
  tokens: Token[];
  closed: boolean;
}

/** $((...)), $[...] and the expression of a (( ... )) command; parts holds the expansions in the expression. */
export interface ArithPart extends Span {
  kind: 'arith';
  text: string;
  closed: boolean;
  parts?: Part[];
}

/**
 * `...`. tokens and heredocs are read from the text after the unescaping of backslash-backtick, backslash-backslash
 * and backslash-dollar, so their offsets are relative to that text, not to the source.
 */
export interface BacktickPart extends Span {
  kind: 'backtick';
  text: string;
  tokens: Token[];
  heredocs: Heredoc[];
  closed: boolean;
}

/** An extglob pattern such as @(...) and an array assignment a=(...); parts holds the quotes and expansions read in the group, closed or not. */
export interface GroupPart extends Span {
  kind: 'group';
  text: string;
  closed: boolean;
  parts: Part[];
}

export type Part =
  | LitPart
  | SinglePart
  | AnsiPart
  | DoublePart
  | ParamPart
  | CmdsubPart
  | ProcsubPart
  | ArithPart
  | BacktickPart
  | GroupPart;

/** A word: its parts in source order. A (( ... )) command is a word with one arith part. */
export interface WordToken extends Span {
  type: 'word';
  parts: Part[];
}

/** A list separator or a grouping operator. */
export interface OpToken extends Span {
  type: 'op';
  value: '\n' | ';' | '&&' | '||' | '|' | '|&' | '&' | ';;' | ';&' | ';;&' | '(' | ')';
}

/**
 * A redirection. fd is the digits glued to it (as text) or null; target is the delimiter word of a
 * here-document and is absent for the other redirections.
 */
export interface RedirToken extends Span {
  type: 'redir';
  value: '<' | '>' | '>>' | '>|' | '<>' | '<&' | '>&' | '&>' | '&>>' | '<<' | '<<-' | '<<<';
  fd: string | null;
  target?: WordToken;
}

export interface CommentToken extends Span {
  type: 'comment';
  text: string;
}

export type Token = WordToken | OpToken | RedirToken | CommentToken;

/**
 * A here-document. body is the text between the operator line and the closing line; parts is set only for
 * an unquoted body. unread is set on a nested here-document a substitution opened and closed before reading
 * its body: the body that follows was not read.
 */
export interface Heredoc extends Span {
  delimiter: string;
  quoted: boolean;
  strip: boolean;
  redirStart: number;
  body: string;
  terminated: boolean;
  nested: boolean;
  unread?: boolean;
  parts?: Part[];
}

export interface ParseError {
  kind: 'unterminated' | 'too-deep' | 'ambiguous';
  what?: string;
  start: number;
}

export interface BashParse {
  tokens: Token[];
  heredocs: Heredoc[];
  errors: ParseError[];
}

/** Splits Bash text into tokens. It never throws: an unterminated construct ends at the end of the text, with closed: false. */
export function tokenizeBash(src: string): BashParse;

/** The unquoted literal text of a word, with a NUL character in place of every quoted or expanded part. */
export function wordText(word: WordToken): string;

/** The text of a word after quote removal. Expansions give '' unless src, the text the word was cut from, is passed. */
export function wordValue(word: WordToken, src?: string): string;

/** The value of a $'...' text (the text between the quotes) with its escapes decoded, or null when an escape does not give one printable ASCII character. */
export function ansiValue(text: string): string | null;

export function decodedWordValue(word: WordToken, src: string): string | null;

/** Calls fn for every part of every word of the token list, and of the here-document targets, depth first. */
export function walkBashParts(tokens: Token[], fn: (part: Part, ancestors: Part[]) => void, ancestors?: Part[]): void;

/** Calls fn for every part of the list and, depth first, for the parts and tokens inside each of them. */
export function walkParts(parts: Part[], fn: (part: Part, ancestors: Part[]) => void, ancestors?: Part[]): void;

/** The nesting limit of both tokenizers: deeper $( ${ " ` nesting stops the tokenizer with a too-deep error. */
export const MAX_NESTING: number;

/** The shell reserved words that may stand before a command without being it. */
export const RESERVED_BEFORE_COMMAND: ReadonlySet<string>;

/** A PowerShell segment: code, a quoted string or here-string, or a comment. */
export interface PowerShellSegment extends Span {
  kind: 'code' | 'single' | 'double' | 'here-single' | 'here-double' | 'comment';
  text: string;
  closed: boolean;
}

/** Splits PowerShell text into code, strings, here-strings and comments: enough to tell code from its quoted parts. */
export function tokenizePowerShell(src: string): PowerShellSegment[];
/** Also split groups and native stop-parsing spans for argument inspection; checkTime may throw to stop a long scan. */
export function tokenizePowerShell(src: string, splitGroups: boolean, arrayBody?: boolean, checkTime?: () => void): Array<PowerShellSegment | (Span & { kind: 'group' | 'native'; text: string; closed: true })>;
export const powerShellAssignment: string;
