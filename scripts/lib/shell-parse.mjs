// Shell tokenizers for the Bash and PowerShell tools: the parser that the shell checks and the shell guards read.
//
// This file has no imports and uses no Node API, so a hook module, a CommonJS file and a TypeScript file can all load it
// (its types are in shell-parse.d.mts). It only splits text into tokens and segments and decides nothing; the checks that
// read the tokens are in shell-checks.mjs.
//
// Exports: tokenizeBash, wordText, wordValue, ansiValue, walkBashParts and walkParts (Bash), tokenizePowerShell (PowerShell), MAX_NESTING (the nesting limit of both tokenizers), RESERVED_BEFORE_COMMAND (the reserved words that may stand before a command).
// The shapes of the Bash tokens are documented in the comment that starts the Bash tokenizer below.

export const MAX_NESTING = 64; // deeper $( ${ " ` nesting stops the tokenizer (error too-deep) instead of overflowing the stack
const ARITH_SCAN_MAX = 2000; // longest (( ... )) or $(( ... )) the tokenizer reads to its end; a longer one is ambiguous
const ARITH_SCAN_TOTAL = 200000; // all such scans of one text together, the $[...] probes and the backtick texts in it included: a run of
// thousands of '(' or of nested backticks stays cheap

// ---------------------------------------------------------------------------------------------------------------------------
// Bash tokenizer.
// tokenizeBash(src) -> { tokens, heredocs, errors }
//   token: { type: 'word', start, end, parts } | { type: 'op', value, start, end } (value: ';' '&&' '||' '|' '|&' '&' ';;' ';&'
//          ';;&' '(' ')' '\n') | { type: 'redir', value, fd, start, end, target? } (value: '<' '>' '>>' '>|' '<>' '<&' '>&' '&>'
//          '&>>' '<<' '<<-' '<<<'; target: the delimiter word of a here-document) | { type: 'comment', text, start, end }
//          An arithmetic command (( ... )) is a word with one 'arith' part.
//   part:  { kind: 'lit', text, start, end } (unquoted text, backslash escapes kept as written)
//          { kind: 'single', text, start, end, closed }            '...'
//          { kind: 'ansi', text, start, end, closed }              $'...'
//          { kind: 'double', parts, start, end, closed, locale }   "..." or $"..."
//          { kind: 'param', text, start, end, parts?, closed? }    $x, $1, ${...} (parts: nested parts of ${...})
//          { kind: 'cmdsub', tokens, start, end, closed }          $(...)
//          { kind: 'procsub', op, tokens, start, end, closed }     <(...) >(...)
//          { kind: 'arith', text, start, end, closed, parts }      $((...)), $[...], ((...)); parts: the expansions in the text
//          { kind: 'backtick', text, tokens, heredocs, start, end, closed }  `...` (tokens and heredocs of the text after \` \\ \$
//                                                                  unescaping; their offsets are relative to that unescaped text, not to src)
//          { kind: 'group', text, start, end, closed, parts }      extglob @(...) and array assignment a=(...); parts: the quotes, expansions and
//                                                                  process substitutions inside the group, read in its one scan whether it is closed or not;
//                                                                  in an array assignment the text of a comment (a '#' that starts a word, at the group's own level) is not read
//   heredoc: { delimiter, quoted, strip, start, end, body, terminated, nested, unread?, redirStart, parts? } (body = text between the
//          operator line and the closing line, start/end index it in src; parts: expansions of an unquoted body, offsets in src;
//          unread: a here-document a substitution opened and closed before reading its body, so the body that follows is unread)
//   errors: [{ kind: 'unterminated' | 'too-deep' | 'ambiguous', what?, start }]
// The tokenizer never throws on bad input: unterminated constructs end at the end of the text with closed: false.
// 'ambiguous' marks an arithmetic expression that bash may read two ways or cannot end: the end of $[...], $((...)) or (( )) differs
// when an apostrophe is a quote and when it is data, or one reading finds no end (for $((...)) and (( )): the scan reaches
// ARITH_SCAN_MAX characters, the budget or the end of the text first). It also marks a backslash-newline inside $[, $(( or ((, or
// between $ and [, ', " (what: '$[', "$'", '$"'; '$((' for the joined $(( ), which bash joins before it reads the opener or the word and this
// lexer does not. A backslash-newline between $ and ( or { is not marked: bash joins it into $( or ${, which the lexer reads as the
// command substitution or parameter expansion it makes. For $(( and (( it marks
// a backslash-newline in the text read for the end, between the two closing parentheses too, which bash joins into the end. $[ needs
// no such mark: its end is one ']'. The parse keeps the reading with the apostrophe as data. It also marks a here-document delimiter with an ANSI-C escape that
// ansiValue does not decode (what: '<<'): bash may read another word there, so the body cannot be found; the delimiter then holds the raw text of the word.
// It also marks an unquoted here-document whose body has a backslash-newline that bash joins into a line the reader compares with the
// delimiter, where bash and this lexer end the body on different lines (what: '<<').
// It also marks a redirection operator that a backslash-newline splits (what: '<<'), as in '<' newline '<' or '<' newline '(' (bash reads a
// here-document or a process substitution there).
// It also marks a backslash-newline between '<' or '>' and '(' inside an extglob or array group (what: '<('), where bash reads a process substitution.
// It also marks a '<(' or '>(' in an unquoted ${...}, with or without a backslash-newline between '<' or '>' and '(' (what: '<('): bash reads a process
// substitution in the word of a parameter expansion, and this lexer does not read one there. Inside double quotes and in a here-document body the '<'
// and '>' are text. In $[...], $((...)) or (( )) they start no substitution either: bash treats an arithmetic expression as double-quoted, and there '<' is an operator.
// It also marks a here-document delimiter with a backslash-newline (what: '<<'): bash joins it into the word, and whether the joined word
// counts as quoted is not decided here.
// It also marks a $'...' inside ${...}, $((...)) or $[...] that sits in double quotes or in an unquoted here-document body (a $[...] anywhere) and whose text holds a dollar, a back quote, a double quote, the
// character that closes or opens the construct, or whose $' is unclosed (what: "$'"): bash may read its apostrophe as data there, and
// then the end of the construct and the substitutions in the text differ from the ANSI-C reading that this lexer keeps.
// ---------------------------------------------------------------------------------------------------------------------------

const BASH_META = new Set([' ', '\t', '\n', ';', '&', '|', '<', '>', '(', ')']);
const BASH_OPS = ['&&', '||', ';;&', ';;', ';&', '|&', '|', '&', ';', '(', ')'];
const BASH_REDIRS = ['<<<', '<<-', '<<', '&>>', '&>', '>>', '>|', '>&', '<&', '<>', '<', '>'];
// Shell reserved words that may stand before a command without being it (`then gh ...`, `do git ...`, `{ git ...`).
export const RESERVED_BEFORE_COMMAND = new Set(['then', 'do', 'else', 'elif', '{', '!', 'time', 'if', 'while', 'until']);

// The index after the backslash-newlines (\<nl>) that start at j. bash removes them before it reads an opener, so the lexer checks for
// $[, $((, ((, $' and $" through them (dollar and list) and refuses the text there; $( and ${ are read where they are joined.
function skipJoins(s, j) {
  while (s[j] === '\\' && s[j + 1] === '\n') j += 2;
  return j;
}

// The text at j, up to n characters, with the backslash-newlines before end removed: what bash reads there once it has joined the lines.
function joinedText(s, j, end, n) {
  let text = '';
  let k = j;
  while (text.length < n) {
    k = skipJoins(s, k);
    if (k >= end) break;
    text += s[k++];
  }
  return text;
}

// True when the text ends in an odd number of backslashes: the newline after it is joined to the next line, as bash joins it in an unquoted
// here-document body.
function endsInContinuation(text) {
  let count = 0;
  while (count < text.length && text[text.length - 1 - count] === '\\') count++;
  return count % 2 === 1;
}

// True when the line closes a here-document inside $( ): the delimiter, then blanks and the ')' that closes the $( (bash ends the body there, with a warning).
function closesWithParen(line, delimiter) {
  return delimiter !== '' && line.startsWith(delimiter) && /^[ \t]*\)/.test(line.slice(delimiter.length));
}

// True when the text of a $'...' read in double quotes, a here-document body or $[...] holds a character that the reading of its apostrophe
// as data takes as structure: a dollar or a back quote (a substitution), a double quote, or the character that closes or opens the construct.
// Without any of them, both readings give the same text and the same end.
function ansiHoldsStructure(text, close, open) {
  for (const c of text) if (c === '$' || c === '`' || c === '"' || c === close || c === open) return true;
  return false;
}

class BashLexer {
  constructor(src, level = 0) {
    this.s = String(src ?? '');
    this.n = this.s.length;
    this.i = 0;
    this.errors = [];
    this.heredocs = [];
    this.pending = [];
    this.depth = 0; // inside $( ) or <( ): here-document bodies may end at "EOF)"
    this.level = level; // any nesting, limited by MAX_NESTING
    this.arithBudget = ARITH_SCAN_TOTAL; // characters the (( ... )) scans and $[...] probes may still read in this text and in its backtick texts
    this.probing = false; // true while bracket() reads a $[...] with an apostrophe as a quote, to find its end
    this.quotedAnsi = 0; // $'...' texts that hold structure in quoted text (matched): counted here, because a probe drops its errors
  }

  enter() {
    if (this.level >= MAX_NESTING) {
      this.errors.push({ kind: 'too-deep', start: this.i });
      this.i = this.n;
      return false;
    }
    this.level++;
    return true;
  }

  leave() {
    this.level--;
  }

  // A $( ), <( ) or array group reads its commands with a queue of its own: the body of a here-document that the line before it opened
  // starts after the line that ends the command, not after a newline inside the substitution. A here-document that the substitution
  // opens and never reads has no body in the text, so it is unterminated and its body is unread: the lines after the substitution are
  // read as the outer command list, and the guards refuse the text rather than guess what bash does with them.
  nested() {
    if (!this.enter()) return { tokens: [], closed: false };
    this.depth++;
    const outer = this.pending;
    this.pending = [];
    try { return this.list(true); } finally {
      for (const h of this.pending) this.heredocs.push({ ...h, start: this.n, end: this.n, body: '', terminated: false, nested: true, unread: true });
      this.pending = outer;
      this.depth--;
      this.leave();
    }
  }

  // A command list until the end of the text or, with untilParen, until the ')' that closes it (not consumed). Subshell
  // parentheses are counted, and inside case ... esac a ')' ends a pattern, so neither closes $( early.
  list(untilParen) {
    const tokens = [];
    let caseDepth = 0;
    let parenDepth = 0;
    const s = this.s;
    while (this.i < this.n) {
      const c = s[this.i];
      if (c === ' ' || c === '\t') { this.i++; continue; }
      if (c === '\\' && s[this.i + 1] === '\n') { this.i += 2; continue; }
      if (c === '\n') {
        tokens.push({ type: 'op', value: '\n', start: this.i, end: this.i + 1 });
        this.i++;
        this.readHeredocBodies();
        continue;
      }
      if (c === '#') {
        const end = s.indexOf('\n', this.i);
        const stop = end < 0 || end > this.n ? this.n : end;
        tokens.push({ type: 'comment', text: s.slice(this.i, stop), start: this.i, end: stop });
        this.i = stop;
        continue;
      }
      if (untilParen && c === ')' && caseDepth <= 0 && parenDepth === 0) return { tokens, closed: true };
      const prev = tokens.length ? tokens[tokens.length - 1] : null;
      const atCommand = !prev || prev.type === 'op' || (prev.type === 'word' && RESERVED_BEFORE_COMMAND.has(wordText(prev)));
      const arithOpen = c === '(' && (atCommand || (prev?.type === 'word' && wordText(prev) === 'for'));
      if (arithOpen && s[this.i + 1] === '(') {
        const { end, quotedEnd, joined } = this.arithmeticReadings(this.i + 2);
        if (end === null || quotedEnd === null || end !== quotedEnd || joined) this.errors.push({ kind: 'ambiguous', what: '((', start: this.i });
        if (end > 0) {
          const from = this.i;
          this.i = end;
          const part = { kind: 'arith', text: s.slice(from + 2, end - 2), start: from, end, closed: true, parts: this.arithParts(from + 2, end - 2) };
          tokens.push({ type: 'word', start: from, end, parts: [part] });
          continue;
        }
      } else if (arithOpen && skipJoins(s, this.i + 1) > this.i + 1 && s[skipJoins(s, this.i + 1)] === '(') {
        // A backslash-newline between the two '(' : bash joins them into (( before it reads the expression; this lexer does not join.
        this.errors.push({ kind: 'ambiguous', what: '((', start: this.i });
      }
      if ((c === '<' || c === '>') && s[this.i + 1] === '(') {
        tokens.push(this.word());
        continue;
      }
      const redir = BASH_REDIRS.find((r) => s.startsWith(r, this.i));
      if (redir) {
        tokens.push(this.redirection(redir, null));
        continue;
      }
      const op = BASH_OPS.find((o) => s.startsWith(o, this.i));
      if (op) {
        if (caseDepth <= 0 && op === '(') parenDepth++;
        else if (caseDepth <= 0 && op === ')' && parenDepth > 0) parenDepth--;
        tokens.push({ type: 'op', value: op, start: this.i, end: this.i + op.length });
        this.i += op.length;
        continue;
      }
      const word = this.word();
      // An all-digit word glued to < or > is the file descriptor of the redirection that follows (2>&1, 3<file).
      if (/^\d+$/.test(s.slice(word.start, word.end)) && (s[this.i] === '<' || s[this.i] === '>')) {
        const r = BASH_REDIRS.find((x) => s.startsWith(x, this.i));
        if (r) { tokens.push(this.redirection(r, s.slice(word.start, word.end), word.start)); continue; }
      }
      const text = wordText(word);
      if (atCommand && text === 'case') caseDepth++;
      else if (atCommand && text === 'esac') caseDepth--;
      tokens.push(word);
    }
    if (untilParen) this.errors.push({ kind: 'unterminated', what: '$(', start: this.i });
    return { tokens, closed: !untilParen };
  }

  redirection(op, fd, start = this.i) {
    // bash removes the backslash-newlines of an operator before it reads the operator: a backslash-newline that splits '<' or '>' from the
    // rest of the operator it reads (<\<nl><, <<\<nl>-, >\<nl>|) or from a '(' (a process substitution) gives bash another operator than op.
    // This lexer does not join them, so the text is ambiguous (what: '<<', as the here-document refusals are).
    const head = joinedText(this.s, this.i, this.n, 3);
    if (BASH_REDIRS.find((r) => head.startsWith(r)) !== op || (head[1] === '(' && this.s[this.i + 1] !== '(')) this.errors.push({ kind: 'ambiguous', what: '<<', start });
    this.i += op.length;
    const token = { type: 'redir', value: op, fd, start, end: this.i };
    if (op === '<<' || op === '<<-') {
      while (this.s[this.i] === ' ' || this.s[this.i] === '\t') this.i++;
      if (this.i < this.n && !BASH_META.has(this.s[this.i])) {
        const word = this.word();
        token.target = word;
        token.end = word.end;
        // A delimiter whose $'...' escapes do not decode is refused: bash may read another word, so the body cannot be found. So is a
        // delimiter with a backslash-newline: bash joins it into the word, and whether the joined word counts as quoted (so whether the
        // body is expanded) is not decided here.
        const delimiter = decodedWordValue(word, this.s);
        if (delimiter === null || /\\\n/.test(this.s.slice(word.start, word.end))) this.errors.push({ kind: 'ambiguous', what: '<<', start: word.start });
        this.pending.push({ delimiter: delimiter ?? wordValue(word, this.s), quoted: word.parts.some((p) => p.kind === 'single' || p.kind === 'ansi' || p.kind === 'double') || /\\/.test(this.s.slice(word.start, word.end)), strip: op === '<<-', redirStart: start });
      }
    }
    return token;
  }

  // Bodies of here-documents opened on the line that just ended, in order.
  readHeredocBodies() {
    const s = this.s;
    while (this.pending.length) {
      const h = this.pending.shift();
      const start = this.i;
      let terminated = false;
      let end = this.n;
      let next = this.n;
      let pos = this.i;
      let joined = null; // unquoted body: the text bash reads for the logical line so far, while the raw lines end in a backslash-newline
      let mismatch = false;
      while (pos < this.n) {
        const nl = s.indexOf('\n', pos);
        const lineEnd = nl < 0 || nl > this.n ? this.n : nl;
        const line = s.slice(pos, lineEnd);
        const check = h.strip ? line.replace(/^\t+/, '') : line;
        const rawCloses = check === h.delimiter || check === `${h.delimiter}\r`;
        const rawParen = this.depth > 0 && closesWithParen(check, h.delimiter);
        // bash removes a backslash-newline of an unquoted body before it compares a line with the delimiter; this reader compares the raw
        // lines. Where the two readings end the body on different lines, the body is ambiguous (what: '<<'): the joined line that bash
        // closes on is not the one read here, or the raw closing line is joined to the line before it.
        const continued = !h.quoted && endsInContinuation(check);
        const logical = joined === null ? check : joined + check;
        joined = continued ? (joined ?? '') + check.slice(0, -1) : null;
        const logicalCloses = logical === h.delimiter || logical === `${h.delimiter}\r` || (this.depth > 0 && closesWithParen(logical, h.delimiter));
        if (!continued && !mismatch && logicalCloses !== (rawCloses || rawParen)) {
          mismatch = true;
          this.errors.push({ kind: 'ambiguous', what: '<<', start: h.redirStart });
        }
        if (rawCloses) {
          terminated = true;
          end = pos;
          next = lineEnd < this.n ? lineEnd + 1 : this.n;
          break;
        }
        // Inside $(...) bash also ends the body at the line EOF) (with a warning, but the command works): the ')' closes the $(. A continued
        // line cannot close it, because bash joins it with the next line; the joined reading and this one are compared on the next line.
        if (rawParen && !continued) {
          terminated = true;
          end = pos;
          next = s.indexOf(')', pos + (line.length - check.length) + h.delimiter.length);
          break;
        }
        pos = lineEnd < this.n ? lineEnd + 1 : this.n;
      }
      const doc = { ...h, start, end, body: s.slice(start, end), terminated, nested: this.depth > 0 };
      if (!h.quoted) doc.parts = this.bodyParts(start, end);
      this.heredocs.push(doc);
      this.i = next;
    }
  }

  // Expansions of an unquoted here-document body (start..end of src), like "..." without the closing quote.
  bodyParts(start, end) {
    const save = { n: this.n, i: this.i, pending: this.pending };
    this.n = end;
    this.i = start;
    this.pending = [];
    try {
      return this.expansions(null);
    } finally {
      this.n = save.n;
      this.i = save.i;
      this.pending = save.pending;
    }
  }

  // Parts of "..." (closing = '"') or of a here-document body (closing = null) from this.i: \ escapes $ ` " \ and newline,
  // $... and `...` expand. Stops after the closing quote (returns closed: true) or at the end of the text.
  expansions(closing) {
    const s = this.s;
    const parts = [];
    let lit = null;
    const flush = (end = this.i) => { if (lit) { lit.end = end; lit.text = s.slice(lit.start, end); parts.push(lit); lit = null; } };
    while (this.i < this.n) {
      const c = s[this.i];
      if (closing && c === closing) {
        flush();
        this.i++;
        parts.closed = true;
        return parts;
      }
      if (c === '\\') { if (!lit) lit = { kind: 'lit', start: this.i }; this.i = Math.min(this.n, this.i + 2); continue; }
      if (c === '`') { flush(); parts.push(this.backtick()); continue; }
      if (c === '$') {
        const at = this.i;
        const p = this.dollar(true);
        if (p) { flush(at); parts.push(p); continue; }
      }
      if (!lit) lit = { kind: 'lit', start: this.i };
      this.i++;
    }
    flush();
    parts.closed = false;
    return parts;
  }

  // One word (possibly empty when called on a metacharacter that starts a process substitution).
  word() {
    const s = this.s;
    const start = this.i;
    const parts = [];
    let lit = null;
    const flush = (end = this.i) => { if (lit) { lit.end = end; lit.text = s.slice(lit.start, end); parts.push(lit); lit = null; } };
    const addLit = (len) => { if (!lit) lit = { kind: 'lit', start: this.i }; this.i += len; };
    while (this.i < this.n) {
      const c = s[this.i];
      if ((c === '<' || c === '>') && s[this.i + 1] === '(' && this.i === start) {
        flush();
        const p = { kind: 'procsub', op: c + '(', start: this.i };
        this.i += 2;
        const inner = this.nested();
        p.tokens = inner.tokens;
        p.closed = inner.closed && s[this.i] === ')';
        if (p.closed) this.i++;
        p.end = this.i;
        parts.push(p);
        continue;
      }
      if (c === '(' && (lit || parts.length)) {
        const before = s[this.i - 1];
        if ('?*+@!'.includes(before) || before === '=') {
          flush();
          parts.push(this.balancedGroup());
          continue;
        }
      }
      if (BASH_META.has(c)) break;
      if (c === '\\') {
        if (s[this.i + 1] === '\n') { flush(); this.i += 2; continue; }
        addLit(Math.min(2, this.n - this.i));
        continue;
      }
      if (c === "'") { flush(); parts.push(this.single()); continue; }
      if (c === '"') { flush(); parts.push(this.double(false)); continue; }
      if (c === '`') { flush(); parts.push(this.backtick()); continue; }
      if (c === '$') {
        const d = s[this.i + 1];
        if (d === "'") { flush(); parts.push(this.ansi()); continue; }
        if (d === '"') { flush(); this.i++; parts.push(this.double(true)); continue; }
        const at = this.i;
        const p = this.dollar();
        if (p) { flush(at); parts.push(p); continue; }
      }
      addLit(1);
    }
    flush();
    return { type: 'word', start, end: this.i, parts };
  }

  single() {
    const start = this.i;
    const close = this.s.indexOf("'", this.i + 1);
    if (close < 0 || close >= this.n) {
      this.errors.push({ kind: 'unterminated', what: "'", start });
      this.i = this.n;
      return { kind: 'single', text: this.s.slice(start + 1, this.n), start, end: this.n, closed: false };
    }
    this.i = close + 1;
    return { kind: 'single', text: this.s.slice(start + 1, close), start, end: this.i, closed: true };
  }

  ansi() {
    const s = this.s;
    const start = this.i;
    let j = this.i + 2;
    while (j < this.n && s[j] !== "'") j += s[j] === '\\' ? 2 : 1;
    if (j >= this.n) {
      this.errors.push({ kind: 'unterminated', what: "$'", start });
      this.i = this.n;
      return { kind: 'ansi', text: s.slice(start + 2, this.n), start, end: this.n, closed: false };
    }
    this.i = j + 1;
    return { kind: 'ansi', text: s.slice(start + 2, j), start, end: this.i, closed: true };
  }

  backtick() {
    const s = this.s;
    const start = this.i;
    let j = this.i + 1;
    while (j < this.n && s[j] !== '`') j += s[j] === '\\' ? 2 : 1;
    const closed = j < this.n;
    if (!closed) this.errors.push({ kind: 'unterminated', what: '`', start });
    const text = s.slice(start + 1, Math.min(j, this.n));
    this.i = closed ? j + 1 : this.n;
    const sub = this.subTokens(text.replace(/\\([`\\$])/g, '$1'));
    return { kind: 'backtick', text, tokens: sub.tokens, heredocs: sub.heredocs, start, end: this.i, closed };
  }

  // Tokens and here-documents of a separate text (the inside of `...`), with the same nesting limit.
  subTokens(text) {
    if (this.level >= MAX_NESTING) {
      this.errors.push({ kind: 'too-deep', start: this.i });
      return { tokens: [], heredocs: [] };
    }
    // The backtick text shares the budget of this text: a probe that reads it pays for the scans inside it, so nested backticks cannot
    // multiply the work. One counter for the whole text, as for the (( ... )) scans.
    const sub = new BashLexer(text, this.level + 1);
    sub.arithBudget = this.arithBudget;
    const { tokens } = sub.list(false);
    this.arithBudget = sub.arithBudget;
    // The errors that decide a guard reach the parent: too-deep and ambiguous. Without ambiguous, a $[...] inside backticks could hide a command.
    for (const e of sub.errors) if (e.kind === 'too-deep' || e.kind === 'ambiguous') this.errors.push({ kind: e.kind, what: e.what, start: this.i });
    return { tokens, heredocs: sub.heredocs };
  }

  // "..." (this.i at the quote).
  double(locale) {
    const start = locale ? this.i - 1 : this.i;
    if (!this.enter()) return { kind: 'double', parts: [], start, end: this.n, closed: false, locale };
    try {
      this.i++;
      const parts = this.expansions('"');
      const closed = parts.closed;
      delete parts.closed;
      if (!closed) this.errors.push({ kind: 'unterminated', what: '"', start });
      return { kind: 'double', parts, start, end: this.i, closed, locale };
    } finally {
      this.leave();
    }
  }

  // $(...), $((...)), $[...], ${...}, $name, $1, $@ ... at this.i (a '$'); null for a lone '$'.
  dollar(quoted = false) {
    const s = this.s;
    const start = this.i;
    // bash joins a backslash-newline between $ and the character after it before it reads the expansion. A joined $( is the command
    // substitution it makes and a joined ${ the parameter expansion (cmdsubAt, brace). A joined $[, $((, $' or $" is refused: this lexer does
    // not read those openers through a join. Inside double quotes and here-document bodies $' is not ANSI-C; the refusal there is a cost, not a missed push.
    const one = skipJoins(s, start + 1);
    const two = skipJoins(s, one + 1);
    const joined = one > start + 1;
    const joinedBracket = joined && s[one] === '[';
    const joinedArith = s[one] === '(' && s[two] === '(' && (joined || two > one + 1);
    const joinedAnsi = joined && s[one] === "'";
    const joinedDouble = joined && s[one] === '"';
    if (joinedBracket || joinedArith || joinedAnsi || joinedDouble) {
      this.errors.push({ kind: 'ambiguous', what: joinedBracket ? '$[' : joinedArith ? '$((' : joinedAnsi ? "$'" : '$"', start });
      return null;
    }
    if (joined && s[one] === '(') return this.cmdsubAt(start, one);
    if (joined && s[one] === '{') return this.brace(quoted, start, one);
    const d = s[this.i + 1];
    if (d === '(') {
      if (s[this.i + 2] === '(') {
        const { end, quotedEnd, joined: joinedEnd } = this.arithmeticReadings(this.i + 3, quoted);
        if (end === null || quotedEnd === null || end !== quotedEnd || joinedEnd) this.errors.push({ kind: 'ambiguous', what: '$((', start });
        if (end > 0) {
          this.i = end;
          return { kind: 'arith', text: s.slice(start + 3, end - 2), start, end, closed: true, parts: this.arithParts(start + 3, end - 2) };
        }
      }
      return this.cmdsubAt(start, start + 1);
    }
    if (d === '[') return this.bracket();
    if (d === '{') return this.brace(quoted);
    if (d !== undefined && /[A-Za-z_]/.test(d)) {
      let j = this.i + 2;
      while (j < this.n && /[A-Za-z0-9_]/.test(s[j])) j++;
      this.i = j;
      return { kind: 'param', text: s.slice(start, j), start, end: j };
    }
    if (d !== undefined && /[0-9@*#?$!-]/.test(d)) {
      this.i += 2;
      return { kind: 'param', text: s.slice(start, this.i), start, end: this.i };
    }
    return null;
  }

  // $( ... ) whose '(' is at open (the '$' is at start): the list up to the matching ')' is read as the substitution's tokens.
  cmdsubAt(start, open) {
    this.i = open + 1;
    const inner = this.nested();
    const closed = inner.closed && this.s[this.i] === ')';
    if (closed) this.i++;
    return { kind: 'cmdsub', tokens: inner.tokens, start, end: this.i, closed };
  }

  // The two ends of the arithmetic expression that starts at from, read twice: with an apostrophe as data (end, the reading the
  // parse keeps) and as a quote (quotedEnd). Each is the index after '))', -1 when the (( are two subshells, or null when the text
  // ends first: at the scan limit, at the budget or at the end of the text. The reads charge the characters they scan to the budget (the
  // backtick texts a read holds are charged by their own scans), so a run of thousands of '(' stays linear. joined: a backslash-newline
  // starts in the text read for the end (from to the character after the first ')', both included), so it is inside the expression or
  // between its two ')'. bash joins it before it reads the end and this lexer does not, so the caller refuses the text as ambiguous. The
  // ends themselves are not changed.
  arithmeticReadings(from, quoted = false) {
    const stop = Math.min(this.n, from + ARITH_SCAN_MAX, from + Math.max(0, this.arithBudget));
    const structure = this.quotedAnsi;
    const data = this.arithEnd(from, stop, true);
    const quote = this.arithEnd(from, stop, false);
    this.arithBudget -= data.read + quote.read;
    const joined = this.joinedIn(from, from + Math.max(data.read, quote.read));
    // In double quotes or a here-document body the data reading met a $'...' that holds structure (matched). Its probe dropped the error,
    // so the count tells: the end is not given there, and the expression is ambiguous.
    return { end: quoted && this.quotedAnsi !== structure ? null : data.end, quotedEnd: quote.end, joined };
  }

  // True when a backslash-newline starts at an index from..to of the text (both included).
  joinedIn(from, to) {
    const s = this.s;
    for (let k = from; k <= to; k++) if (s[k] === '\\' && s[k + 1] === '\n') return true;
    return false;
  }

  // One reading of arithmeticReadings: the body is read as matched() reads it (quotes, backticks, $(...) and backslashes in both
  // readings; only the apostrophe differs). read: the characters the reading scanned.
  arithEnd(from, stop, quoted) {
    const { closed, end } = this.probe(from, stop, ')', '(', quoted, true);
    const read = Math.max(0, end - from);
    // The first ')' at depth 0 closes the body and the second one must follow it. A scan that stops before that is not a subshell.
    if (!closed || end >= stop) return { end: null, read };
    return { end: this.s[end] === ')' ? end + 1 : -1, read };
  }

  // matched(close, open, quoted) from from with the text ending at stop, then every change it made is undone: the position, the
  // here-document bodies it read, the errors and the pending queue. nest: the read is one level deeper, so MAX_NESTING limits it too.
  probe(from, stop, close, open, quoted, nest) {
    const saved = { n: this.n, i: this.i, pending: this.pending, heredocs: this.heredocs.length, errors: this.errors.length };
    this.n = stop;
    this.i = from;
    // A probe can open here-documents inside a $(...) it reads: its pending queue is a copy, and the here-documents it reads are dropped.
    this.pending = this.pending.slice();
    try {
      if (nest && !this.enter()) return { closed: false, end: from };
      try {
        const { closed } = this.matched(close, open, quoted);
        return { closed, end: this.i };
      } finally {
        if (nest) this.leave();
      }
    } finally {
      this.n = saved.n;
      this.i = saved.i;
      this.pending = saved.pending;
      this.heredocs.length = saved.heredocs;
      this.errors.length = saved.errors;
    }
  }

  // ${...} (start at the '$', open at the '{'; by default both are this.i). quoted: the text is in double quotes or in a here-document body, where a
  // single quote is data.
  brace(quoted, start = this.i, open = start + 1) {
    const s = this.s;
    if (!this.enter()) return { kind: 'param', text: s.slice(start, this.n), start, end: this.n, parts: [], closed: false };
    try {
      this.i = open + 1;
      const { parts, closed } = this.matched('}', null, quoted);
      if (!closed) this.errors.push({ kind: 'unterminated', what: '${', start });
      return { kind: 'param', text: s.slice(start, this.i), start, end: this.i, parts, closed };
    } finally {
      this.leave();
    }
  }

  // $[...] (this.i at the '$'): an arithmetic expansion like $((...)), so a single quote in it is data: bash expands the substitutions
  // in the text and does not read its quotes as quotes. The brackets are counted, so the ']' that ends it is the one that is not inside
  // a double-quoted string, an expansion or a nested [...]. Bash may read an apostrophe as a quote while it looks for that ']', so the end
  // is found a second time with the apostrophe as a quote. When the two ends differ, or one reading finds no end, the expression is
  // ambiguous: the parse keeps the reading with the apostrophe as data and records an 'ambiguous' error. A backslash-newline inside
  // needs no check here: the end is one ']', which no backslash-newline can split, and matched() reads an escape as bash does.
  bracket() {
    const s = this.s;
    const start = this.i;
    if (!this.enter()) return { kind: 'arith', text: s.slice(start, this.n), start, end: this.n, closed: false, parts: [] };
    try {
      this.i += 2;
      const from = this.i;
      // The probe runs first and leaves the parse state as it found it, so the data reading below starts from the same state.
      // A $[...] read inside an outer probe (this.probing) is not probed again: the outer check covers its text.
      const quoted = this.probing ? null : this.bracketQuotedEnd(from);
      const { parts, closed } = this.matched(']', '[', true);
      const end = this.i;
      if (quoted && (!closed || !quoted.closed || quoted.end !== end)) this.errors.push({ kind: 'ambiguous', what: '$[', start });
      if (!closed) this.errors.push({ kind: 'unterminated', what: '$[', start });
      return { kind: 'arith', text: s.slice(start + 2, closed ? this.i - 1 : this.n), start, end: this.i, closed, parts };
    } finally {
      this.leave();
    }
  }

  // The end of the $[...] text that starts at from when an apostrophe is a quote: matched() with quoted = false. Its position and its
  // errors are restored afterwards, so the probe leaves no trace. Only bracket() calls it, and only outside a probe: the probing flag
  // makes a nested $[...] read with the apostrophe as data alone, so the work of one probe stays linear in the depth. The probe is bounded
  // by the budget of the text and charged to it, as the (( ... )) scans are: a $[...] with no end within the budget is ambiguous (bracket()
  // refuses it), so nests of $[...] and backtick texts cannot multiply the work.
  bracketQuotedEnd(from) {
    this.probing = true;
    try {
      const stop = Math.min(this.n, from + Math.max(0, this.arithBudget));
      const { closed, end } = this.probe(from, stop, ']', '[', false, false);
      this.arithBudget -= Math.max(0, end - from);
      return { end, closed };
    } finally {
      this.probing = false;
    }
  }

  // The parts of the text from this.i up to the closing character, which is consumed (closed: true). open is the character that
  // nests (a '[' for $[...], null for ${...}). quoted says how bash reads the quotes and the '<' or '>' of the text. false: an unquoted
  // text, where a single quote opens a quote and a '<(' or '>(' is a process substitution that this lexer does not read there, so it is refused.
  // true: the text of double quotes, of a here-document body, of $[...], $((...)) or (( )), which bash reads as double-quoted: a single
  // quote is data, and a '<' or '>' starts no substitution (in $[...] and in the arithmetic expansions it is an operator). A $'...' is read as ANSI-C in both (the CR check of shell-checks.mjs expects it); a text that
  // holds structure there is ambiguous (ansiHoldsStructure). The probes that find the end of $[...] or of an arithmetic expression read
  // it with quoted false and drop their errors (probe), so the parse itself keeps the quoted reading of those texts.
  // Unclosed: closed: false, and this.i is at the end of the text.
  matched(close, open, quoted) {
    const s = this.s;
    const parts = [];
    let lit = null;
    let depth = 0;
    const flush = (end = this.i) => { if (lit) { lit.end = end; lit.text = s.slice(lit.start, end); parts.push(lit); lit = null; } };
    while (this.i < this.n) {
      const c = s[this.i];
      if (c === close && depth === 0) {
        flush();
        this.i++;
        return { parts, closed: true };
      }
      if (c === '\\') { if (!lit) lit = { kind: 'lit', start: this.i }; this.i = Math.min(this.n, this.i + 2); continue; }
      if (c === "'" && !quoted) { flush(); parts.push(this.single()); continue; }
      if (c === '"') { flush(); parts.push(this.double(false)); continue; }
      if (c === '`') { flush(); parts.push(this.backtick()); continue; }
      if (c === '$') {
        if (s[this.i + 1] === "'") {
          flush();
          const ansi = this.ansi();
          // Bash may read the apostrophe of this $'...' as data here (ansiHoldsStructure): the text then holds substitutions and the closing
          // character ends the construct in its reading. The two readings agree only without that structure, so a text with it is ambiguous,
          // and so is an unclosed one, whose end is not known.
          if (quoted && (!ansi.closed || ansiHoldsStructure(ansi.text, close, open))) {
            this.quotedAnsi++;
            this.errors.push({ kind: 'ambiguous', what: "$'", start: ansi.start });
          }
          parts.push(ansi);
          continue;
        }
        const at = this.i;
        const p = this.dollar(quoted);
        if (p) { flush(at); parts.push(p); continue; }
      }
      // An unquoted ${...} may hold a process substitution that bash runs and this lexer does not read: the '<(' or '>(' is refused as
      // ambiguous, as a joined one is. $[...] and the arithmetic expressions are read with quoted true (bash treats them as double-quoted),
      // so they are not refused here; the probes that read them with quoted false discard their errors (probe).
      if ((c === '<' || c === '>') && !quoted && s[skipJoins(s, this.i + 1)] === '(') this.errors.push({ kind: 'ambiguous', what: '<(', start: this.i });
      if (c === open) depth++;
      else if (c === close) depth--;
      if (!lit) lit = { kind: 'lit', start: this.i };
      this.i++;
    }
    flush();
    return { parts, closed: false };
  }

  // (...) glued to a word: extglob pattern or array assignment. One scan: the quotes, expansions and process substitutions inside are read as parts
  // while the bracket depth is counted, so each text is lexed once, whatever the nesting. In an array assignment (the '(' follows '=') a '#' that
  // starts a word is a comment to the end of the line, as in bash, so its text gives no part, but only at the group's own level: inside a
  // parenthesis nested in the group (an extglob @( ) or a bare '(') '#' is a character. In an extglob group itself '#' is a character.
  // A backslash-newline is removed before words are read, as in bash, so it does not change where a word starts. An unclosed group keeps the parts read before the end of the text.
  // The group takes no nesting level of its own: each substitution in it takes one when it is read, so a group holds up to MAX_NESTING nested ones.
  balancedGroup() {
    const s = this.s;
    const start = this.i;
    const array = s[start - 1] === '=';
    const parts = [];
    let lit = null;
    let depth = 0;
    let startsWord = true; // true when the character before this one is the '(' that opens the group or a blank (space, tab, newline)
    const flush = (end = this.i) => { if (lit) { lit.end = end; lit.text = s.slice(lit.start, end); parts.push(lit); lit = null; } };
    this.i++;
    while (this.i < this.n) {
      const c = s[this.i];
      if (c === '\\' && s[this.i + 1] === '\n') { this.i += 2; continue; }
      const wordStart = startsWord;
      startsWord = c === ' ' || c === '\t' || c === '\n';
      if (c === ')' && depth === 0) break;
      if (array && depth === 0 && c === '#' && wordStart) {
        flush();
        const end = s.indexOf('\n', this.i);
        this.i = end < 0 || end > this.n ? this.n : end;
        continue;
      }
      if (c === '\\') { if (!lit) lit = { kind: 'lit', start: this.i }; this.i = Math.min(this.n, this.i + 2); continue; }
      if (c === "'") { flush(); parts.push(this.single()); continue; }
      if (c === '"') { flush(); parts.push(this.double(false)); continue; }
      if (c === '`') { flush(); parts.push(this.backtick()); continue; }
      // A '<' or '>' that a backslash-newline splits from its '(' is a process substitution for bash; this lexer does not join it, so it is refused.
      // The git guard labels every ambiguous error but '<<' with the arithmetic label, so this refusal carries it too, though it is not an arithmetic end.
      if ((c === '<' || c === '>') && s[this.i + 1] !== '(' && s[skipJoins(s, this.i + 1)] === '(') this.errors.push({ kind: 'ambiguous', what: '<(', start: this.i });
      // A process substitution is read wherever it stands in the group, as at the top level: bash runs it, so its commands are read.
      if ((c === '<' || c === '>') && s[this.i + 1] === '(') {
        flush();
        const p = { kind: 'procsub', op: c + '(', start: this.i };
        this.i += 2;
        const inner = this.nested();
        p.tokens = inner.tokens;
        p.closed = inner.closed && s[this.i] === ')';
        if (p.closed) this.i++;
        p.end = this.i;
        parts.push(p);
        continue;
      }
      if (c === '$') {
        if (s[this.i + 1] === "'") { flush(); parts.push(this.ansi()); continue; }
        const at = this.i;
        const p = this.dollar();
        if (p) { flush(at); parts.push(p); continue; }
      }
      if (c === '(') depth++;
      else if (c === ')') depth--;
      if (!lit) lit = { kind: 'lit', start: this.i };
      this.i++;
    }
    flush();
    const closed = this.i < this.n && s[this.i] === ')';
    if (closed) this.i++;
    else this.errors.push({ kind: 'unterminated', what: '(', start });
    const group = { kind: 'group', text: s.slice(start, this.i), start, end: this.i, closed, parts };
    return group;
  }

  // Expansions of an arithmetic expression (text start..end of src): bash runs the $(...) and `...` in it before it evaluates.
  arithParts(start, end) {
    if (!this.enter()) return [];
    try { return this.bodyParts(start, end); } finally { this.leave(); }
  }
}

// Unquoted literal text of a word, with \u0000 in place of every quoted or expanded part (for reserved words like case, for).
export function wordText(word) {
  return word.parts.map((p) => (p.kind === 'lit' ? p.text : '\u0000')).join('');
}

function unescapeLiteralQuote(text) {
  let value = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\' && index + 1 < text.length) {
      const next = text[index + 1];
      if (next === '\n') {
        index += 1;
        continue;
      }
      value += next;
      index += 1;
      continue;
    }
    value += char;
  }
  return value;
}

function unescapeDoubleQuote(text) {
  let value = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\' && index + 1 < text.length) {
      const next = text[index + 1];
      if (next === '\n') {
        index += 1;
        continue;
      }
      if (next === '$' || next === '`' || next === '"' || next === '\\') {
        value += next;
        index += 1;
        continue;
      }
    }
    value += char;
  }
  return value;
}

// Text of a word after quote removal, with a backslash-newline continuation removed as Bash removes it. Expansions give '' unless
// src (the text the word was cut from) is passed, which keeps them as written: a here-document delimiter is taken literally ($EOF
// is the delimiter "$EOF"). Command names need no src.
export function wordValue(word, src) {
  const written = (q) => (src === undefined ? '' : src.slice(q.start, q.end));
  return word.parts.map((p) => {
    if (p.kind === 'lit') return unescapeLiteralQuote(p.text);
    if (p.kind === 'single' || p.kind === 'ansi') return p.text;
    if (p.kind === 'double') return p.parts.map((q) => (q.kind === 'lit' ? unescapeDoubleQuote(q.text) : written(q))).join('');
    return written(p);
  }).join('');
}

// The value of a $'...' text (the text between the quotes): only the escapes that give one printable ASCII character are read:
// \\ \' \" \?, \xHH and \NNN in octal. Any other escape, or a value outside 0x20-0x7e, gives null: bash may read it as a control
// character, a NUL, a byte or a character of the locale, so the caller refuses the text. The here-document delimiter and the git guard use it.
export function ansiValue(text) {
  let unknown = false;
  const value = text.replace(/\\(?:x([0-9a-fA-F]{1,2})|([0-7]{1,3})|(.))/gs, (_, hex, oct, other) => {
    if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16));
    if (oct !== undefined) return String.fromCharCode(parseInt(oct, 8));
    if (other === '\\' || other === "'" || other === '"' || other === '?') return other;
    unknown = true;
    return '';
  });
  return unknown || !/^[\x20-\x7e]*$/.test(value) ? null : value;
}

// The value of a word as bash reads it: quote removal as wordValue does it, and the escapes of $'...' (ansiValue).
// null when an ANSI-C part does not decode or does not close: the caller refuses the text. Used for here-document delimiters and
// for the command words and redirection targets the role guards read.
export function decodedWordValue(word, src) {
  let value = '';
  for (const p of word.parts) {
    if (p.kind !== 'ansi') {
      value += wordValue({ parts: [p] }, src);
      continue;
    }
    const decoded = p.closed ? ansiValue(p.text) : null;
    if (decoded === null) return null;
    value += decoded;
  }
  return value;
}

export function tokenizeBash(src) {
  const lexer = new BashLexer(src);
  const { tokens } = lexer.list(false);
  if (lexer.pending.length) {
    // Here-documents opened on the last line with no newline after it: no body, never terminated.
    for (const h of lexer.pending) lexer.heredocs.push({ ...h, start: lexer.n, end: lexer.n, body: '', terminated: false, nested: false });
    lexer.pending = [];
  }
  return { tokens, heredocs: lexer.heredocs, errors: lexer.errors };
}

// Calls fn(part, ancestors) for every part of every word in the token list, depth first. ancestors: parts that contain it.
export function walkBashParts(tokens, fn, ancestors = []) {
  for (const t of tokens) {
    if (t.type === 'word') walkParts(t.parts, fn, ancestors);
    else if (t.type === 'redir' && t.target) walkParts(t.target.parts, fn, ancestors);
  }
}

export function walkParts(parts, fn, ancestors = []) {
  for (const p of parts) {
    fn(p, ancestors);
    const inner = [...ancestors, p];
    if (p.parts) walkParts(p.parts, fn, inner);
    if (p.tokens) walkBashParts(p.tokens, fn, inner);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// PowerShell tokenizer (enough to tell code from strings and comments).
// tokenizePowerShell(src) -> [{ kind: 'code' | 'single' | 'double' | 'here-single' | 'here-double' | 'comment', text, start, end,
//   closed }]. In "..." and @"..."@ a $(...) subexpression may hold its own quotes; it stays inside the double segment.
// ---------------------------------------------------------------------------------------------------------------------------

// Fold typographic delimiters only for boundary scans. Offsets still index
// the original text, including literal smart quotes in here-strings.
function powerShellSyntax(text, checkTime = () => {}) {
  if (text.length === 0) {
    checkTime();
    return text;
  }
  let result = '';
  for (let i = 0; i < text.length; i += 4096) {
    checkTime();
    result += text.slice(i, i + 4096).replace(/[‘’‚‛]/g, "'").replace(/[“”„]/g, '"');
  }
  return result;
}

// Consume $$ together so its second dollar cannot start a substitution.
function startsVariable(s, i) {
  return s.startsWith('$$', i) || s.startsWith('${', i);
}

function variableEnd(s, start, checkTime = () => {}) {
  if (s[start + 1] === '$') return start + 2;
  let count = 0;
  for (let k = start + 2; k < s.length; k++) {
    if ((++count & 4095) === 0) checkTime();
    if (s[k] === '`') k++;
    else if (s[k] === '}') return k + 1;
  }
  return s.length;
}

// PowerShell stops interpreting native arguments until a pipe or line break.
function nativeEnd(s, i, checkTime = () => {}) {
  if (!s.startsWith('--%', i) || !/[ \t]/.test(s[i + 3])) return i;
  // Follow continued lines back to an unescaped argument separator.
  let boundary = i;
  let count = 0;
  while (true) {
    if ((++count & 4095) === 0) checkTime();
    const prev = s[boundary - 1];
    const separator = prev === '\n' && s[boundary - 2] === '\r' ? boundary - 2 : boundary - 1;
    let start = separator;
    while (s[start - 1] === '`') start--;
    if ((separator - start) % 2 === 0) {
      if (prev !== ' ' && prev !== '\t') return i;
      break;
    }
    if (prev !== '\n') return i;
    boundary = separator - 1;
  }
  let end = i + 3;
  count = 0;
  while (end < s.length && !/[|\r\n]/.test(s[end])) {
    if ((++count & 4095) === 0) checkTime();
    end++;
  }
  return end;
}

export function tokenizePowerShell(src, splitGroups = false, arrayBody = false, checkTime = () => {}) {
  const source = String(src ?? '');
  const s = powerShellSyntax(source, checkTime);
  const n = s.length;
  const segs = [];
  let i = 0;
  let codeStart = 0;
  let iterations = 0;
  const flushCode = (end) => { if (end > codeStart) segs.push({ kind: 'code', text: source.slice(codeStart, end), start: codeStart, end, closed: true }); };
  const push = (kind, start, end, closed) => { segs.push({ kind, text: source.slice(start, end), start, end, closed }); i = end; codeStart = end; };
  const { quotedEnd, commentAt, hereAt, subexprEnd } = powerShellBoundaries(s, checkTime);
  let continuedTo = -1;
  let beforeContinuation;
  while (i < n) {
    if ((++iterations & 4095) === 0) checkTime();
    const c = s[i];
    if (c === '`') {
      // A continued line inherits the preceding argument boundary.
      const next = s[i + 1] === '\r' ? i + 2 : i + 1;
      if (s[next] === '\n') {
        if (i !== continuedTo) beforeContinuation = s[i - 1];
        continuedTo = next + 1;
        i = continuedTo;
      } else i += 2;
      continue;
    }
    if (startsVariable(s, i)) { i = variableEnd(s, i, checkTime); continue; }
    // Opt in only for callers that recursively inspect grouped arguments.
    if (splitGroups && c === '-') {
      const end = nativeEnd(s, i, checkTime);
      if (end > i) {
        flushCode(i);
        push('native', i, end, true);
        continue;
      }
    }
    const prefixed = (c === '@' || c === '$') && s[i + 1] === '(';
    const previous = i === continuedTo ? beforeContinuation : s[i - 1];
    const arrayElement = arrayBody && (!previous || /[,;\r\n]/.test(previous));
    const compactForeach = splitGroups && c === '(' && s.slice(i - 7, i).toLowerCase() === 'foreach'
      && (/(?:^|[;{}\n])\s*$/.test(s.slice(0, i - 7)) || endsAssignment.test(s.slice(0, i - 7)));
    if (splitGroups && (prefixed || (c === '(' && (compactForeach || arrayElement || /[ \t&]/.test(previous))))) {
      const end = subexprEnd(i + (prefixed ? 2 : 1), 1);
      if (s[end - 1] === ')') {
        flushCode(i);
        push('group', i, end, true);
        continue;
      }
      splitGroups = false; // Don't rescan the remaining unclosed suffix.
    }
    const here = hereAt(i);
    if (here) {
      flushCode(i);
      push(s[i + 1] === "'" ? 'here-single' : 'here-double', i, here.end, here.closed);
      continue;
    }
    if (c === "'" || c === '"') {
      flushCode(i);
      const e = quotedEnd(i);
      push(c === "'" ? 'single' : 'double', i, e < 0 ? n : e, e >= 0);
      continue;
    }
    const comment = commentAt(i, arrayBody);
    if (comment) {
      flushCode(i);
      push('comment', i, comment.end, comment.closed);
      continue;
    }
    i++;
  }
  flushCode(n);
  return segs;
}

// Only consume data operands; executable substitutions must reach the walker.
const indexOperand = /(?:-?\d+|\$[\p{L}\p{Nd}_:]+)/u.source;
const indexExpression = String.raw`\[[ \t]*${indexOperand}(?:[ \t]*[+*/%-][ \t]*${indexOperand})*[ \t]*\]`;
const targetRoot = /[ \t]*(?:\[[\p{L}\p{Nd}_.+]+(?:\[,*\])?\][ \t]*)*\$(?:[\p{L}\p{Nd}_:]+|\{[^{}\\`]+\})/u.source;
const memberName = /(?:\.[ \t]*\$(?:[\p{L}\p{Nd}_:]+|\{[^{}\\`]+\})|\.[\p{L}\p{Nd}_]+)/u.source;
const target = String.raw`${targetRoot}(?:${memberName}|${indexExpression})*[ \t]*`;
export const powerShellAssignment = String.raw`(^|[;(\n{}])(?:${target}(?:,${target})*(?:[+*/%-]|\?\?)?=)+`;
const endsAssignment = new RegExp(`${powerShellAssignment}[ \\t]*$`, 'u');

function powerShellBoundaries(s, checkTime = () => {}) {
  const n = s.length;
  const hereAt = (i, level = 0) => {
    if (s[i] !== '@' || (s[i + 1] !== "'" && s[i + 1] !== '"')) return null;
    if (!/^[ \t]*[\r\n]/.test(s.slice(i + 2, i + 64))) return null;
    const expandable = s[i + 1] === '"';
    const delimiter = `${s[i + 1]}@`;
    // A nested here-string in a subexpression owns its own terminator.
    let count = 0;
    for (let k = i + 2; k < n;) {
      if ((++count & 4095) === 0) checkTime();
      if ((s[k] === '\r' || s[k] === '\n') && s.startsWith(delimiter, k + 1)) return { end: k + 3, closed: true };
      if (expandable && startsVariable(s, k)) { k = variableEnd(s, k, checkTime); continue; }
      if (expandable && s.startsWith('$(', k)) k = subexprEnd(k + 2, level + 1);
      else if (expandable && s[k] === '`' && !/[\r\n]/.test(s[k + 1])) k += 2;
      else k++;
    }
    return { end: n, closed: false };
  };
  let expressionEnd = -1;
  // A comma separates expression values even outside @(). In a native
  // command argument it can instead be literal (e.g. git status a,#tag).
  const expressionComma = boundary => {
    let start = boundary - 1;
    let count = 0;
    while (start > 0 && !/[;|({\r\n]/.test(s[start - 1])) {
      if ((++count & 4095) === 0) checkTime();
      start--;
    }
    while (start < boundary && /[ \t]/.test(s[start])) start++;
    // Common cmdlets bind comma lists as arrays. A hyphen alone isn't
    // sufficient: native commands such as git-lfs keep literal commas.
    return /['"$\d(@[]/.test(s[start]) ||
      /^(?:Write|Out|Get|Set|New|Add|Remove|Select|Join|ForEach|Where|Invoke|Import|Export|ConvertTo|ConvertFrom|Test|Start|Read|Format|Sort|Measure)-[a-z]\w*\s/i.test(s.slice(start, boundary));
  };
  const commentAt = (i, arrayBody) => {
    const block = s.startsWith('<#', i);
    if (!block && s[i] !== '#') return null;
    // Both comment forms require a boundary. Skip continued newlines,
    // but treat escaped separators as part of the preceding argument.
    let boundary = i;
    let count = 0;
    while (boundary > 0) {
      if ((++count & 4095) === 0) checkTime();
      if (boundary === expressionEnd) break;
      const prev = s[boundary - 1];
      // An assignment starts an expression; '=' inside a native argument does not.
      if (prev === '=' && endsAssignment.test(s.slice(0, boundary))) break;
      if (!/[\s;|&({]/.test(prev) && !(prev === ',' && (arrayBody || expressionComma(boundary)))) return null;
      const separator = prev === '\n' && s[boundary - 2] === '\r' ? boundary - 2 : boundary - 1;
      let start = separator;
      while (s[start - 1] === '`') start--;
      if ((separator - start) % 2 === 0) break;
      if (prev !== '\n') return null;
      boundary = separator - 1;
    }
    // PowerShell block comments do not nest: the first #> closes the comment, and a <# inside it is text.
    if (block) {
      let close = i + 2;
      let closeCount = 0;
      while (close < n && !(s[close] === '#' && s[close + 1] === '>')) {
        if ((++closeCount & 4095) === 0) checkTime();
        close++;
      }
      return close >= n ? { end: n, closed: false } : { end: close + 2, closed: true };
    }
    let end = i + 1;
    let lineCount = 0;
    while (end < n && s[end] !== '\r' && s[end] !== '\n') {
      if ((++lineCount & 4095) === 0) checkTime();
      end++;
    }
    return { end, closed: true };
  };
  // A quoted assignment value ends an expression token, unlike a quoted
  // fragment inside a native argument. Both quote styles allow doubled quotes.
  const quotedEnd = (j, level = 0) => {
    let k = j + 1;
    let count = 0;
    while (k < n) {
      if ((++count & 4095) === 0) checkTime();
      const c = s[k];
      if (c === s[j]) {
        if (s[k + 1] === c) { k += 2; continue; }
        if (/[<#]/.test(s[k + 1]) && endsAssignment.test(s.slice(0, j))) expressionEnd = k + 1;
        return k + 1;
      }
      if (s[j] === "'") { k++; continue; }
      if (c === '`') { k += 2; continue; }
      if (startsVariable(s, k)) { k = variableEnd(s, k, checkTime); continue; }
      if (c === '$' && s[k + 1] === '(') { k = subexprEnd(k + 2, level + 1); continue; }
      k++;
    }
    return -1;
  };
  // End index (after ')') of code starting at j inside $( ... ).
  const subexprEnd = (j, level) => {
    if (level > MAX_NESTING) return n;
    const arrays = [s[j - 2] === '@'];
    let k = j;
    let count = 0;
    while (k < n) {
      if ((++count & 4095) === 0) checkTime();
      const c = s[k];
      if (c === '`') { k += 2; continue; }
      if (startsVariable(s, k)) { k = variableEnd(s, k, checkTime); continue; }
      const here = hereAt(k, level);
      if (here) { k = here.end; continue; }
      if (c === "'" || c === '"') { const e = quotedEnd(k, level); k = e < 0 ? n : e; continue; }
      const end = nativeEnd(s, k, checkTime);
      if (end > k) { k = end; continue; }
      const comment = commentAt(k, arrays.at(-1));
      if (comment) { k = comment.end; continue; }
      if (c === '(') arrays.push(s[k - 1] === '@');
      else if (c === ')') {
        arrays.pop();
        if (!arrays.length) return k + 1;
      }
      k++;
    }
    return n;
  };
  return { quotedEnd, subexprEnd, commentAt, hereAt };
}

// Keep variables separate from literal text and executable $() bodies.
export function mapPowerShellString(text, literal, expression, variable) {
  const { subexprEnd } = powerShellBoundaries(powerShellSyntax(text));
  const simpleVariable = /\$[\p{L}\p{Nd}_:]+/uy;
  let result = '';
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') { i++; continue; }
    if (text[i] !== '$') continue;
    simpleVariable.lastIndex = i;
    const simple = simpleVariable.test(text);
    if (simple || startsVariable(text, i)) {
      const end = simple ? simpleVariable.lastIndex : variableEnd(text, i);
      result += literal(text.slice(start, i)) + variable(text.slice(i, end));
      start = end;
      i = end - 1;
      continue;
    }
    if (!text.startsWith('$(', i)) continue;
    const end = subexprEnd(i + 2, 1);
    if (text[end - 1] !== ')') break;
    result += literal(text.slice(start, i)) + expression(text.slice(i + 2, end - 1));
    start = end;
    i = end - 1;
  }
  return result + literal(text.slice(start));
}
