// Splits a Bash command into simple commands for the role guards (role-bash-guard.mjs). A simple command is the text between two
// list or pipeline operators: its words, its leading assignments and its redirections. The split reads the tokens of tokenizeBash
// and decides nothing about the commands; it refuses (ok: false, with the reason) every text whose simple commands it cannot
// read exactly: a lexer error, a subshell operator, a newline (unless newlineSeparates is set), a command or process substitution, a backtick, a control construct
// at the start of a command, an empty command, a here-document (unless heredocStdin is set, which reads the operator and
// its delimiter; the body is not read), and a $'...' word whose escapes do not decode (decodedWordValue).
//
// Exports: splitSimpleCommands(command, { heredocStdin, newlineSeparates }) -> { ok, reason, segments }.
//   newlineSeparates: a newline outside quotes ends a simple command as ';' does. An empty line adds nothing, and a line after '&&', '|' or the
//     like continues that operator. Without it a newline is refused.
//   segment: { words, rawWords, braceChars, assignments, redirects, operatorBefore }; braceChars[k] has one flag per character of words[k]: true
//     when the character is text the shell reads as written (not in quotes, not escaped by a backslash, not from an expansion), so only such a { , }
//     opens, closes or separates a brace list.
//     words: the values of the command words (quote removal and the $'...' escapes applied; expansions read as written in the text)
//     rawWords: the source text of each command word, as written (quotes included), parallel to words
//     assignments: the values of the NAME=value words before the command word
//     redirects: [{ operator, fd, target }] in source order; operator is the text of the operator (>, >>, >|, <>, >&, &>, &>>, <, <<<...)
//       A here-document also has rawTarget: the source text of its delimiter word as written (quotes included), so 'OMC_TEXT' and OMC_TEXT differ.
//     operatorBefore: the operator that joins the segment to the one before it (null for the first segment)

import { decodedWordValue, tokenizeBash, walkBashParts, wordText } from './shell-parse.mjs';

const SEPARATORS = new Set([';', '&&', '||', '|', '|&', '&']);
const REFUSED_OPERATORS = {
  '\n': 'newline operator',
  '(': 'subshell',
  ')': 'subshell',
  ';;': 'case terminator',
  ';&': 'case fall-through',
  ';;&': 'case continuation',
};
const SUBSTITUTION_KINDS = new Set(['cmdsub', 'backtick', 'procsub']);
const EXPANSION_KINDS = new Set(['param', 'arith', 'cmdsub', 'backtick', 'procsub', 'group']);
// An unquoted brace list expands before the command runs, so the guard cannot read the words it gives. Only plain lists pass:
// a comma list of non-empty alternatives without a dash, or a number or letter range (`{src,tests}`, `{1..3}`). An empty alternative
// passes only after a non-empty prefix (`a{,.bak}`), never in a uniq command. Any other brace list makes the word refused.
const BRACE_LIST = /\{([^{}]*)\}/g;
const BRACE_RANGE = /^(\d+\.\.\d+|[A-Za-z]\.\.[A-Za-z])$/;
function braceWordRefused(text, uniq) {
  if (!/[{}]/.test(text) || !/,|\.\./.test(text)) return false;
  if (uniq || text.startsWith('-') || /[\u0000"'\\$]/.test(text) || /[{}]/.test(text.replace(BRACE_LIST, ''))) return true;
  return [...text.matchAll(BRACE_LIST)].some((m) => (m[1].includes(',')
    ? m[1].split(',').some((alt) => (alt === '' ? m.index === 0 : alt.startsWith('-')))
    : m[1].includes('..') && !BRACE_RANGE.test(m[1])));
}
const CONTROL_WORDS = new Set(['for', 'select', 'while', 'until', 'if', 'then', 'elif', 'else', 'fi', 'do', 'done', 'case', 'esac', 'function', '{', '}', '!', '[[', ']]', 'coproc']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const HEREDOC_OPERATORS = new Set(['<<', '<<-']);

const refused = (reason) => ({ ok: false, reason, segments: [] });
const UNDECODED_ANSI_C = 'ANSI-C word that does not decode';

// A command word whose value the shell may change before it runs the command: an expansion, a glob, or a leading tilde.
function commandWordExpands(word) {
  if (word.parts.some((p) => p.kind === 'lit' && /^~|[*?[]/.test(p.text))) return true;
  let expands = false;
  walkBashParts([word], (p) => { if (EXPANSION_KINDS.has(p.kind)) expands = true; });
  return expands;
}

// One flag per character of the value of a word (decodedWordValue): true for a character the shell reads as written, that is not in a quoted or
// expanded part and not escaped by a backslash. Only such a { , } opens, closes or separates a brace list.
function braceCharFlags(word, src) {
  const flags = [];
  for (const p of word.parts) {
    if (p.kind !== 'lit') {
      const piece = decodedWordValue({ parts: [p] }, src);
      for (let i = 0; i < piece.length; i++) flags.push(false);
      continue;
    }
    for (let index = 0; index < p.text.length; index++) {
      if (p.text[index] === '\\' && index + 1 < p.text.length) {
        // An escaped character is one flag and a backslash-newline gives none, as unescapeLiteralQuote reads the text.
        if (p.text[index + 1] !== '\n') flags.push(false);
        index++;
        continue;
      }
      flags.push(true);
    }
  }
  return flags;
}

// Builds the result from the words and operators of the list: segments in source order.
function buildSegments(tokens, src, heredocStdin, newlineSeparates) {
  const segments = [];
  let current = { words: [], redirects: [], operatorBefore: null };
  let heredocPending = false;
  let lastIndex = tokens.length - 1;
  while (lastIndex >= 0 && tokens[lastIndex].type === 'comment') lastIndex--;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'comment') continue;
    if (t.type === 'word') { current.words.push(t); continue; }
    if (t.type === 'redir') {
      if (HEREDOC_OPERATORS.has(t.value)) {
        if (!heredocStdin) return refused('here-document');
        if (!t.target) return refused('here-document without a delimiter');
        heredocPending = true;
        const delimiter = decodedWordValue(t.target, src);
        if (delimiter === null) return refused(UNDECODED_ANSI_C);
        current.redirects.push({ operator: t.value, fd: t.fd ?? null, target: delimiter, rawTarget: src.slice(t.target.start, t.target.end) });
        continue;
      }
      const target = tokens[i + 1];
      if (!target || target.type !== 'word') return refused('redirection without a target');
      const value = decodedWordValue(target, src);
      if (value === null) return refused(UNDECODED_ANSI_C);
      current.redirects.push({ operator: t.value, fd: t.fd ?? null, target: value });
      i++;
      continue;
    }
    // t is an operator
    if (t.value === '\n') {
      // The line break that ends the line of a here-document: its body follows, and nothing may follow the body on this list.
      if (heredocPending && i === lastIndex) { heredocPending = false; continue; }
      if (!newlineSeparates) return refused(REFUSED_OPERATORS['\n']);
      if (current.words.length === 0 && current.redirects.length === 0) continue;
      segments.push(current);
      current = { words: [], redirects: [], operatorBefore: ';' };
      continue;
    }
    if (!SEPARATORS.has(t.value)) return refused(REFUSED_OPERATORS[t.value] ?? `operator ${t.value}`);
    if (current.words.length === 0 && current.redirects.length === 0) return refused('empty command before an operator');
    segments.push(current);
    current = { words: [], redirects: [], operatorBefore: t.value };
  }
  if (current.words.length === 0 && current.redirects.length === 0) {
    // A list may end with ';' (no effect); a dangling '&', '|', '&&' or '||' has no command to run.
    if (segments.length === 0 || current.operatorBefore !== ';') return refused('empty command');
  } else {
    segments.push(current);
  }
  return { ok: true, reason: null, segments, heredocPending };
}

export function splitSimpleCommands(command, { heredocStdin = false, newlineSeparates = false } = {}) {
  const src = String(command ?? '');
  const parsed = tokenizeBash(src);
  if (parsed.errors.length > 0) return refused(`tokenizer error: ${parsed.errors[0].kind}`);
  let substitution = null;
  walkBashParts(parsed.tokens, (p) => { if (substitution === null && SUBSTITUTION_KINDS.has(p.kind)) substitution = p.kind; });
  if (substitution !== null) return refused(`${substitution} in the command text`);

  const built = buildSegments(parsed.tokens, src, heredocStdin, newlineSeparates);
  if (!built.ok) return built;
  if (built.heredocPending) return refused('here-document without a body');
  if (built.segments.length === 0) return refused('empty command');
  const segments = [];
  for (const seg of built.segments) {
    const words = [];
    const values = [];
    const raws = [];
    const assignments = [];
    const wordTexts = [];
    const braceChars = [];
    for (const w of seg.words) {
      const value = decodedWordValue(w, src);
      if (value === null) return refused(UNDECODED_ANSI_C);
      wordTexts.push({ value, text: wordText(w) });
      if (words.length === 0 && ASSIGNMENT.test(value)) assignments.push(value);
      else {
        words.push(w);
        values.push(value);
        raws.push(src.slice(w.start, w.end));
        braceChars.push(braceCharFlags(w, src));
      }
    }
    if (words.length > 0) {
      if (CONTROL_WORDS.has(values[0])) return refused(`control construct ${values[0]}`);
      if (commandWordExpands(words[0])) return refused('expansion in the command word');
    }
    // A brace list next to uniq can name its output file (`uniq a{,.bak}`), so the segment's uniq word makes every brace list refused.
    const uniq = values.some((v) => /(^|\/)uniq$/.test(v));
    const braced = wordTexts.find((w) => braceWordRefused(w.text, uniq))?.value ?? null;
    segments.push({
      words: values,
      rawWords: raws,
      braceChars,
      assignments,
      braced,
      redirects: seg.redirects,
      operatorBefore: seg.operatorBefore,
    });
  }
  return { ok: true, reason: null, segments };
}
