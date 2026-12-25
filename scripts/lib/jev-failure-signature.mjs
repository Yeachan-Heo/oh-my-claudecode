// Failure-signature helpers for the PostToolUseFailure hook (post-tool-use-failure.mjs).
//
// failureSignature: the first non-empty line of the error with volatile details masked (temp
// paths, UUIDs, datetimes, times of day, epoch milliseconds, long hex such as hashes or message
// ids, and any remaining numbers), cut to SIGNATURE_MAX characters. A Claude Code `Exit code N`
// first line keeps its exit code and takes the next line (the output) as well. Two errors of one
// retry loop share a signature; line numbers, timestamps and temp paths do not change it.
//
// errorSeriesKey: the series key of the repeated-failure counter. A plain error keys
// (tool, signature hash); an `Exit code N` failure of a shell command keys (tool, signature hash,
// command hash), because the exit code and the output do not tell which command failed; a mutating
// shell command (rm, mv, sed -i, tee, git apply) with a recognized target path keys (tool, path
// hash) instead, so the same file caught in a retry loop by different methods is one series.
// Hashes are 16 hex characters of sha256; neither the error text nor the path ever reaches the
// state file (privacy: only hashes are persisted).
import { createHash } from 'node:crypto';
import { tokenizeBash, tokenizePowerShell } from './shell-parse.mjs';

export const SIGNATURE_MAX = 200; // cut length of the masked signature
export const DEFAULT_NUDGE_THRESHOLD = 3; // series repetition that fires the nudge
export const DEFAULT_FINAL_THRESHOLD = 4; // series repetition that fires the final state
// A failure more than this long after the previous one of its series starts a new series.
export const SERIES_WINDOW_MS = 30 * 60 * 1000;

const hash16 = (text) => createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16);

const EXIT_CODE_LINE = /^(?:Error: )?Exit code (\d+)$/i; // a failed shell call: `Exit code N`

const nonEmptyLines = (error) => String(error ?? '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l);

const isExitCodeError = (error) => EXIT_CODE_LINE.test(nonEmptyLines(error)[0] ?? '');

// The text of a shell tool input: a string, or the {command} of a Bash/PowerShell input.
const commandText = (toolInput) => {
  if (typeof toolInput === 'string') return toolInput;
  return toolInput && typeof toolInput === 'object' && typeof toolInput.command === 'string' ? toolInput.command : '';
};

// Collapse runs of whitespace the shell ignores (outside quotes and not escaped by the shell's
// escape character: backslash for Bash, backtick for PowerShell), while keeping quoted or escaped
// whitespace verbatim, so `grep -F 'foo  bar' file` and `grep -F 'foo bar' file` stay different
// commands.
const collapseShellWhitespace = (command, shell = 'Bash') => {
  const escapeChar = shell === 'PowerShell' ? '`' : '\\';
  const stack = [{ quote: 'none', paren: false, start: 0 }]; // `$(` opens a plain shell context until `)`
  const literalSpans = new Map();
  const unquotedHeredocSpans = new Map();
  const backtickHeredocSpans = new Set();
  const heredocCloserSpans = new Map();
  const globSpans = new Map();
  const commentSpans = new Map();
  const arrayAssignmentOpens = new Map();
  const assignmentSubscripts = new Map();
  let assignmentSubscriptRanges = null;
  const compoundBodyOpens = new Map();
  const casePatternOpens = new Set();
  const caseArmClosers = new Set();
  const regexOperatorPositions = new Set();
  const conditionalOpenPositions = new Set();
  const conditionalClosePositions = new Set();
  const subshellOpens = new Set();
  const conditionalCloseEnds = new Map();
  const arithmeticSpans = new Map();
  const arithmeticBaseDepths = new Map();
  const functionHeaderPadding = new Set();
  const skipSubstitution = (start, limit) => {
    if (command[start] === '`') {
      let j = start + 1;
      while (j < limit) {
        if (command[j] === '\\') {
          j += 2;
          continue;
        }
        if (command[j] === '`') return j + 1;
        j++;
      }
      return limit;
    }
    const opener = command[start + 1];
    const closer = opener === '(' ? ')' : '}';
    const executable = opener === '(';
    let j = start + 2;
    let depth = 1;
    let wordStart = true;
    let commandStart = true;
    const caseStates = [];
    while (j < limit) {
      if (literalSpans.has(j)) {
        j = literalSpans.get(j);
        wordStart = false;
        commandStart = false;
        continue;
      }
      if (heredocCloserSpans.has(j)) {
        j = heredocCloserSpans.get(j);
        wordStart = false;
        commandStart = false;
        continue;
      }
      const c = command[j];
      if (executable && c === '#' && wordStart) {
        const newline = command.indexOf('\n', j);
        j = newline === -1 || newline >= limit ? limit : newline + 1;
        wordStart = true;
        commandStart = true;
        continue;
      }
      if (c === '\\') {
        j += 2;
        wordStart = false;
        commandStart = false;
        continue;
      }
      if (c === "'") {
        j++;
        while (j < limit && command[j] !== "'") j++;
        j++;
        wordStart = false;
        commandStart = false;
        continue;
      }
      if (c === '"') {
        j++;
        while (j < limit) {
          if (command[j] === '\\') {
            j += 2;
            continue;
          }
          if (command[j] === '`' || (command[j] === '$' && (command[j + 1] === '(' || command[j + 1] === '{'))) {
            j = skipSubstitution(j, limit);
            continue;
          }
          if (command[j] === '"') {
            j++;
            break;
          }
          j++;
        }
        wordStart = false;
        commandStart = false;
        continue;
      }
      if (c === '$' && command[skipAssignmentContinuations(j + 1)] === "'") {
        j = skipAssignmentContinuations(j + 1) + 1;
        while (j < limit) {
          if (command[j] === '\\') {
            j += 2;
            continue;
          }
          if (command[j] === "'") {
            j++;
            break;
          }
          j++;
        }
        wordStart = false;
        commandStart = false;
        continue;
      }
      if (c === '`' || (c === '$' && (command[j + 1] === '(' || command[j + 1] === '{'))) {
        j = skipSubstitution(j, limit);
        wordStart = false;
        commandStart = false;
        continue;
      }
      if (executable && /[A-Za-z_]/.test(c)) {
        let end = j;
        while (end < limit && /[A-Za-z0-9_]/.test(command[end])) end++;
        const word = command.slice(j, end);
        const topCase = caseStates[caseStates.length - 1];
        if (commandStart && word === 'case') {
          caseStates.push({ phase: 'subject' });
        } else if (topCase?.phase === 'subject' && word === 'in') {
          topCase.phase = 'pattern';
        } else if (topCase && word === 'esac') {
          caseStates.pop();
        }
        j = end;
        wordStart = false;
        commandStart = false;
        continue;
      }
      if (executable && c === ';' && /^[;&]/.test(command[j + 1] ?? '')) {
        const topCase = caseStates[caseStates.length - 1];
        if (topCase) topCase.phase = 'pattern';
        let end = j + 1;
        while (end < limit && (command[end] === ';' || command[end] === '&')) end++;
        j = end;
        wordStart = true;
        commandStart = true;
        continue;
      }
      if (c === opener) {
        depth++;
        j++;
        wordStart = true;
        commandStart = true;
        continue;
      }
      if (c === closer) {
        const topCase = caseStates[caseStates.length - 1];
        if (executable && topCase?.phase === 'pattern') {
          topCase.phase = 'body';
          j++;
          wordStart = true;
          commandStart = true;
          continue;
        }
        depth--;
        j++;
        if (depth === 0) return j;
        wordStart = true;
        if (executable) commandStart = true;
        continue;
      }
      if (executable) {
        wordStart = /[\s;|&<>()]/.test(c);
        if (c === '\n' || c === ';' || c === '|' || c === '&') commandStart = true;
        else if (c !== ' ' && c !== '\t') commandStart = false;
      }
      j++;
    }
    return limit;
  };
  const skipAssignmentContinuations = (pos) => {
    let i = pos;
    while (command[i] === '\\' && command[i + 1] === '\n') i += 2;
    return i;
  };
  const findAssignmentSubscriptEnd = (open, limit) => {
    let depth = 1;
    let j = open + 1;
    for (; j < limit; j++) {
      const d = command[j];
      if (d === '\\') {
        j++;
        continue;
      }
      if (d === '$' && command[skipAssignmentContinuations(j + 1)] === "'") {
        j = skipAssignmentContinuations(j + 1) + 1;
        while (j < limit) {
          if (command[j] === '\\') {
            j += 2;
            continue;
          }
          if (command[j] === "'") break;
          j++;
        }
        continue;
      }
      if (d === '`' || (d === '$' && (command[j + 1] === '(' || command[j + 1] === '{'))) {
        j = skipSubstitution(j, limit) - 1;
        continue;
      }
      if (d === "'") {
        j++;
        while (j < limit && command[j] !== "'") j++;
        continue;
      }
      if (d === '"') {
        j++;
        while (j < limit) {
          if (command[j] === '\\') {
            j += 2;
            continue;
          }
          if (command[j] === '`' || (command[j] === '$' && (command[j + 1] === '(' || command[j + 1] === '{'))) {
            j = skipSubstitution(j, limit);
            continue;
          }
          if (command[j] === '"') break;
          j++;
        }
        continue;
      }
      if (d === '[') depth++;
      else if (d === ']') {
        depth--;
        if (depth === 0) break;
      }
    }
    return j < limit && command[j] === ']' ? j : -1;
  };
  const collectBracketMatches = (from, outerEnd, limit) => {
    const stack = [];
    const matches = [];
    for (let k = from; k < outerEnd; k++) {
      const c = command[k];
      if (c === '\\') {
        k++;
        continue;
      }
      if (c === '$' && command[skipAssignmentContinuations(k + 1)] === "'") {
        k = skipAssignmentContinuations(k + 1) + 1;
        while (k < limit) {
          if (command[k] === '\\') {
            k += 2;
            continue;
          }
          if (command[k] === "'") break;
          k++;
        }
        continue;
      }
      if (c === '`' || (c === '$' && (command[k + 1] === '(' || command[k + 1] === '{'))) {
        k = skipSubstitution(k, limit) - 1;
        continue;
      }
      if (c === "'") {
        k++;
        while (k < limit && command[k] !== "'") k++;
        continue;
      }
      if (c === '"') {
        k++;
        while (k < limit) {
          if (command[k] === '\\') {
            k += 2;
            continue;
          }
          if (command[k] === '`' || (command[k] === '$' && (command[k + 1] === '(' || command[k + 1] === '{'))) {
            k = skipSubstitution(k, limit);
            continue;
          }
          if (command[k] === '"') break;
          k++;
        }
        continue;
      }
      if (c === '[') stack.push(k);
      else if (c === ']' && stack.length > 0) matches.push([stack.pop(), k]);
    }
    matches.sort((a, b) => a[0] - b[0]);
    return matches;
  };
  const markAssignmentSubscripts = (start, end) => {
    let lastEnd = -1;
    for (const [open, close] of collectBracketMatches(start + 1, end - 1, end)) {
      if (open <= lastEnd) continue;
      let after = skipAssignmentContinuations(close + 1);
      if (command[after] === '+') after = skipAssignmentContinuations(after + 1);
      if (command[after] === '=') assignmentSubscripts.set(open, close);
      lastEnd = close;
    }
  };
  const inAssignmentSubscript = (index) => {
    if (assignmentSubscriptRanges === null) {
      const ranges = [];
      const sorted = [...assignmentSubscripts.entries()].sort((a, b) => a[0] - b[0]);
      for (const [start, end] of sorted) {
        const last = ranges[ranges.length - 1];
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else ranges.push([start, end]);
      }
      assignmentSubscriptRanges = ranges;
    }
    let lo = 0;
    let hi = assignmentSubscriptRanges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const [start, end] = assignmentSubscriptRanges[mid];
      if (index < start) hi = mid - 1;
      else if (index > end) lo = mid + 1;
      else return true;
    }
    return false;
  };
  if (shell === 'PowerShell') {
    try {
      for (const segment of tokenizePowerShell(command)) {
        if ((segment.kind === 'here-single' || segment.kind === 'here-double') && segment.end > segment.start) {
          literalSpans.set(segment.start, segment.end);
        } else if (segment.kind === 'comment' && segment.end > segment.start) {
          commentSpans.set(segment.start, segment.end);
        }
      }
    } catch {
      // Unreadable shell text is still normalized as plain words.
    }
  } else {
    try {
      const parsed = tokenizeBash(command);
      if (parsed.errors.some((error) => error.kind === 'ambiguous' && error.what === '<<'
        && command[skipAssignmentContinuations(error.start + 1)] === '<'
        && skipAssignmentContinuations(error.start + 1) > error.start + 1)) return command;
      const logicalHeredocEnd = (heredoc, start = heredoc.start) => {
        let pos = start;
        let lineStart = pos;
        let line = '';
        while (pos < command.length) {
          const ch = command[pos];
          if (!heredoc.quoted && ch === '\\') {
            let runEnd = pos;
            while (runEnd < command.length && command[runEnd] === '\\') runEnd++;
            const run = runEnd - pos;
            if (run % 2 === 1 && command[runEnd] === '\n') {
              line += '\\'.repeat(run - 1);
              pos = runEnd + 1;
              continue;
            }
            line += '\\'.repeat(run);
            pos = runEnd;
            continue;
          }
          if (ch === '\n') {
            const logicalLine = heredoc.strip ? line.replace(/^\t+/, '') : line;
            if (logicalLine === heredoc.delimiter) return lineStart;
            line = '';
            pos++;
            lineStart = pos;
            continue;
          }
          line += ch;
          pos++;
        }
        return command.length;
      };
      const closingHeredocLineEnd = (start, quoted) => {
        if (quoted) {
          const newline = command.indexOf('\n', start);
          return newline === -1 ? command.length : newline + 1;
        }
        let pos = start;
        while (pos < command.length) {
          const ch = command[pos];
          if (ch === '\\') {
            let runEnd = pos;
            while (runEnd < command.length && command[runEnd] === '\\') runEnd++;
            const run = runEnd - pos;
            if (run % 2 === 1 && command[runEnd] === '\n') {
              pos = runEnd + 1;
              continue;
            }
            pos = runEnd;
            continue;
          }
          if (ch === '\n') return pos + 1;
          pos++;
        }
        return command.length;
      };
      let pendingHeredocStart = -1;
      for (const heredoc of parsed.heredocs) {
        const hStart = pendingHeredocStart >= 0 && (heredoc.redirStart ?? heredoc.start) < pendingHeredocStart
          ? pendingHeredocStart
          : heredoc.start;
        const hEnd = logicalHeredocEnd(heredoc, hStart);
        if (hEnd > hStart) {
          literalSpans.set(hStart, hEnd);
          if (!heredoc.quoted) unquotedHeredocSpans.set(hStart, hEnd);
        }
        const nextStart = closingHeredocLineEnd(hEnd, heredoc.quoted);
        if (hEnd < nextStart) heredocCloserSpans.set(hEnd, nextStart);
        pendingHeredocStart = nextStart;
      }
      const joinedLiteral = (token) => (token.type === 'word'
        && token.parts?.length > 0 && token.parts.every((p) => p.kind === 'lit')
        ? token.parts.map((p) => p.text ?? '').join('') : null);
      const separatorOps = new Set([';', '&', '&&', '||', '|', '|&', '(', ')', '\n']);
      const commandPrefixWords = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', 'time', '{']);
      const hasUnescapedNewline = (from, to) => {
        for (let k = from; k < to; k++) {
          if (command[k] !== '\n') continue;
          let backslashes = 0;
          for (let b = k - 1; b >= from && command[b] === '\\'; b--) backslashes++;
          if (backslashes % 2 === 0) return true;
        }
        return false;
      };
      const scanList = (list, toCommand) => {
        const cases = [];
        let conditionalDepth = 0;
        let conditionalRegexActive = false;
        let conditionalRegexDepth = 0;
        let functionHeader = false;
        let timePrefix = false;
        let coprocPrefix = false;
        let atCommandStart = true;
        let afterRedirection = false;
        let directAssignmentClose = -1;
        let functionBodyStart = -1;
        let prevEnd = -1;
        for (let ti = 0; ti < list.length; ti++) {
          const token = list[ti];
          const startAbs = toCommand(token.start);
          const endAbs = toCommand(token.end);
          const redirectionTarget = afterRedirection;
          afterRedirection = token.type === 'redir';
          if (prevEnd >= 0 && startAbs > prevEnd && hasUnescapedNewline(prevEnd, startAbs)) atCommandStart = true;
          prevEnd = endAbs;
          const open = cases[cases.length - 1];
          if (token.type === 'word') {
            const directAssignmentTail = startAbs <= directAssignmentClose;
            let assignmentPrefix = false;
            if (atCommandStart && !redirectionTarget && !directAssignmentTail) {
              let nameEnd = startAbs;
              while (nameEnd < command.length) {
                if (command[nameEnd] === '\\' && command[nameEnd + 1] === '\n') {
                  nameEnd += 2;
                  continue;
                }
                if (!/[A-Za-z0-9_]/.test(command[nameEnd])) break;
                nameEnd++;
              }
              let headerEnd = nameEnd;
              while (command[headerEnd] === '\\' && command[headerEnd + 1] === '\n') headerEnd += 2;
              if (nameEnd > startAbs) {
                if (command[headerEnd] === '[') {
                  const close = findAssignmentSubscriptEnd(headerEnd, command.length);
                  if (close >= 0) {
                    let after = skipAssignmentContinuations(close + 1);
                    if (command[after] === '+') after = skipAssignmentContinuations(after + 1);
                    if (command[after] === '=') {
                      assignmentSubscripts.set(headerEnd, close);
                      assignmentPrefix = true;
                      directAssignmentClose = close;
                    }
                  }
                } else {
                  let after = headerEnd;
                  if (command[after] === '+') after = skipAssignmentContinuations(after + 1);
                  assignmentPrefix = command[after] === '=';
                }
              }
            }
            const lit = joinedLiteral(token);
            if (functionBodyStart >= 0) {
              if (lit === '{') {
                for (let k = functionBodyStart; k < startAbs; k++) {
                  if (command[k] === '\n') functionHeaderPadding.add(k);
                }
              }
              functionBodyStart = -1;
            }
            if (functionHeader && lit !== '{') functionBodyStart = endAbs;
            if (redirectionTarget || directAssignmentTail) {
              // Redirection targets and split assignment tails keep command-prefix context.
            } else if (lit === ']]' && conditionalDepth > 0 && conditionalRegexDepth === 0) {
              conditionalClosePositions.add(startAbs);
              conditionalCloseEnds.set(startAbs, endAbs);
              conditionalDepth--;
              conditionalRegexActive = false;
              conditionalRegexDepth = 0;
              atCommandStart = false;
            } else if (conditionalDepth > 0 && joinedLiteral(token) === '=~') {
              regexOperatorPositions.add(startAbs);
              conditionalRegexActive = true;
              conditionalRegexDepth = 0;
              atCommandStart = false;
            } else if (conditionalDepth > 0) {
              atCommandStart = false; // conditional operands are not shell keywords
            } else if (open?.phase === 'subject') {
              open.phase = 'await-in';
              atCommandStart = false;
            } else if (open?.phase === 'await-in') {
              if (lit === 'in') open.phase = 'pattern';
              atCommandStart = false;
            } else if (open?.phase === 'pattern') {
              if (lit === 'esac') cases.pop();
              atCommandStart = false;
            } else if (atCommandStart && lit === 'case') {
              cases.push({ phase: 'subject' });
              atCommandStart = false;
            } else if (atCommandStart && lit === 'esac') {
              cases.pop();
              atCommandStart = false;
            } else if (atCommandStart && lit === 'function') {
              functionHeader = true;
              atCommandStart = false;
            } else if (functionHeader && lit === '{') {
              functionHeader = false;
              compoundBodyOpens.set(startAbs, endAbs);
              atCommandStart = true; // the function body starts a fresh command
            } else if (functionHeader && lit === '[[') {
              functionHeader = false;
              timePrefix = false;
              coprocPrefix = false;
              conditionalOpenPositions.add(startAbs);
              conditionalDepth++;
              conditionalRegexActive = false;
              conditionalRegexDepth = 0;
              atCommandStart = false;
            } else if (functionHeader && lit === 'case') {
              functionHeader = false;
              cases.push({ phase: 'subject' });
              atCommandStart = false;
            } else if (functionHeader && lit && (lit === 'if' || lit === 'while' || lit === 'until' || lit === 'for' || lit === 'select')) {
              functionHeader = false;
              atCommandStart = true; // the compound body starts a fresh command
            } else if (atCommandStart && lit === 'time') {
              coprocPrefix = false;
              timePrefix = true;
              atCommandStart = true;
            } else if (atCommandStart && timePrefix && (lit === '-p' || lit === '--')) {
              atCommandStart = true;
            } else if (atCommandStart && lit === 'coproc') {
              timePrefix = false;
              coprocPrefix = true;
              atCommandStart = true;
            } else if (atCommandStart && lit === '[[') {
              timePrefix = false;
              coprocPrefix = false;
              conditionalOpenPositions.add(startAbs);
              conditionalDepth++;
              conditionalRegexActive = false;
              conditionalRegexDepth = 0;
              atCommandStart = false;
            } else if (atCommandStart && lit && commandPrefixWords.has(lit)) {
              if (lit !== 'time') timePrefix = false;
              coprocPrefix = false;
              compoundBodyOpens.set(startAbs, endAbs);
              atCommandStart = true;
            } else if (atCommandStart && coprocPrefix) {
              const nextToken = list[ti + 1];
              const nextLit = nextToken ? joinedLiteral(nextToken) : null;
              coprocPrefix = false;
              atCommandStart = (nextToken?.type === 'op' && nextToken.value === '(')
                || nextLit === '{' || nextLit === '[[' || nextLit === 'time' || nextLit === 'coproc'
                || nextLit === 'if' || nextLit === 'while' || nextLit === 'until'
                || nextLit === 'for' || nextLit === 'select' || nextLit === 'case' || nextLit === '!';
            } else if (assignmentPrefix) {
              atCommandStart = true;
            } else {
              timePrefix = false;
              coprocPrefix = false;
              atCommandStart = false;
            }
            const parts = token.parts ?? [];
            for (let p = 0; p < parts.length; p++) {
              const prev = p > 0 ? parts[p - 1] : null;
              const isArrayAssignment = parts[p].kind === 'group'
                && prev?.kind === 'lit' && (prev.text ?? '').endsWith('=');
              visitPart(parts[p], toCommand, isArrayAssignment);
            }
          } else if (token.type === 'op') {
            const opIndex = toCommand(token.start);
            if (opIndex > directAssignmentClose) {
              if (token.value === ')' && list[ti - 1]?.type === 'op' && list[ti - 1].value === '(') {
                functionBodyStart = endAbs;
              } else if (!(token.value === '\n' && functionBodyStart >= 0)) {
                functionBodyStart = -1;
              }
              if (functionHeader && token.value === '(') functionHeader = false;
              if (conditionalDepth > 0) {
              if (conditionalRegexActive) {
                if (token.value === '(') conditionalRegexDepth++;
                else if (token.value === ')' && conditionalRegexDepth > 0) conditionalRegexDepth--;
              }
              atCommandStart = false;
            } else if (open?.phase === 'pattern') {
              if (token.value === '(') casePatternOpens.add(opIndex);
              else if (token.value === ')') {
                caseArmClosers.add(opIndex);
                open.phase = 'body';
                atCommandStart = true;
              } else {
                atCommandStart = false;
              }
            } else if (open?.phase === 'body' && (token.value === ';;' || token.value === ';&' || token.value === ';;&')) {
              open.phase = 'pattern';
              atCommandStart = false;
            } else if (token.value === '(' && atCommandStart) {
              subshellOpens.add(opIndex);
              atCommandStart = true; // the subshell body starts a fresh command
              } else if (separatorOps.has(token.value)) {
                atCommandStart = true;
              } else if (token.value === ';;' || token.value === ';&' || token.value === ';;&') {
                atCommandStart = false;
              }
            }
          } else {
            visitPart(token, toCommand, false);
          }
        }
      };
      const visitPart = (part, toCommand, isArrayAssignment = false) => {
        if (!part || typeof part !== 'object') return;
        if (part.kind === 'arith' && part.end > part.start) {
          arithmeticSpans.set(toCommand(part.start), toCommand(part.end));
        }
        if (part.kind === 'group' && part.end > part.start) {
          if (isArrayAssignment) {
            arrayAssignmentOpens.set(toCommand(part.start), toCommand(part.end) - 1);
            markAssignmentSubscripts(toCommand(part.start), toCommand(part.end));
          } else {
            globSpans.set(toCommand(part.start), toCommand(part.end));
          }
        }
        if (part.kind === 'backtick' && Array.isArray(part.tokens)) {
          const text = part.text ?? '';
          const map = new Array(text.length + 1);
          const rawStarts = new Array(text.length + 1);
          let outLength = 0;
          for (let k = 0; k < text.length; k++) {
            if (text[k] === '\\' && k + 1 < text.length && '`\\$'.includes(text[k + 1])) {
              map[outLength] = toCommand(part.start + 1 + k + 1);
              rawStarts[outLength] = toCommand(part.start + 1 + k);
              outLength++;
              k++;
            } else {
              map[outLength] = toCommand(part.start + 1 + k);
              rawStarts[outLength] = map[outLength];
              outLength++;
            }
          }
          map[outLength] = toCommand(part.start + 1 + text.length);
          rawStarts[outLength] = map[outLength];
          const childToCommand = (pos) => map[Math.min(Math.max(pos, 0), outLength)];
          for (const heredoc of part.heredocs ?? []) {
            if (heredoc.end > heredoc.start) {
              const hStart = rawStarts[Math.min(heredoc.start, outLength)];
              const hEnd = rawStarts[Math.min(heredoc.end, outLength)];
              literalSpans.set(hStart, hEnd);
              if (!heredoc.quoted) {
                unquotedHeredocSpans.set(hStart, hEnd);
                backtickHeredocSpans.add(hStart);
              }
            }
            for (const heredocPart of heredoc.parts ?? []) visitPart(heredocPart, childToCommand, false);
          }
          scanList(part.tokens, childToCommand);
        } else {
          if (Array.isArray(part.tokens)) scanList(part.tokens, toCommand);
          for (const heredoc of part.heredocs ?? []) {
            if (heredoc.end > heredoc.start) {
              const hStart = toCommand(heredoc.start);
              const hEnd = toCommand(heredoc.end);
              literalSpans.set(hStart, hEnd);
              if (!heredoc.quoted) unquotedHeredocSpans.set(hStart, hEnd);
            }
            for (const heredocPart of heredoc.parts ?? []) visitPart(heredocPart, toCommand, false);
          }
        }
        if (Array.isArray(part.parts)) for (const nested of part.parts) visitPart(nested, toCommand, false);
      };
      for (const heredoc of parsed.heredocs) {
        for (const heredocPart of heredoc.parts ?? []) visitPart(heredocPart, (pos) => pos, false);
      }
      scanList(parsed.tokens, (pos) => pos);
    } catch {
      // Unreadable shell text is still normalized as plain words.
    }
  }
  for (const [spanStart, spanEnd] of arithmeticSpans) {
    const dollarBracket = command[spanStart] === '$' && command[spanStart + 1] === '[';
    const contentStart = spanStart + (command[spanStart] === '$' && command[spanStart + 1] === '(' ? 3 : 2);
    const contentEnd = spanEnd - (dollarBracket ? 1 : 2);
    let lastEnd = -1;
    for (const [open, close] of collectBracketMatches(contentStart, contentEnd, contentEnd)) {
      if (open <= lastEnd) continue;
      assignmentSubscripts.set(open, close);
      lastEnd = close;
    }
  }
  const arithmeticSpanList = [...arithmeticSpans.entries()]
    .map(([start, end]) => ({ start, end }))
    .sort((a, b) => a.start - b.start);
  let arithmeticSpanIndex = 0;
  const activeArithmeticSpans = [];
  const trimRegexPadding = (text) => {
    let start = 0;
    let end = text.length;
    while (start < end && (text[start] === ' ' || text[start] === '\t' || text[start] === '\n')) start++;
    while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t' || text[end - 1] === '\n')) {
      let backslashes = 0;
      for (let k = end - 2; k >= start && text[k] === '\\'; k--) backslashes++;
      if (backslashes % 2 === 1) break; // an escaped blank is regex data, not padding
      end--;
    }
    return text.slice(start, end);
  };
  const unescapeBacktickChild = (raw) => {
    let result = '';
    for (let k = 0; k < raw.length; k++) {
      if (raw[k] === '\\' && k + 1 < raw.length && '`\\$'.includes(raw[k + 1])) {
        result += raw[k + 1];
        k++;
      } else {
        result += raw[k];
      }
    }
    return result;
  };
  const normalizeChild = (raw) => {
    let normalized = collapseShellWhitespace(raw, shell);
    if (/^[ \t\n]/.test(raw) && normalized.startsWith('(')) {
      normalized = (raw[0] === '\n' ? '\n' : ' ') + normalized;
    }
    return normalized;
  };
  const normalizeArithmeticChild = (raw) => {
    const normalized = collapseShellWhitespace('$(' + raw + ')', shell);
    return normalized.slice(2, -1);
  };
  const normalizeBacktickChild = (raw) => normalizeChild(unescapeBacktickChild(raw));
  // Pattern operands (`#`, `%`, `/`, `^`, `,`) treat single quotes as quoting even inside a
  // double-quoted expansion, while value operands (`:-` and friends) keep them literal.
  const parseParameterHeader = (start, end = command.length) => {
    let k = start;
    const skipLineContinuations = () => {
      while (k + 1 < end && command[k] === '\\' && command[k + 1] === '\n') k += 2;
    };
    skipLineContinuations();
    if (k >= end) return { operator: undefined, subscriptStart: -1, subscriptEnd: -1 };
    const first = command[k];
    if (first === '#' || first === '!') {
      let next = k + 1;
      while (next + 1 < end && command[next] === '\\' && command[next + 1] === '\n') next += 2;
      if (next < end && command[next] !== '}' && !'#%/:,-=?+'.includes(command[next])) {
        k = next;
        skipLineContinuations();
      }
    }
    skipLineContinuations();
    if (k >= end) return { operator: undefined, subscriptStart: -1, subscriptEnd: -1 };
    const lead = command[k];
    if (/[A-Za-z_]/.test(lead)) {
      k++;
      while (true) {
        skipLineContinuations();
        if (k < end && /[A-Za-z0-9_]/.test(command[k])) k++;
        else break;
      }
    } else if (/[0-9]/.test(lead)) {
      k++;
      while (true) {
        skipLineContinuations();
        if (k < end && /[0-9]/.test(command[k])) k++;
        else break;
      }
    } else {
      k++;
      skipLineContinuations();
    }
    skipLineContinuations();
    let subscriptStart = -1;
    let subscriptEnd = -1;
    if (command[k] === '[') {
      subscriptStart = k;
      let depth = 0;
      let quote = null;
      let closed = false;
      for (; k < end; k++) {
        const ch = command[k];
        if (quote === 'single') {
          if (ch === "'") quote = null;
          continue;
        }
        if (quote === 'double') {
          if (ch === '\\') {
            k++;
            continue;
          }
          if (ch === '`' || (ch === '$' && (command[k + 1] === '(' || command[k + 1] === '{'))) {
            k = skipSubstitution(k, end) - 1;
            continue;
          }
          if (ch === '"') quote = null;
          continue;
        }
        if (ch === '$' && command[skipAssignmentContinuations(k + 1)] === "'") {
          k = skipAssignmentContinuations(k + 1) + 1;
          while (k < end) {
            if (command[k] === '\\') {
              k += 2;
              continue;
            }
            if (command[k] === "'") break;
            k++;
          }
          continue;
        }
        if (ch === '`' || (ch === '$' && (command[k + 1] === '(' || command[k + 1] === '{'))) {
          k = skipSubstitution(k, end) - 1;
          continue;
        }
        if (ch === '\\') {
          k++;
          continue;
        }
        if (ch === "'") {
          quote = 'single';
          continue;
        }
        if (ch === '"') {
          quote = 'double';
          continue;
        }
        if (ch === '[') depth++;
        else if (ch === ']') {
          depth--;
          if (depth === 0) {
            closed = true;
            k++;
            break;
          }
        }
      }
      if (closed) subscriptEnd = k - 1;
      else subscriptStart = -1;
      skipLineContinuations();
    }
    return { operator: command[k], subscriptStart, subscriptEnd };
  };
  const isPatternOperator = (operator) => operator === '#' || operator === '%'
    || operator === '/' || operator === '^' || operator === ',';
  const inParameterSubscript = (frame, index) => frame.paramSubscriptStart >= 0
    && index >= frame.paramSubscriptStart && index <= frame.paramSubscriptEnd;
  const parameterFrameFields = (start) => {
    const header = parseParameterHeader(start);
    return {
      paramPattern: isPatternOperator(header.operator),
      paramSubscriptStart: header.subscriptStart,
      paramSubscriptEnd: header.subscriptEnd,
    };
  };
  const childParameterFrameFields = (start, parent, at) => {
    const fields = parameterFrameFields(start);
    if (parent && (parent.paramPattern === true || inParameterSubscript(parent, at))) fields.paramPattern = true;
    return fields;
  };
  const normalizeSubstitutionChild = (opener, close) => {
    const raw = command.slice(opener.index + 1, close);
    return opener.ch === '(' && command[opener.index + 1] === '('
      ? normalizeArithmeticChild(raw)
      : normalizeChild(raw);
  };
  const normalizeParameterChildren = (start, end, enclosingQuote = null) => {
    let result = '';
    let quote = null;
    const outerDouble = enclosingQuote === 'double';
    const header = parseParameterHeader(start, end);
    const patternOperand = isPatternOperator(header.operator);
    const inSubscript = (index) => header.subscriptStart >= 0
      && index >= header.subscriptStart && index <= header.subscriptEnd;
    let k = start;
    while (k < end) {
      const c = command[k];
      if (quote === 'single') {
        result += c;
        if (c === "'") quote = null;
        k++;
        continue;
      }
      if (quote === 'ansi') {
        if (c === '\\' && k + 1 < end) {
          result += c + command[k + 1];
          k += 2;
          continue;
        }
        result += c;
        if (c === "'") quote = null;
        k++;
        continue;
      }
      if (c === '\\' && k + 1 < end) {
        if (command[k + 1] === '\n') {
          k += 2;
          continue;
        }
        result += c + command[k + 1];
        k += 2;
        continue;
      }
      if (quote === 'double') {
        if (c === '"') {
          quote = null;
          result += c;
          k++;
          continue;
        }
        if (c === '$') {
          const opener = joinedOpener(k + 1);
          if (opener) {
            const close = findSubstitutionEnd(opener.index, opener.ch);
            if (opener.ch === '(') result += '$(' + normalizeSubstitutionChild(opener, close) + ')';
            else result += '${' + normalizeParameterChildren(opener.index + 1, close, quote === 'double' || (outerDouble && !patternOperand && !inSubscript(k)) ? 'double' : null) + '}';
            k = close + 1;
            continue;
          }
        }
        if (c === '`' && shell === 'Bash') {
          const close = findSubstitutionEnd(k, '`');
          result += '`' + normalizeBacktickChild(command.slice(k + 1, close)) + '`';
          k = close + 1;
          continue;
        }
        result += c;
        k++;
        continue;
      }
      if (c === "'" && (!outerDouble || patternOperand || inSubscript(k))) {
        quote = 'single';
        result += c;
        k++;
        continue;
      }
      if (c === '"') {
        quote = 'double';
        result += c;
        k++;
        continue;
      }
      if (c === '$') {
        const ansiIndex = skipContinuations(k + 1);
        if (shell === 'Bash' && ansiIndex < end && command[ansiIndex] === "'"
          && (!outerDouble || patternOperand || inSubscript(k))) {
          result += "$'";
          k = ansiIndex + 1;
          quote = 'ansi';
          continue;
        }
        const opener = joinedOpener(k + 1);
        if (opener) {
          const close = findSubstitutionEnd(opener.index, opener.ch);
          if (opener.ch === '(') result += '$(' + normalizeSubstitutionChild(opener, close) + ')';
          else result += '${' + normalizeParameterChildren(opener.index + 1, close, quote === 'double' || (outerDouble && !patternOperand && !inSubscript(k)) ? 'double' : null) + '}';
          k = close + 1;
          continue;
        }
      }
      if (c === '`' && shell === 'Bash') {
        const close = findSubstitutionEnd(k, '`');
        result += '`' + normalizeBacktickChild(command.slice(k + 1, close)) + '`';
        k = close + 1;
        continue;
      }
      if (!outerDouble && shell === 'Bash' && (c === '<' || c === '>') && command[k + 1] === '(') {
        const close = findSubstitutionEnd(k + 1, '(');
        result += c + '(' + normalizeChild(command.slice(k + 2, close)) + ')';
        k = close + 1;
        continue;
      }
      result += c;
      k++;
    }
    return result;
  };
  const consumeRegexBracketFirst = (frame) => {
    if (frame.regexBracket === 1 && frame.regexBracketFirst) {
      frame.regexBracketFirst = false;
      frame.regexBracketNegation = false;
    }
  };
  let out = '';
  let outTrailingNewlines = 0;
  const appendOut = (text) => {
    if (text.length === 0) return;
    out += text;
    let tail = 0;
    for (let k = text.length - 1; k >= 0 && text[k] === '\n'; k--) tail++;
    outTrailingNewlines = tail === text.length ? outTrailingNewlines + tail : tail;
  };
  const trimOutTrailingNewlines = () => {
    if (outTrailingNewlines > 0) {
      out = out.slice(0, out.length - outTrailingNewlines);
      outTrailingNewlines = 0;
    }
  };
  const recomputeOutTrailingNewlines = () => {
    let end = out.length;
    while (end > 0 && out[end - 1] === '\n') end--;
    outTrailingNewlines = out.length - end;
  };
  let pendingSpace = false;
  let wordStart = true; // whether the next character begins a new shell word
  let afterListOperator = false; // out ends with &&, ||, | or |& in the current shell context
  let compoundOpenEnd = -1;
  let backtickDepth = 0;
  const flushSpace = () => {
    if (pendingSpace) {
      appendOut(' ');
      pendingSpace = false;
    }
    afterListOperator = false;
  };
  const isHorizontalBlank = (c) => c === ' ' || c === '\t' || (shell === 'PowerShell' && /\s/.test(c));
  const isEscapedIndex = (index) => {
    let count = 0;
    for (let k = index - 1; k >= 0 && command[k] === '\\'; k--) count++;
    return count % 2 === 1;
  };
  const skipContinuations = (start) => {
    let j = start;
    while (j < command.length && command[j] === escapeChar) {
      const next = command[j + 1];
      if (next === '\n') {
        j += 2;
      } else if (shell === 'PowerShell' && next === '\r' && command[j + 2] === '\n') {
        j += 3;
      } else {
        break;
      }
    }
    return j;
  };
  const joinedOpener = (start) => {
    const j = skipContinuations(start);
    return command[j] === '(' || command[j] === '{' ? { ch: command[j], index: j } : null;
  };
  const enterRegexSubstitution = (frame, index, enclosingDouble = false) => {
    const opener = joinedOpener(index + 1);
    if (!opener) return -1;
    const current = frame.regexSubShells?.[frame.regexSubShells.length - 1];
    if (current) current.wordStart = false;
    frame.buf += `$${opener.ch}`;
    frame.regexSubShells = frame.regexSubShells ?? [];
    const paramFields = opener.ch === '{'
      ? parameterFrameFields(opener.index + 1)
      : { paramPattern: false, paramSubscriptStart: -1, paramSubscriptEnd: -1 };
    if (opener.ch === '{' && current && current.quote !== 'double'
      && (current.paramPattern === true || inParameterSubscript(current, index))) {
      paramFields.paramPattern = true;
    }
    frame.regexSubShells.push({
      kind: opener.ch === '(' ? 'paren' : 'brace',
      quote: null, parenDepth: 0, childStart: frame.buf.length, wordStart: true,
      enclosingDouble: opener.ch === '{' && enclosingDouble,
      arithmetic: opener.ch === '(' && command[opener.index + 1] === '(',
      ...paramFields,
    });
    return opener.index;
  };
  const findSubstitutionEnd = (openIndex, openChar) => {
    let j = openIndex + 1;
    let depth = 0;
    let quote = null;
    let wordStart = true;
    while (j < command.length) {
      if (literalSpans.has(j)) {
        j = literalSpans.get(j);
        wordStart = false;
        continue;
      }
      const ch = command[j];
      if (quote === 'single') {
        if (ch === "'") {
          quote = null;
          wordStart = false;
        }
        j++;
        continue;
      }
      if (quote === 'ansi') {
        if (ch === '\\' && j + 1 < command.length) {
          j += 2;
          wordStart = false;
        } else {
          if (ch === "'") {
            quote = null;
            wordStart = false;
          }
          j++;
        }
        continue;
      }
      if (quote === 'double') {
        if (ch === '\\' && j + 1 < command.length) {
          j += 2;
        } else if (ch === '"') {
          quote = null;
          wordStart = false;
          j++;
        } else if (ch === '$') {
          const opener = joinedOpener(j + 1);
          wordStart = false;
          if (opener) j = findSubstitutionEnd(opener.index, opener.ch) + 1;
          else j++;
        } else if (ch === '`' && shell === 'Bash' && openChar !== '`') {
          wordStart = false;
          j = findSubstitutionEnd(j, '`') + 1;
        } else {
          j++;
        }
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\n' || (ch === '\r' && shell === 'PowerShell')) {
        wordStart = true;
        j++;
      } else if (ch === '\\' && j + 1 < command.length) {
        const next = command[j + 1];
        if (next !== '\n') wordStart = false;
        j += 2;
      } else if (ch === '#' && openChar !== '{' && wordStart && !inAssignmentSubscript(j)) {
        let end = command.indexOf('\n', j);
        if (end === -1) end = command.length;
        if (openChar === '`') {
          for (let k = j + 1; k < command.length; k++) {
            if (command[k] === '\\') {
              k++;
              continue;
            }
            if (command[k] === '`') {
              if (k < end) end = k;
              break;
            }
          }
        }
        j = end;
        wordStart = true;
      } else if (openChar === '`' && ch === '`') {
        return j;
      } else if (ch === '`' && shell === 'Bash') {
        wordStart = false;
        j = findSubstitutionEnd(j, '`') + 1;
      } else if (ch === "'") {
        quote = 'single';
        wordStart = false;
        j++;
      } else if (ch === '"') {
        quote = 'double';
        wordStart = false;
        j++;
      } else if (ch === '$') {
        wordStart = false;
        if (command[j + 1] === "'") {
          quote = 'ansi';
          j += 2;
        } else {
          const opener = joinedOpener(j + 1);
          if (opener) j = findSubstitutionEnd(opener.index, opener.ch) + 1;
          else j++;
        }
      } else if (casePatternOpens.has(j) || caseArmClosers.has(j)) {
        wordStart = true;
        j++;
      } else if (openChar === '(' && ch === '(') {
        depth++;
        wordStart = true;
        j++;
      } else if (openChar === '(' && ch === ')') {
        if (depth > 0) {
          depth--;
          wordStart = true;
          j++;
        } else {
          return j;
        }
      } else if (openChar === '{' && ch === '}') {
        return j;
      } else {
        wordStart = ch === ';' || ch === '|' || ch === '&' || ch === '<' || ch === '>' || ch === '(' || ch === ')';
        j++;
      }
    }
    return command.length;
  };
  const normalizeUnquotedHeredocBody = (start, end, backtickContext = false) => {
    let result = '';
    for (let j = start; j < end; j++) {
      const c = command[j];
      if (c === '\\' && j + 1 < end) {
        if (command[j + 1] === '\n') {
          j++;
          continue;
        }
        if (backtickContext) {
          let runEnd = j;
          while (runEnd < end && command[runEnd] === '\\') runEnd++;
          const run = runEnd - j;
          const next = runEnd < end ? command[runEnd] : '';
          result += command.slice(j, runEnd);
          if ((next === '$' || next === '`') && Math.floor(run / 2) % 2 === 1) {
            result += next;
            j = runEnd;
          } else {
            j = runEnd - 1;
          }
          continue;
        }
        result += c + command[j + 1];
        j++;
        continue;
      }
      if (c === '$') {
        let next = j + 1;
        while (next + 1 < end && command[next] === '\\' && command[next + 1] === '\n') next += 2;
        if (command[next] === '(') {
          const close = findSubstitutionEnd(next, '(');
          if (close < end) {
            const raw = command.slice(next + 1, close);
            const childRaw = backtickContext ? unescapeBacktickChild(raw) : raw;
            result += '$(' + (command[next + 1] === '(' ? normalizeArithmeticChild(childRaw) : normalizeChild(childRaw)) + ')';
            j = close;
            continue;
          }
        } else if (command[next] === '{') {
          const close = findSubstitutionEnd(next, '{');
          if (close < end) {
            if (backtickContext) {
              const raw = command.slice(next + 1, close);
              const unescaped = unescapeBacktickChild(raw);
              const normalized = collapseShellWhitespace('"${' + unescaped + '}"', shell);
              result += '${' + normalized.slice(3, -2) + '}';
            } else {
              result += '${' + normalizeParameterChildren(next + 1, close, 'double') + '}';
            }
            j = close;
            continue;
          }
        }
      }
      if (c === '`') {
        const close = findSubstitutionEnd(j, '`');
        if (close < end) {
          result += '`' + normalizeBacktickChild(command.slice(j + 1, close)) + '`';
          j = close;
          continue;
        }
      }
      result += c;
    }
    return result;
  };
  const previousEffectiveIndex = (index) => {
    let j = index - 1;
    while (j >= 0) {
      if (command[j] === '\n' && j >= 1 && command[j - 1] === '\\') {
        j -= 2;
        continue;
      }
      if (shell === 'PowerShell' && command[j] === '\n' && j >= 2
        && command[j - 1] === '\r' && command[j - 2] === escapeChar) {
        j -= 3;
        continue;
      }
      break;
    }
    return j;
  };
  const isProcessSubstitutionOpen = (index) => {
    if (shell !== 'Bash') return false;
    const previous = previousEffectiveIndex(index);
    return previous >= 0 && (command[previous] === '<' || command[previous] === '>') && !isEscapedIndex(previous);
  };
  for (let i = 0; i < command.length; i++) {
    const top = stack[stack.length - 1];
    const ch = command[i];
    if (compoundBodyOpens.has(i)) compoundOpenEnd = compoundBodyOpens.get(i);
    if (shell === 'Bash' && arithmeticSpans.has(i) && !arithmeticBaseDepths.has(i)) {
      // `$((` pushes a frame at `$`; `$[` and `((` do not.
      const pushesFrame = ch === '$' && joinedOpener(i + 1)?.ch === '(';
      arithmeticBaseDepths.set(i, stack.length + (pushesFrame ? 1 : 0));
    }
    const hadLeadingSpace = top.leadingSpace === true;
    const hadLeadingNewline = top.leadingNewline === true;
    if (!isHorizontalBlank(ch)) {
      top.leadingSpace = false;
      top.leadingNewline = false;
    }
    if (top.quote === 'glob') {
      if ((top.globQuote === null || top.globQuote === undefined || top.globQuote === 'double')
        && ch === '$' && shell === 'Bash') {
        const opener = joinedOpener(i + 1);
        if (opener) {
          const end = findSubstitutionEnd(opener.index, opener.ch);
          if (opener.ch === '(') {
            appendOut('$(' + normalizeSubstitutionChild(opener, end) + ')');
          } else {
            appendOut('${' + normalizeParameterChildren(opener.index + 1, end, top.globQuote === 'double' ? 'double' : null) + '}');
          }
          i = end;
          wordStart = false;
          afterListOperator = false;
          continue;
        }
      }
      if ((top.globQuote === null || top.globQuote === undefined || top.globQuote === 'double')
        && ch === '`' && shell === 'Bash') {
        const end = findSubstitutionEnd(i, '`');
        appendOut('`' + normalizeBacktickChild(command.slice(i + 1, end)) + '`');
        i = end;
        wordStart = false;
        afterListOperator = false;
        continue;
      }
      if ((top.globQuote === null || top.globQuote === undefined)
        && shell === 'Bash' && (ch === '<' || ch === '>') && command[i + 1] === '(') {
        const end = findSubstitutionEnd(i + 1, '(');
        appendOut(ch + '(' + normalizeChild(command.slice(i + 2, end)) + ')');
        i = end;
        wordStart = false;
        afterListOperator = false;
        continue;
      }
      if ((top.globQuote === null || top.globQuote === undefined || top.globQuote === 'double')
        && ch === '\\' && shell === 'Bash' && i + 1 < command.length && command[i + 1] === '\n') {
        i++;
        continue;
      }
      appendOut(ch);
      if (top.globQuote === 'single') {
        if (ch === "'") top.globQuote = null;
        continue;
      }
      if (top.globQuote === 'double') {
        if (ch === '\\' && shell === 'Bash' && i + 1 < command.length) {
          appendOut(command[++i]);
        } else if (ch === '"') {
          top.globQuote = null;
        }
        continue;
      }
      if (top.globQuote === 'ansi') {
        if (ch === '\\' && shell === 'Bash' && i + 1 < command.length) {
          appendOut(command[++i]);
        } else if (ch === "'") {
          top.globQuote = null;
        }
        continue;
      }
      if (ch === '\\' && shell === 'Bash' && i + 1 < command.length) {
        appendOut(command[++i]);
        continue;
      }
      if (ch === '$' && shell === 'Bash' && command[skipContinuations(i + 1)] === "'") {
        appendOut("'");
        i = skipContinuations(i + 1);
        top.globQuote = 'ansi';
      } else if (ch === "'") {
        top.globQuote = 'single';
      } else if (ch === '"') {
        top.globQuote = 'double';
      } else if (ch === '(') {
        top.depth++;
      } else if (ch === ')') {
        top.depth--;
        if (top.depth === 0) {
          stack.pop();
          wordStart = false;
          afterListOperator = false;
        }
      }
      continue;
    }
    if (top.quote === 'regex') {
      if (heredocCloserSpans.has(i)) {
        const end = heredocCloserSpans.get(i);
        top.buf += command.slice(i, end);
        i = end - 1;
        continue;
      }
      if (literalSpans.has(i)) {
        const end = literalSpans.get(i);
        top.buf += command.slice(i, end);
        i = end - 1;
        continue;
      }
      const sub = top.regexSubShells?.[top.regexSubShells.length - 1];
      if (sub) {
        if (sub.quote === 'single') {
          top.buf += ch;
          if (ch === "'") {
            sub.quote = null;
            sub.wordStart = false;
          }
        } else if (sub.quote === 'ansi') {
          if (ch === '\\' && i + 1 < command.length) {
            top.buf += ch + command[++i];
          } else {
            top.buf += ch;
            if (ch === "'") {
              sub.quote = null;
              sub.wordStart = false;
            }
          }
        } else if (sub.quote === 'double') {
          if (ch === '\\' && i + 1 < command.length) {
            const next = command[i + 1];
            if (next === '\n') i++;
            else top.buf += ch + command[++i];
          } else if (ch === '"') {
            top.buf += ch;
            sub.quote = null;
            sub.wordStart = false;
          } else if (ch === '$') {
            const opened = enterRegexSubstitution(top, i, true);
            if (opened >= 0) i = opened;
            else top.buf += ch;
          } else if (ch === '`' && shell === 'Bash' && sub.kind !== 'backtick') {
            top.buf += ch;
            sub.wordStart = false;
            top.regexSubShells.push({ kind: 'backtick', quote: null, parenDepth: 0, childStart: top.buf.length, wordStart: true });
          } else {
            top.buf += ch;
          }
        } else if (ch === ' ' || ch === '\t' || ch === '\n' || (ch === '\r' && shell === 'PowerShell')) {
          top.buf += ch;
          sub.wordStart = true;
        } else if (ch === '#' && sub.kind !== 'brace' && sub.wordStart && !inAssignmentSubscript(i)) {
          let end = command.indexOf('\n', i);
          if (end === -1) end = command.length;
          if (sub.kind === 'backtick') {
            for (let j = i + 1; j < command.length; j++) {
              if (command[j] === '\\') {
                j++;
                continue;
              }
              if (command[j] === '`') {
                if (j < end) end = j;
                break;
              }
            }
          }
          i = end - 1;
          sub.wordStart = true;
        } else if (ch === '`' && sub.kind === 'backtick') {
          const raw = top.buf.slice(sub.childStart);
          const hasNormalizingAncestor = top.regexSubShells
            .slice(0, -1)
            .some((ancestor) => ancestor.kind === 'paren' || ancestor.kind === 'backtick');
          top.buf = top.buf.slice(0, sub.childStart) + (hasNormalizingAncestor ? raw : normalizeBacktickChild(raw)) + '`';
          top.regexSubShells.pop();
        } else if (ch === '`' && shell === 'Bash') {
          top.buf += ch;
          sub.wordStart = false;
          top.regexSubShells.push({ kind: 'backtick', quote: null, parenDepth: 0, childStart: top.buf.length, wordStart: true });
        } else if (ch === '\\' && i + 1 < command.length) {
          const next = command[i + 1];
          if (next === '\n') {
            i++;
          } else {
            top.buf += ch + command[++i];
            sub.wordStart = false;
          }
        } else if (ch === "'" && (!sub.enclosingDouble || sub.paramPattern || inParameterSubscript(sub, i))) {
          top.buf += ch;
          sub.quote = 'single';
          sub.wordStart = false;
        } else if (ch === '"') {
          top.buf += ch;
          sub.quote = 'double';
          sub.wordStart = false;
        } else if (ch === '$') {
          sub.wordStart = false;
          const opened = enterRegexSubstitution(top, i, sub.enclosingDouble === true);
          if (opened >= 0) {
            i = opened;
          } else if (command[skipContinuations(i + 1)] === "'"
            && (!sub.enclosingDouble || sub.paramPattern || inParameterSubscript(sub, i))) {
            top.buf += "$'";
            i = skipContinuations(i + 1);
            sub.quote = 'ansi';
          } else {
            top.buf += ch;
          }
        } else if (sub.kind === 'paren' && (casePatternOpens.has(i) || caseArmClosers.has(i))) {
          top.buf += ch;
          sub.wordStart = true;
        } else if (ch === '(' && sub.kind === 'paren') {
          sub.parenDepth++;
          top.buf += ch;
          sub.wordStart = true;
        } else if (ch === ')' && sub.kind === 'paren') {
          if (sub.parenDepth > 0) {
            sub.parenDepth--;
            top.buf += ch;
            sub.wordStart = true;
          } else {
            const raw = top.buf.slice(sub.childStart);
            const hasNormalizingAncestor = top.regexSubShells
              .slice(0, -1)
              .some((ancestor) => ancestor.kind === 'paren' || ancestor.kind === 'backtick');
            const child = hasNormalizingAncestor
              ? raw
              : (sub.arithmetic ? normalizeArithmeticChild(raw) : normalizeChild(raw));
            top.buf = top.buf.slice(0, sub.childStart) + child + ')';
            top.regexSubShells.pop();
          }
        } else if (ch === '}' && sub.kind === 'brace') {
          top.buf += ch;
          top.regexSubShells.pop();
        } else {
          top.buf += ch;
          sub.wordStart = ch === ';' || ch === '|' || ch === '&' || ch === '<' || ch === '>' || ch === '(' || ch === ')';
        }
        continue;
      }
      const regexParens = top.regexParenDepth ?? 0;
      const regexBoundary = !top.regexQuote && !top.regexBracket && (
        ((ch === ']' && conditionalClosePositions.has(i))
          || (ch === '&' && command[i + 1] === '&')
          || (ch === '|' && command[i + 1] === '|')) && regexParens === 0
        || (ch === ')' && regexParens === 0 && (top.conditionalGroups ?? 0) > 0)
      );
      if (regexBoundary) {
        appendOut(trimRegexPadding(top.buf ?? ''));
        stack.pop();
        if (ch === ']') {
          appendOut(']]');
          i = (conditionalCloseEnds.get(i) ?? i + 2) - 1;
          const parent = stack[stack.length - 1];
          if (parent) {
            parent.conditional = false;
            parent.conditionalGroupDepth = 0;
          }
          wordStart = false;
          afterListOperator = false;
        } else {
          i--; // process the conditional operator in the enclosing context
        }
      } else if (top.regexQuote === 'ansi') {
        if (ch === '\\' && i + 1 < command.length) {
          top.buf += ch + command[++i];
        } else {
          top.buf += ch;
          if (ch === "'") top.regexQuote = null;
        }
      } else if (top.regexQuote === 'single') {
        top.buf += ch;
        if (ch === "'") top.regexQuote = null;
      } else if (top.regexQuote === 'double') {
        if (ch === '\\' && i + 1 < command.length) {
          const next = command[i + 1];
          if (next === '\n') i++;
          else top.buf += ch + command[++i];
        } else if (ch === '"') {
          top.buf += ch;
          top.regexQuote = null;
        } else if (ch === '$') {
          const opened = enterRegexSubstitution(top, i, true);
          if (opened >= 0) i = opened;
          else top.buf += ch;
        } else if (ch === '`') {
          top.buf += ch;
          top.regexSubShells = top.regexSubShells ?? [];
          top.regexSubShells.push({ kind: 'backtick', quote: null, parenDepth: 0, childStart: top.buf.length, wordStart: true });
        } else {
          top.buf += ch;
        }
      } else if (ch === '\\' && i + 1 < command.length) {
        const next = command[i + 1];
        if (next === '\n') {
          i++;
        } else {
          consumeRegexBracketFirst(top);
          top.buf += ch + command[++i];
        }
      } else if (ch === '$') {
        const opened = enterRegexSubstitution(top, i);
        if (opened >= 0) {
          consumeRegexBracketFirst(top);
          i = opened;
        } else if (command[skipContinuations(i + 1)] === "'") {
          consumeRegexBracketFirst(top);
          top.regexQuote = 'ansi';
          top.buf += "$'";
          i = skipContinuations(i + 1);
        } else {
          consumeRegexBracketFirst(top);
          top.buf += ch;
        }
      } else if (ch === '`') {
        consumeRegexBracketFirst(top);
        top.buf += ch;
        top.regexSubShells = top.regexSubShells ?? [];
        top.regexSubShells.push({ kind: 'backtick', quote: null, parenDepth: 0, childStart: top.buf.length, wordStart: true });
      } else if (ch === '[') {
        if (!top.regexBracket) {
          top.regexBracket = 1;
          top.regexBracketFirst = true;
          top.regexBracketNegation = true;
        } else if (top.regexBracket === 1 && '.:='.includes(command[i + 1] ?? '')) {
          top.regexBracket = 2;
          top.regexBracketFirst = false;
          top.regexBracketNegation = false;
        } else if (top.regexBracket === 1) {
          top.regexBracketFirst = false; // an ordinary `[` inside a class is literal data
          top.regexBracketNegation = false;
        }
        top.buf += ch;
      } else if (ch === ']') {
        if (top.regexBracket === 2) {
          top.regexBracket = 1;
          top.regexBracketFirst = false;
          top.regexBracketNegation = false;
        } else if (top.regexBracket === 1) {
          if (top.regexBracketFirst) {
            top.regexBracketFirst = false; // a leading `]` is literal inside the class
            top.regexBracketNegation = false;
          } else {
            top.regexBracket = 0;
            top.regexBracketNegation = false;
          }
        }
        top.buf += ch;
      } else if (shell === 'Bash' && (ch === '<' || ch === '>') && command[i + 1] === '(' && !top.regexBracket) {
        consumeRegexBracketFirst(top);
        top.buf += ch + '(';
        top.regexSubShells = top.regexSubShells ?? [];
        top.regexSubShells.push({ kind: 'paren', quote: null, parenDepth: 0, childStart: top.buf.length, wordStart: true });
        i++;
      } else if (ch === '(' && !top.regexBracket) {
        top.regexParenDepth = (top.regexParenDepth ?? 0) + 1;
        top.buf += ch;
      } else if (ch === ')' && !top.regexBracket && (top.regexParenDepth ?? 0) > 0) {
        top.regexParenDepth--;
        top.buf += ch;
      } else if (ch === "'") {
        consumeRegexBracketFirst(top);
        top.regexQuote = 'single';
        top.buf += ch;
      } else if (ch === '"') {
        consumeRegexBracketFirst(top);
        top.regexQuote = 'double';
        top.buf += ch;
      } else {
        if (top.regexBracket === 1 && top.regexBracketFirst) {
          if (ch === '^' && top.regexBracketNegation) {
            top.regexBracketNegation = false; // only a leading `^` negates the class
          } else {
            consumeRegexBracketFirst(top);
          }
        }
        top.buf += ch;
      }
      continue;
    }
    if (commentSpans.has(i)) {
      i = commentSpans.get(i) - 1;
      continue;
    }
    if (globSpans.has(i)) {
      const end = globSpans.get(i);
      if (shell === 'Bash' && ch === '(' && command[end - 1] === ')') {
        flushSpace();
        appendOut(ch);
        stack.push({ quote: 'glob', depth: 1, globQuote: null });
        wordStart = false;
        afterListOperator = false;
        continue;
      }
      appendOut(command.slice(i, end));
      i = end - 1;
      pendingSpace = false;
      wordStart = false;
      afterListOperator = false;
      continue;
    }
    if (arrayAssignmentOpens.has(i)) {
      flushSpace();
      appendOut(ch);
      stack.push({ quote: 'none', paren: true, depth: 0, savedStarts: [], start: out.length, leadingSpace: false, arrayClose: arrayAssignmentOpens.get(i), arrayGroup: true });
      wordStart = true;
      continue;
    }
    if (assignmentSubscripts.has(i)) {
      flushSpace();
      appendOut(ch);
      stack.push({ quote: 'none', paren: false, subscript: true, subscriptEnd: assignmentSubscripts.get(i) });
      wordStart = true;
      afterListOperator = false;
      continue;
    }
    if (heredocCloserSpans.has(i)) {
      const end = heredocCloserSpans.get(i);
      appendOut(command.slice(i, end));
      i = end - 1;
      pendingSpace = false;
      top.start = out.length;
      wordStart = true;
      afterListOperator = false;
      continue;
    }
    if (literalSpans.has(i)) {
      const end = literalSpans.get(i);
      if (shell === 'PowerShell') {
        flushSpace();
        appendOut(command.slice(i, end));
        i = end - 1;
        pendingSpace = false;
        wordStart = false;
        afterListOperator = false;
      } else {
        appendOut(unquotedHeredocSpans.has(i)
          ? normalizeUnquotedHeredocBody(i, end, backtickHeredocSpans.has(i))
          : command.slice(i, end));
        i = end - 1;
        pendingSpace = false;
        top.start = out.length; // the delimiter line starts a fresh line
        wordStart = true;
        afterListOperator = false;
      }
      continue;
    }
    if (top.quote === 'single') {
      appendOut(ch);
      if (ch === "'") stack.pop();
      continue;
    }
    if (top.quote === 'ansi') {
      if (ch === '\\' && i + 1 < command.length) {
        appendOut(ch + command[++i]);
        continue;
      }
      appendOut(ch);
      if (ch === "'") stack.pop();
      continue;
    }
    if (top.quote === 'param') {
      appendOut(ch);
      if (top.paramQuote === 'ansi') {
        if (ch === '\\' && i + 1 < command.length) appendOut(command[++i]);
        else if (ch === "'") top.paramQuote = null;
        continue;
      }
      if (top.paramQuote === 'single') {
        if (ch === "'") top.paramQuote = null;
        continue;
      }
      if (top.paramQuote === 'double') {
        if (ch === escapeChar && i + 1 < command.length) {
          const next = command[i + 1];
          if (next === '\n' || (shell === 'PowerShell' && next === '\r' && command[i + 2] === '\n')) {
            out = out.slice(0, -1); // a line continuation is removed inside the operand
            recomputeOutTrailingNewlines();
            i += next === '\r' ? 2 : 1;
          } else {
            appendOut(command[++i]);
          }
        } else if (ch === '"') {
          top.paramQuote = null;
        } else if (ch === '`' && escapeChar === '\\') {
          stack.push({ quote: 'none', paren: false, backtick: true, inDouble: true, start: out.length });
          backtickDepth++;
          wordStart = true;
        } else if (ch === '$') {
          const opener = joinedOpener(i + 1);
          if (opener?.ch === '{') {
            appendOut('{');
            i = opener.index;
            stack.push({ quote: 'param', paramQuote: null, paramEnclosingDouble: true, ...parameterFrameFields(opener.index + 1) });
          } else if (opener?.ch === '(') {
            appendOut('(');
            i = opener.index;
            stack.push({ quote: 'none', paren: true, depth: 0, savedStarts: [], start: out.length, leadingSpace: false });
            wordStart = true;
          }
        }
        continue;
      }
      if (ch === escapeChar && i + 1 < command.length) {
        const next = command[i + 1];
        if (next === '\n' || (shell === 'PowerShell' && next === '\r' && command[i + 2] === '\n')) {
          out = out.slice(0, -1); // a line continuation is removed inside the operand
          recomputeOutTrailingNewlines();
          i += next === '\r' ? 2 : 1;
        } else {
          appendOut(command[++i]);
        }
      } else if (ch === '$' && escapeChar === '\\' && command[skipContinuations(i + 1)] === "'"
        && (!top.paramEnclosingDouble || top.paramPattern || inParameterSubscript(top, i))) {
        appendOut("'");
        i = skipContinuations(i + 1);
        top.paramQuote = 'ansi';
      } else if (ch === "'" && (!top.paramEnclosingDouble || top.paramPattern || inParameterSubscript(top, i))) {
        top.paramQuote = 'single';
      } else if (ch === '"') {
        top.paramQuote = 'double';
      } else if (ch === '$') {
        const opener = joinedOpener(i + 1);
        if (opener?.ch === '{') {
          appendOut('{');
          i = opener.index;
          stack.push({ quote: 'param', paramQuote: null, paramEnclosingDouble: top.paramEnclosingDouble === true, ...childParameterFrameFields(opener.index + 1, top, i) });
        } else if (opener?.ch === '(') {
          appendOut('(');
          i = opener.index;
          stack.push({ quote: 'none', paren: true, depth: 0, savedStarts: [], start: out.length, leadingSpace: false });
          wordStart = true;
        }
      } else if (ch === '`' && escapeChar === '\\') {
        stack.push({ quote: 'none', paren: false, backtick: true, inDouble: top.paramEnclosingDouble === true, start: out.length });
        backtickDepth++;
        wordStart = true;
      } else if (shell === 'Bash' && !top.paramEnclosingDouble && (ch === '<' || ch === '>') && command[i + 1] === '(') {
        appendOut('(');
        i++;
        stack.push({ quote: 'none', paren: true, depth: 0, savedStarts: [], start: out.length, leadingSpace: false });
        wordStart = true;
      } else if (ch === '}') {
        stack.pop();
        wordStart = false;
        afterListOperator = false;
      }
      continue;
    }
    if (ch === escapeChar) {
      const next = command[i + 1];
      const continuation = next === '\n'
        || (shell === 'PowerShell' && next === '\r' && command[i + 2] === '\n');
      if (continuation) { // line continuation
        i += next === '\r' ? 2 : 1;
        continue;
      }
      if (backtickDepth > 0 && shell === 'Bash' && (next === '\\' || next === '"')) {
        let run = 1;
        while (command[i + run] === '\\') run++;
        const after = command[i + run];
        let childBackslashes = run;
        for (const frame of stack) {
          if (!frame.backtick) continue;
          const special = after === '$' || after === '`' || after === '\\'
            || (after === '"' && frame.inDouble === true);
          childBackslashes = special ? Math.floor(childBackslashes / 2) : Math.floor((childBackslashes + 1) / 2);
        }
        flushSpace();
        if (childBackslashes % 2 === 1
          && (after === '"' || after === "'" || after === '`' || after === '$')) {
          appendOut(command.slice(i, i + run + 1));
          i += run;
          wordStart = false;
          continue;
        }
        appendOut(command.slice(i, i + run));
        i += run - 1;
        wordStart = false;
        continue;
      }
      if (backtickDepth > 0 && shell === 'Bash' && next === '$') {
        flushSpace();
        appendOut(ch); // the child shell removes this backslash; let $ open its context
        wordStart = false;
        continue;
      }
      if (backtickDepth > 0 && shell === 'Bash' && next === '`') {
        if (top.nestedBacktick) {
          pendingSpace = false;
          trimOutTrailingNewlines();
          appendOut(ch + next);
          i++;
          stack.pop();
          backtickDepth = Math.max(0, backtickDepth - 1);
          wordStart = false;
          afterListOperator = false;
        } else {
          flushSpace();
          appendOut(ch + next); // the child shell removes this backslash; let the backtick open its context
          i++;
          stack.push({ quote: 'none', paren: false, backtick: true, nestedBacktick: true, inDouble: top.quote === 'double', start: out.length });
          backtickDepth++;
          wordStart = true;
        }
        continue;
      }
      flushSpace();
      appendOut(ch);
      if (i + 1 < command.length) appendOut(command[++i]);
      wordStart = false;
      continue;
    }
    if (top.quote === 'double') {
      if (ch === '"') {
        stack.pop();
        appendOut(ch);
        afterListOperator = false;
      } else if (ch === '$') {
        const opener = joinedOpener(i + 1);
        if (opener?.ch === '{') {
          appendOut('${');
          i = opener.index;
          stack.push({ quote: 'param', paramQuote: null, paramEnclosingDouble: true, ...childParameterFrameFields(opener.index + 1, top, i) });
        } else if (opener?.ch === '(') {
          appendOut('$(');
          i = opener.index;
          stack.push({ quote: 'none', paren: true, depth: 0, savedStarts: [], start: out.length, leadingSpace: false });
          wordStart = true;
        } else {
          appendOut(ch);
        }
      } else if (ch === '`' && escapeChar === '\\') {
        appendOut(ch);
        stack.push({ quote: 'none', paren: false, backtick: true, inDouble: true, start: out.length });
        backtickDepth++;
        wordStart = true;
      } else {
        appendOut(ch);
      }
      continue;
    }
    if (conditionalOpenPositions.has(i)) {
      top.conditional = true;
      top.conditionalGroupDepth = 0;
    } else if (conditionalClosePositions.has(i)) {
      top.conditional = false;
      top.conditionalGroupDepth = 0;
    }
    if (ch === "'" || ch === '"') {
      flushSpace();
      stack.push({ quote: ch === "'" ? 'single' : 'double', paren: false });
      appendOut(ch);
      wordStart = false;
    } else if (ch === '`' && escapeChar === '\\') {
      if (top.backtick) {
        pendingSpace = false;
        trimOutTrailingNewlines();
        appendOut(ch);
        stack.pop();
        backtickDepth = Math.max(0, backtickDepth - 1);
        wordStart = false;
        afterListOperator = false;
      } else {
        flushSpace();
        appendOut(ch);
        stack.push({ quote: 'none', paren: false, backtick: true, start: out.length });
        backtickDepth++;
        wordStart = true;
      }
    } else if (ch === '#' && escapeChar === '\\' && wordStart && !top.subscript) {
      pendingSpace = false; // a comment ends at the newline and has no effect on the command
      let end = command.indexOf('\n', i);
      if (top.backtick) {
        for (let j = i + 1; j < command.length; j++) {
          if (command[j] === '\\') {
            j++;
            continue;
          }
          if (command[j] === '`') {
            if (end === -1 || j < end) end = j;
            break;
          }
        }
      }
      i = end === -1 ? command.length : end - 1;
    } else if (ch === '$') {
      const opener = joinedOpener(i + 1);
      const nextIndex = skipContinuations(i + 1);
      if (opener?.ch === '{') {
        flushSpace();
        appendOut('${');
        i = opener.index;
        stack.push({ quote: 'param', paramQuote: null, paramEnclosingDouble: top.quote === 'double', ...childParameterFrameFields(opener.index + 1, top, i) });
        wordStart = false;
      } else if (opener?.ch === '(') {
        flushSpace();
        appendOut('$(');
        i = opener.index;
        stack.push({ quote: 'none', paren: true, depth: 0, savedStarts: [], start: out.length, leadingSpace: false });
        wordStart = true;
      } else if (command[nextIndex] === "'" && escapeChar === '\\') {
        flushSpace();
        stack.push({ quote: 'ansi', paren: false });
        appendOut("$'");
        i = nextIndex;
        wordStart = false;
      } else {
        flushSpace();
        appendOut(ch);
        wordStart = false;
        afterListOperator = false;
      }
    } else if (ch === '(' && isProcessSubstitutionOpen(i)) {
      appendOut(ch);
      stack.push({ quote: 'none', paren: true, depth: 0, savedStarts: [], start: out.length, leadingSpace: false });
      wordStart = true;
      afterListOperator = false;
    } else if (ch === '(' && shell === 'Bash' && top.conditional) {
      flushSpace();
      appendOut(ch);
      top.conditionalGroupDepth = (top.conditionalGroupDepth ?? 0) + 1;
      wordStart = true;
      afterListOperator = false;
    } else if (ch === ')' && shell === 'Bash' && top.conditional && (top.conditionalGroupDepth ?? 0) > 0) {
      pendingSpace = false; // trailing whitespace before a group closer is insignificant
      appendOut(ch);
      top.conditionalGroupDepth--;
      wordStart = false;
      afterListOperator = false;
    } else if (ch === '(' && top.paren) {
      const prefix = previousEffectiveIndex(i);
      if (shell === 'Bash' && top.arrayGroup && top.depth === 0 && prefix >= 0
        && /[?*+@!]/.test(command[prefix]) && !isEscapedIndex(prefix)) {
        flushSpace();
        appendOut(ch);
        stack.push({ quote: 'glob', depth: 1, globQuote: null });
        wordStart = false;
        continue;
      }
      if (hadLeadingNewline) appendOut('\n'); // `$(\n(` is a subshell, while `$((` is arithmetic
      else if (hadLeadingSpace) appendOut(' '); // `$( (` is a subshell, while `$((` is arithmetic
      flushSpace();
      appendOut(ch);
      const patternOpen = casePatternOpens.has(i);
      if (!patternOpen) {
        top.depth++;
        top.savedStarts.push(top.start);
        top.start = out.length; // whitespace at the start of the inner group is insignificant
      }
      wordStart = !patternOpen;
    } else if (ch === ')' && top.paren) {
      pendingSpace = false; // trailing whitespace before a closing parenthesis is insignificant
      if (top.arrayClose === i) {
        stack.pop();
        trimOutTrailingNewlines();
        appendOut(ch);
        wordStart = false;
        afterListOperator = false;
      } else if (caseArmClosers.has(i)) {
        appendOut(ch);
        top.start = out.length;
        wordStart = true; // a case arm body begins after its pattern terminator
        afterListOperator = false;
      } else if (top.depth > 0) {
        top.depth--;
        trimOutTrailingNewlines();
        appendOut(ch);
        top.start = top.savedStarts.pop() ?? top.start;
        wordStart = false;
        afterListOperator = false;
      } else {
        stack.pop();
        trimOutTrailingNewlines();
        appendOut(ch);
        wordStart = false;
        afterListOperator = false;
      }
    } else if (ch === ')' && shell === 'Bash' && caseArmClosers.has(i)) {
      flushSpace();
      appendOut(ch);
      top.start = out.length;
      wordStart = true;
      afterListOperator = false;
    } else if (ch === '(' && shell === 'Bash' && subshellOpens.has(i)) {
      flushSpace();
      appendOut(ch);
      stack.push({ quote: 'none', paren: true, depth: 0, savedStarts: [], start: out.length, leadingSpace: false });
      wordStart = true;
      afterListOperator = false;
    } else if (ch === ']' && top.subscript && i === top.subscriptEnd) {
      flushSpace();
      appendOut(ch);
      stack.pop();
      wordStart = false;
      afterListOperator = false;
    } else if (ch === '\r' && shell !== 'PowerShell') {
      flushSpace();
      appendOut(ch); // an unescaped CR in Bash is word data, not a line break
      wordStart = false;
      afterListOperator = false;
    } else if (shell === 'Bash' && ch === '=' && regexOperatorPositions.has(i)) {
      let tilde = i + 1;
      while (command[tilde] === '\\' && command[tilde + 1] === '\n') tilde += 2;
      flushSpace();
      appendOut('=~');
      i = tilde;
      stack.push({
        quote: 'regex', buf: '', regexQuote: null, regexBracket: 0, regexBracketNegation: false,
        regexParenDepth: 0, conditionalGroups: top.conditionalGroupDepth ?? 0,
      });
      wordStart = false;
      afterListOperator = false;
    } else if (ch === '\n' || (shell === 'PowerShell' && ch === '\r' && command[i + 1] === '\n')) {
      if (ch === '\r') i++;
      let inArith = false;
      if (shell === 'Bash' && ch === '\n') {
        while (arithmeticSpanIndex < arithmeticSpanList.length
          && arithmeticSpanList[arithmeticSpanIndex].start <= i) {
          const span = arithmeticSpanList[arithmeticSpanIndex++];
          if (span.end > i) activeArithmeticSpans.push(span);
        }
        while (activeArithmeticSpans.length > 0
          && activeArithmeticSpans[activeArithmeticSpans.length - 1].end <= i) {
          activeArithmeticSpans.pop();
        }
        const span = activeArithmeticSpans[activeArithmeticSpans.length - 1];
        if (span && stack.length === arithmeticBaseDepths.get(span.start)) inArith = true;
      }
      if (top.subscript) {
        flushSpace();
        appendOut(ch);
        wordStart = true;
      } else if (inArith) {
        pendingSpace = pendingSpace || out.length > top.start;
        wordStart = true;
      } else {
        pendingSpace = false;
        if (shell === 'Bash' && ch === '\n' && functionHeaderPadding.has(i)) {
          pendingSpace = pendingSpace || out.length > top.start; // function header/body padding
        } else if (top.conditional) {
          pendingSpace = pendingSpace || out.length > top.start; // conditional padding, not a command break
        } else if (top.arrayGroup && top.depth === 0) {
          pendingSpace = out.length > top.start; // an array-element separator, not a command break
        } else if (afterListOperator) {
          pendingSpace = true; // a newline after &&, ||, | or |& continues the command
        } else if (out.length > top.start) {
          if (outTrailingNewlines === 0) appendOut('\n'); // a command separator, not a space
          top.start = out.length;
        } else if (top.paren) {
          top.leadingNewline = true; // keep the line break before an inner subshell group
        }
        wordStart = true;
      }
    } else if (isHorizontalBlank(ch)) {
      if (top.subscript) {
        flushSpace();
        appendOut(ch);
        wordStart = true;
        continue;
      }
      pendingSpace = pendingSpace || out.length > top.start;
      if (top.paren && out.length <= top.start) top.leadingSpace = true;
      wordStart = true;
    } else {
      flushSpace();
      appendOut(ch);
      if (ch === '|') {
        afterListOperator = true;
      } else if (ch === '&' || ch === ';') {
        afterListOperator = true;
      } else if (i < compoundOpenEnd) {
        afterListOperator = true;
      } else {
        afterListOperator = false;
      }
      wordStart = /[;|&()<>]/.test(ch);
    }
  }
  const finalTop = stack[stack.length - 1];
  // An unterminated regex operand (open bracket, no `]]`) is still part of the command.
  if (finalTop.quote === 'regex') return out + (finalTop.buf ?? '');
  if (finalTop.quote === 'none') {
    for (const [, end] of literalSpans) {
      if (end === command.length) return out;
    }
    trimOutTrailingNewlines();
    return out;
  }
  return out;
};

// The whole command with insignificant whitespace collapsed: `cd x && grep a` and `grep b`
// differ, and so do two `python -m` or `bash -c` calls to different tools. Quoted and escaped
// whitespace is significant and stays as written. Only its hash reaches the state file.
const commandHash = (toolName, toolInput) => hash16(JSON.stringify([toolName, collapseShellWhitespace(commandText(toolInput), toolName)]));

// Positive-integer threshold override from the environment, or the default.
function thresholdFromEnv(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function nudgeThreshold(env = process.env) {
  return thresholdFromEnv(env.OMC_JEV_FAILURE_SERIES_NUDGE, DEFAULT_NUDGE_THRESHOLD);
}

export function finalThreshold(env = process.env) {
  return thresholdFromEnv(env.OMC_JEV_FAILURE_SERIES_FINAL, DEFAULT_FINAL_THRESHOLD);
}

// One line with its volatile details masked (see failureSignature).
const maskVolatile = (text) => text
  .replace(/(\/(?:var|tmp|temp)\/[^\s"'`]{0,120})/gi, '‹tmp›') // temp paths
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '‹u›') // UUIDs
  .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?/g, '‹t›') // datetimes
  .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '‹t›') // times of day
  .replace(/\b1\d{12}\b/g, '‹t›') // epoch milliseconds
  .replace(/(?<![0-9a-zA-Z_])[0-9a-f]{12,}(?![0-9a-zA-Z])/gi, '‹h›') // long hex (hashes, message ids)
  .replace(/\d+/g, '#'); // remaining numbers

/**
 * The error signature: the first non-empty line of the error, masked (temp paths, UUIDs,
 * datetimes, times of day, epoch milliseconds, long hex, remaining numbers), cut to
 * SIGNATURE_MAX characters. A `Exit code N` first line keeps the exit code unmasked and adds
 * the masked output line after it, because Claude Code's Bash failure is `Exit code N` alone in
 * the first line. Two errors of one retry loop share the signature.
 */
export function failureSignature(error) {
  const [first = '', second = ''] = nonEmptyLines(error);
  const exit = EXIT_CODE_LINE.exec(first);
  if (exit) return `Exit code ${exit[1]}${second ? ` ${maskVolatile(second)}` : ''}`.slice(0, SIGNATURE_MAX);
  return maskVolatile(first).slice(0, SIGNATURE_MAX);
}

/**
 * The signature hash (16 hex characters): the state file carries the hash, never the error text.
 */
export function hashSignature(signature) {
  return hash16(signature);
}

/**
 * The path of the mutated file from a mutating shell command (rm, mv, sed -i, tee, git apply),
 * or null. Only the first command segment (before `|`, `&`, `;`, `<`, `>`) is considered; the
 * path is the last non-flag token (rm: the target, mv: the destination, sed/tee/git apply: the
 * last one). Works for Bash and PowerShell input ({command}) and for a string tool input.
 */
export function mutatedFilePath(toolName, toolInput) {
  const segment = commandText(toolInput).split(/[|;&<>]/)[0].trim(); // first segment, redirections cut
  if (!segment || (toolName !== 'Bash' && toolName !== 'PowerShell')) return null;
  const tokens = segment.split(/\s+/).filter(Boolean);
  const binary = (tokens[0] || '').split('/').pop(); // /bin/rm works too
  const mutates = (binary === 'rm' || binary === 'mv' || binary === 'tee')
    || (binary === 'sed' && tokens.slice(1).some((x) => x === '-i' || x.startsWith('-i'))) // sed only with -i
    || (binary === 'git' && (tokens[1] || '') === 'apply');
  if (!mutates) return null;
  const target = tokens.slice(1).filter((x) => !x.startsWith('-')).pop(); // the last non-flag token
  if (!target || target.length > 200) return null;
  return target;
}

/**
 * The series key of the repeated-failure counter: a plain error keys (tool, signature hash); an
 * `Exit code N` failure of a shell command also keys its command hash, so different commands with
 * the same exit code and output are different series; a mutating command with a recognized path
 * keys (tool, path hash) instead, so one file ground in a circle by different methods is one
 * series. Returns { signature, hash, path, pathHash, key }.
 */
export function errorSeriesKey(toolName, toolInput, error) {
  const signature = failureSignature(error);
  const hash = hashSignature(signature);
  const path = mutatedFilePath(toolName, toolInput);
  const pathHash = path ? hash16(path) : null;
  const shellExit = (toolName === 'Bash' || toolName === 'PowerShell') && isExitCodeError(error);
  // A fixed-length hash of the parts: a long tool name or command cannot grow the state file.
  const parts = pathHash
    ? ['mut', toolName, pathHash] // the path replaces the signature for a mutating command
    : shellExit
      ? [toolName, hash, commandHash(toolName, toolInput)]
      : [toolName, hash];
  const key = hash16(JSON.stringify(parts));
  return { signature, hash, path, pathHash, key };
}

/**
 * The key of one call, for the successful call that ends its series: the collapsed command of a
 * Bash or PowerShell call, the tool name with the whole input of any other call. Only its hash is persisted.
 */
export function callKey(toolName, toolInput) {
  if (toolName === 'Bash' || toolName === 'PowerShell') return commandHash(toolName, toolInput);
  return hash16(JSON.stringify([toolName, toolInput ?? null]));
}
