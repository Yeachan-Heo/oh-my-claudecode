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
//   segment: { words, assignments, redirects, operatorBefore }
//     words: the values of the command words (quote removal and the $'...' escapes applied; expansions read as written in the text)
//     assignments: the values of the NAME=value words before the command word
//     redirects: [{ operator, fd, target }] in source order; operator is the text of the operator (>, >>, >|, <>, >&, &>, &>>, <, <<<...)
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
// An unquoted brace list (with a comma or '..') can expand into options; braceOptionWord says which words do.
// (`{-delete,-print}`, `-{a,b}`). The expansion happens before the command runs, so the guard cannot read the words it gives.
const BRACE_LIST = /\{([^{}]*)\}/g;
// The alternatives of each unquoted brace list of a word (`{a,b}`, `{1..3}`); a list with neither a comma nor '..' is no expansion.
function braceLists(text) {
  const lists = [];
  for (const m of text.matchAll(BRACE_LIST)) {
    if (m[1].includes(',') || m[1].includes('..')) lists.push(m[1].split(','));
  }
  return lists;
}
// True when a word with a brace list can expand into an option: it starts with a dash or with a quoted part (\u0000),
// or one of its alternatives starts with a dash. A word without a leading dash, quote or dash alternative stays allowed (`ls {src,tests}`).
function braceOptionWord(text) {
  const lists = braceLists(text);
  if (lists.length === 0) return false;
  return /^[-\u0000]/.test(text) || lists.some((alts) => alts.some((a) => a.startsWith('-')));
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
        heredocPending = true;
        const delimiter = decodedWordValue(t.target, src);
        if (delimiter === null) return refused(UNDECODED_ANSI_C);
        current.redirects.push({ operator: t.value, fd: t.fd ?? null, target: delimiter });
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
    const assignments = [];
    let braced = null;
    let braceAny = null;
    for (const w of seg.words) {
      const value = decodedWordValue(w, src);
      if (value === null) return refused(UNDECODED_ANSI_C);
      const wtext = wordText(w);
      if (braced === null && braceOptionWord(wtext)) braced = value;
      if (braceAny === null && braceLists(wtext).length > 0) braceAny = value;
      if (words.length === 0 && ASSIGNMENT.test(value)) assignments.push(value);
      else {
        words.push(w);
        values.push(value);
      }
    }
    if (words.length > 0) {
      if (CONTROL_WORDS.has(values[0])) return refused(`control construct ${values[0]}`);
      if (commandWordExpands(words[0])) return refused('expansion in the command word');
    }
    // A brace list in a uniq command can name its output file (`uniq a{,.bak}`), so any brace list there is refused.
    if (braced === null && braceAny !== null && values.some((v) => /(^|\/)uniq$/.test(v))) braced = braceAny;
    segments.push({
      words: values,
      assignments,
      braced,
      redirects: seg.redirects,
      operatorBefore: seg.operatorBefore,
    });
  }
  return { ok: true, reason: null, segments };
}
