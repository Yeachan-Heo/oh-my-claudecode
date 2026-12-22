#!/usr/bin/env node
/**
 * OMC Workflow Drift Guard Stop hook.
 *
 * Boundary source: https://code.claude.com/docs/en/hooks documents Stop
 * hooks with last_assistant_message and decision:"block";
 * https://code.claude.com/docs/en/plugins-reference documents plugin
 * hooks/hooks.json loading and the shared lifecycle events.
 * This guard uses only deterministic Stop-hook signals and intentionally
 * fails open for ambiguous/free-form cases.
 */
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { extname, join } from 'path';

hardenWindowsExeSearch();

const { readStdin } = await import(new URL('./lib/stdin.mjs', import.meta.url));

const HOOK_NAME = 'workflow-drift-guard';
const CODE_EXTENSIONS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts', '.py', '.sh', '.bash', '.zsh', '.go', '.rs', '.java', '.kt', '.kts', '.swift', '.rb', '.php', '.cs', '.c', '.cc', '.cpp', '.h', '.hpp']);
// Russian completion claims join the English ones: готово, сделано, исправил,
// исправлено, починил, выполнено, "всё работает", "всё ок". A claim negated right
// before it ("не готово", "ещё не исправил", "почти готово") or asked ("Готово?",
// "Исправил ли …") does not count, and neither does bare past tense such as
// "сделал первую часть", which reports progress. \b is ASCII-only in JS, so the
// Russian branch uses \p{L} lookarounds. Future auxiliaries can precede or
// follow the predicate ("будет готово", "готово будет").
const ENGLISH_COMPLETION_RE = /\b(?:done|complete[sd]?|finished|implemented|fixed|resolved|all set|ready\s+(?:for\s+(?:review|merge|release|qa|testing)|to\s+(?:merge|ship|release|submit)))\b/iu;
const RUSSIAN_COMPLETION_RE = /(?<![\p{L}\p{N}_])(?<!(?<![\p{L}\p{N}_])(?:не|почти|частично|наполовину|буду|будешь|будет|будем|будете|будут)\s+(?:[\p{L}\p{N}_-]+\s+){0,2})(?:готово|готов[аы]?\s+к\s+(?:ревью|мерж\p{L}*|слиянию|релизу|деплою|выкатке|проверке|review|merge)|сделано|выполнено|выполнен[аы]?|исправлено|исправлен[аы]?|исправил[аи]?|починено|починил[аи]?|пофиксил[аи]?|реализовано|доделано|завершено|устранено|(?:вс[её]|теперь|снова|опять|уже|наконец)\s+работает|работает\s+(?:корректно|правильно|как\s+надо|как\s+ожидалось|исправно|стабильно)|вс[её]\s+(?:ок|окей|в\s+порядке))(?![\p{L}\p{N}_])(?!\s+(?:ли|буду|будешь|будет|будем|будете|будут)(?![\p{L}\p{N}_]))/iu;
const QUESTION_END_RE = /\?[)\]"'”’!?]*$/u;
const WORD_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const NAME_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._/+:-]*$/;
const RESERVED_CANDIDATES = new Set(['this', 'that', 'it', 'something', 'yes', 'no', 'not']);
const BARE_BINARY_REJECTED = new Set(['please', 'pick', 'choose', 'select', 'use', 'can', 'could', 'do', 'does', 'is', 'are', 'should', 'would', 'will', 'which', 'what', 'who', 'where', 'when', 'why', 'how']);
const DECLARATION_AFTER_AUXILIARY = new Set(['be', 'been', 'have']);
const ACTION_AUXILIARIES = new Set(['am', 'are', 'be', 'been', 'being', 'can', 'could', 'did', 'do', 'does', 'had', 'has', 'have', 'is', 'may', 'might', 'must', 'shall', 'should', 'was', 'were', 'will', 'would']);
const LIVENESS_STATUSES = ['ruled out', 'eliminated', 'discarded', 'not viable', 'no longer an option', 'already chosen', 'already selected', 'already resolved'];
const CARDINALITY_STATUSES = ['ruled out', 'eliminated', 'discarded', 'not viable', 'no longer an option', 'resolved', 'already chosen', 'already selected', 'already resolved'];
const LIST_STATUSES = ['ruled out', 'eliminated', 'discarded', 'not viable', 'no longer an option'];
const SELECTION_CLOSERS = new Set([
  'which option should i choose?',
  'which option should i use?',
  'which option should i take?',
  'which approach should i choose?',
  'which approach should i use?',
  'which approach should i take?',
  'which path should i choose?',
  'which path should i use?',
  'which path should i take?',
  'which one should i choose?',
  'which one should i use?',
  'which one should i take?',
  'which should i choose?',
  'which should i use?',
  'which should i take?',
]);
const BLOCKER_PATTERNS = [
  // Unconditional skips only: no argument, a title literal, or an argument
  // list that continues on the next line. The scan text has string literals
  // blanked to spaces, so a title leaves `.skip(   ,` / `.skip(   )`. A runtime
  // condition as the first argument (Playwright's `test.skip(!ENABLED, 'why')`
  // or `test.skip(({ browserName }) => ..., 'why')`) is a legitimate gate.
  { kind: 'skipped test', pattern: /\b(?:it|test|describe)\.skip\s*\(\s*(?:\)|,|$)/i },
  { kind: 'focused test', pattern: /\b(?:it|test|describe)\.only\s*\(/i },
  { kind: 'placeholder TODO', pattern: /\bTODO\b(?:\([^)]*\))?\s*:?\s*(?:implement|fix|replace|stub|placeholder|later|follow[- ]?up|wire|add\b|fill)/i },
  // The message is a string literal, which the scan text blanks. `throw new Error(`
  // is read in code only (no strings, no comments), and the literal is read from
  // the raw line at the same offset.
  { kind: 'unimplemented throw', pattern: /throw\s+new\s+Error\s*\(/gi, literal: /^\s*["'`](?:TODO|Not implemented|unimplemented|stub)/i },
  { kind: 'placeholder return', pattern: /\breturn\s+(?:null|undefined)\s*;?\s*\/\/\s*(?:TODO|stub|placeholder|not implemented)/i },
  { kind: 'placeholder implementation', pattern: /\b(?:stub|placeholder|not implemented|unimplemented)\s+(?:implementation|branch|path|test|coverage)\b/i },
];

// Korean completion claims mirror the English list, e.g. 완료했다/완성했다 (done,
// complete), 끝났다/마쳤다 (finished), 구현했다 (implemented), 고쳤다 (fixed), 해결했다
// (resolved), 다 됐다 (all set), 리뷰 준비가 됐다/병합할 준비가 됐다 (ready for
// review/merge), and 완료 at the end of a sentence or line. Only declarative past
// forms count, so the negatives that follow the verb (완료하지 못했다, 끝나지 않았다)
// never match; 수정했다 (edited) is left out because it reports progress. A claim
// prefixed by 미, negated by a word such as 안/못 right before it, softened by a word
// such as 거의/일부/대부분 within two words (markdown emphasis such as **
// between them does not hide the word), or asked ("끝났나요?", "**고쳤어요**?") does
// not count. Neither does a claim quoted as reported speech ("완료했습니다"라고
// 말할 수 없습니다), and the softener also reaches a compound such as 거의
// 구현완료 by skipping up to six letters glued to the claim; the bound keeps the
// lookbehind linear on long runs of Hangul. Word tokens leave out _ so they
// never overlap the emphasis markers, which keeps the lookbehind linear on
// long ____ rule lines. Word boundaries also read _ as markdown, so
// __고쳤습니다__ counts and __못__ still negates, while a claim followed by _
// and a letter (구현됨_여부) is an identifier.
// Korean compounds without spaces (구현완료), so there is no leading word
// boundary; \b is ASCII-only in JS anyway.
const KOREAN_COMPLETION_CLAIM_RE = /(?<!미)(?<!(?<![\p{L}\p{N}])(?:안|못|덜)[*_~]*\s+[*_~]*)(?<!(?<![\p{L}\p{N}])(?:거의|일부분|일부|부분적으로|부분|절반|반쯤|반만|대부분)(?:만|을|를|은|는|의|이|가)?[*_~]*\s+(?:[*_~]*[\p{L}\p{N}-]+[*_~]*\s+){0,2}[*_~]*[\p{L}\p{N}]{0,6})(?:(?:완료|완성|구현|해결|마무리)(?:했|하였|됐|되었)(?:습니다|어요|다|음)|(?:완료|완성|구현|해결|마무리)됨|(?:끝났|끝냈|마쳤|고쳤)(?:습니다|어요|다|음)|(?<![\p{L}\p{N}])다\s+(?:됐|되었)(?:습니다|어요|다|음)|(?:(?:리뷰|검토|QA)\s*|(?:병합|머지|배포|릴리스|출시)\s*(?:할\s+)?)준비가?\s*(?:됐|되었|끝났)(?:습니다|어요|다|음)|완료(?:입니다)?(?=(?:[\s*_~]|\p{Extended_Pictographic}|️)*(?:[.!]|$)))(?!_*[\p{L}\p{N}])(?![*_~]*["'”’」』]\s*(?:이)?라[고는])(?![\s.…*_~]*[?？])/imu;

// The question exemption is off unless OMC_DRIFT_GUARD_QUESTION_EXEMPT=1. Off, an
// English completion word anywhere in the message is a claim, as on dev.
function questionExemptionOn() {
  return process.env.OMC_DRIFT_GUARD_QUESTION_EXEMPT === '1';
}

function claimsCompletion(message) {
  const exempt = questionExemptionOn();
  if (KOREAN_COMPLETION_CLAIM_RE.test(message)) return true;
  if (!exempt && ENGLISH_COMPLETION_RE.test(message)) return true;
  // Fold soft wraps before stripping emphasis. Preserve paragraph breaks,
  // explicit hard breaks and new Markdown blocks as clause boundaries.
  const folded = message.replace(/\r\n?/g, '\n')
    // A heading ends its own block even when ordinary prose follows.
    .replace(/^[ \t]*#{1,6}[ \t][^\n]*\n/gm, '$&\n')
    .replace(/(?<!  |\\|\n)\n(?![ \t]*(?:\n|>|(?:[-+*]|\d+[.)]|#{1,6})[ \t]))/g, ' ');
  // Strip emphasis at word edges without splitting snake_case identifiers.
  const plain = folded.replace(/(?<![\p{L}\p{N}_])(\*{1,3}|_{1,3})([^*_\r\n]+)\1(?![\p{L}\p{N}_])/gu, '$2');
  // A question may extend beyond the matched phrase. Keep separate assertions.
  // A sentence ends at . ! ? ; (and any closing brackets or quotes after it) only
  // before a space or the end, so `index.ts` stays whole.
  for (const clause of plain.split(/[\r\n]|(?<=[.!?;]+[)\]"'”’]*)(?=\s|$)/u)) {
    if (exempt && ENGLISH_COMPLETION_RE.test(clause) && !isEnglishQuestion(clause)) return true;
    if (!QUESTION_END_RE.test(clause) && RUSSIAN_COMPLETION_RE.test(clause)) return true;
  }
  return false;
}

// A clause ending in ? (closing brackets, quotes and !? marks may follow) is a
// question. An English question also opens with an auxiliary, so a claim with a
// question after it, such as "Done, want me to push?", still counts as a claim.
// A declaration in the same clause keeps it a claim: "Should be fixed now, can you
// retry?" and "Have implemented all of it, want me to push?" are claims.
// Consulted only with OMC_DRIFT_GUARD_QUESTION_EXEMPT=1.
function isEnglishQuestion(clause) {
  if (!QUESTION_END_RE.test(clause)) return false;
  const [first = '', second = ''] = clause.replace(/^[\s("'“‘\[*_~]+/u, '').split(/[\s?]/u);
  if (!ACTION_AUXILIARIES.has(first.toLowerCase())) return false;
  return !DECLARATION_AFTER_AUXILIARY.has(second.replace(/[^A-Za-z]/g, '').toLowerCase()) && !ENGLISH_COMPLETION_RE.test(second);
}

function skippedByEnv() {
  if (process.env.DISABLE_OMC === '1' || process.env.DISABLE_OMC === 'true') return true;
  return (process.env.OMC_SKIP_HOOKS || '').split(',').map(s => s.trim()).includes(HOOK_NAME);
}

function safeJsonParse(text) {
  try { return JSON.parse(text || '{}'); } catch { return {}; }
}

function lastAssistantMessage(input) {
  if (input && Object.prototype.hasOwnProperty.call(input, 'last_assistant_message')) {
    const canonical = input.last_assistant_message;
    return typeof canonical === 'string' ? canonical.trim() : '';
  }
  for (const key of ['lastAssistantMessage', 'message', 'output', 'response', 'text']) {
    const value = input?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function isCodePath(path) {
  return CODE_EXTENSIONS.has(extname(path).toLowerCase());
}

function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, windowsHide: true });
  } catch { return ''; }
}

function changedCodePaths(cwd) {
  const names = new Set();
  for (const line of git(cwd, ['diff', '--name-only', 'HEAD', '--']).split('\n')) {
    const path = line.trim();
    if (path && isCodePath(path)) names.add(path);
  }
  for (const line of git(cwd, ['ls-files', '--others', '--exclude-standard']).split('\n')) {
    const path = line.trim();
    if (path && isCodePath(path)) names.add(path);
  }
  return [...names];
}

function addedLinesForPath(cwd, path) {
  const diff = git(cwd, ['diff', '--unified=0', 'HEAD', '--', path]);
  if (diff) {
    const added = [];
    let newLine = 0;
    for (const line of diff.split('\n')) {
      const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        newLine = Number.parseInt(hunk[1], 10);
        continue;
      }
      if (line.startsWith('+++') || line.startsWith('---') || newLine === 0) continue;
      if (line.startsWith('+')) {
        added.push({ lineNumber: newLine, text: line.slice(1) });
        newLine += 1;
      } else if (!line.startsWith('-')) {
        newLine += 1;
      }
    }
    return added;
  }
  const fullPath = join(cwd, path);
  if (!existsSync(fullPath)) return [];
  try {
    return readFileSync(fullPath, 'utf8')
      .split('\n')
      .map((text, index) => ({ lineNumber: index + 1, text }));
  } catch { return []; }
}

// keepComments: the scan text keeps comment text for the blocker patterns; the
// code-only text blanks comments, so a pattern can ignore them.
function stripQuotedAndRegexLiterals(line, keepComments = true) {
  // A line that continues a block comment (` * text`) is comment text as a whole.
  if (/^\s*\*(?:\s|$)/.test(line)) return keepComments ? line : ' '.repeat(line.length);
  let result = '';
  let quote = '';
  let escaped = false;
  let inRegex = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    const prev = line[index - 1] || '';
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = '';
      }
      result += ' ';
      continue;
    }
    if (inRegex) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '/') {
        inRegex = false;
      }
      result += ' ';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      result += ' ';
      continue;
    }
    // A comment keeps its text and its quotes: an apostrophe in `// don't` would
    // otherwise open a string that blanks the rest of the line.
    if (char === '/' && line[index + 1] === '/') return result + (keepComments ? line.slice(index) : ' '.repeat(line.length - index));
    if (char === '#' && (index === 0 || /\s/.test(prev))) return result + (keepComments ? line.slice(index) : ' '.repeat(line.length - index));
    if (char === '/' && line[index + 1] === '*') {
      // A block comment on one line: its text and quotes stay, and code after `*/` is read as usual.
      const close = line.indexOf('*/', index + 2);
      const stop = close < 0 ? line.length : close + 2;
      result += keepComments ? line.slice(index, stop) : ' '.repeat(stop - index);
      index = stop - 1;
      continue;
    }
    if (char === '/' && line[index + 1] !== '*' && startsRegexLiteral(line, index)) {
      inRegex = true;
      result += ' ';
      continue;
    }
    result += char;
  }
  return result;
}

// A slash divides only after an operand: an identifier, a number, a closing
// bracket or brace, a closed string, the * that ends a block comment, or the <
// of a JSX closing tag. Everywhere else it opens a regex literal, so an operator
// such as =>, && or ! is covered without listing each one. A keyword such as
// return is not an operand, and whitespace before the slash does not count, so
// `a / b` divides while `return /x/` and `l => /x/` open a regex.
function startsRegexLiteral(line, index) {
  let end = index - 1;
  while (end >= 0 && /\s/.test(line[end])) end -= 1;
  if (end < 0) return true;
  const tail = line.slice(Math.max(0, end - 16), end + 1);
  if (/(?:^|[^\p{L}\p{N}_$.])(?:return|typeof|case|void|throw|await|yield|else|do)$/u.test(tail)) return true;
  if (tail.endsWith('=>')) return true;
  // A path (./x, ~/x), a postfix ++ or --, and a shell redirect (> /x) all end in an operand or an operator that cannot start a regex.
  return !/[\p{L}\p{N}_$)\]}'"`*<>.~+-]$/u.test(tail);
}

// One `git diff` for all changed code files instead of one spawn per path
// (addedLinesForPath). A git spawn costs about 45 ms on Windows, so with 50
// changed files the per-path route overran the 2500 ms inner budget run.cjs gives
// this 3 s Stop hook, and the guard failed open without checking anything.
// The diff selects code files by extension pathspecs instead of listing paths, so
// its command line stays short however many files changed: 200 long paths pass
// the 32,767-character Windows limit, and `git diff` has no --pathspec-from-file.
// --src-prefix/--dst-prefix pin the "a/" and "b/" header prefixes, which
// diff.mnemonicPrefix, diff.noprefix and diff.srcPrefix/dstPrefix otherwise change.
// --no-renames keeps the per-file view: upstream diffs each path alone, where a
// renamed file reads as added in full.
// Returns null when git fails, so the caller keeps the upstream per-path route.
const DIFF_CODE_PATHSPECS = [...CODE_EXTENSIONS].map((extension) => `:(top,glob,icase)**/*${extension}`);

// The path of a `diff --git a/<path> b/<path>` line when both sides name it; null
// for a quoted path.
function diffGitPath(pair) {
  const half = (pair.length - 5) / 2;
  if (!Number.isInteger(half) || half < 1 || !pair.startsWith('a/') || pair.slice(2 + half, 5 + half) !== ' b/') return null;
  const path = pair.slice(2, 2 + half);
  return path === pair.slice(5 + half) ? path : null;
}

function addedLinesByPath(cwd) {
  let diff;
  try {
    diff = execFileSync('git', ['diff', '--unified=0', '--no-color', '--no-ext-diff', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', 'HEAD', '--', ...DIFF_CODE_PATHSPECS], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  } catch { return null; }
  // Every file the diff names is recorded, also with no added lines (deleted,
  // mode-only, binary), so it is not taken for a path the parse missed.
  const byPath = new Map();
  const record = (path) => {
    if (!byPath.has(path)) byPath.set(path, []);
    return path;
  };
  let current = null;
  let inHeader = false;
  let newLine = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const path = diffGitPath(line.slice('diff --git '.length));
      current = path === null ? null : record(path);
      inHeader = true;
      newLine = 0;
      continue;
    }
    if (inHeader) {
      if (line.startsWith('+++ ')) {
        const target = line.slice(4).replace(/\t$/, '');
        current = target.startsWith('b/') ? record(target.slice(2)) : null;
        continue;
      }
      if (!line.startsWith('@@')) continue;
      inHeader = false;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number.parseInt(hunk[1], 10);
      continue;
    }
    if (current === null || newLine === 0) continue;
    if (line.startsWith('+')) {
      byPath.get(current).push({ lineNumber: newLine, text: line.slice(1) });
      newLine += 1;
    } else if (!line.startsWith('-') && !line.startsWith('\\')) {
      newLine += 1;
    }
  }
  return byPath;
}

// Untracked files have no diff against HEAD: scan them whole, as upstream does.
function wholeFileLines(cwd, path) {
  const fullPath = join(cwd, path);
  if (!existsSync(fullPath)) return [];
  try {
    return readFileSync(fullPath, 'utf8')
      .split('\n')
      .map((text, index) => ({ lineNumber: index + 1, text }));
  } catch { return []; }
}

// changedCodePaths split by source, so only untracked files get the whole-file scan.
function changedCodePathGroups(cwd) {
  const pick = (output) => output.split('\n').map((line) => line.trim()).filter((path) => path && isCodePath(path));
  return {
    tracked: pick(git(cwd, ['diff', '--name-only', 'HEAD', '--'])),
    untracked: pick(git(cwd, ['ls-files', '--others', '--exclude-standard'])),
  };
}

function findCompletionBlockers(cwd) {
  const blockers = [];
  const { tracked, untracked } = changedCodePathGroups(cwd);
  const trackedPaths = new Set(tracked);
  const batched = tracked.length > 0 ? addedLinesByPath(cwd) : new Map();
  for (const path of new Set([...tracked, ...untracked])) {
    // A tracked path the batched diff did not name (one it quotes, say) takes the
    // upstream per-path diff; it never falls back to a whole-file scan, which would
    // report TODOs committed before this session as new work.
    const lines = !trackedPaths.has(path)
      ? wholeFileLines(cwd, path)
      : (batched && batched.has(path) ? batched.get(path) : addedLinesForPath(cwd, path));
    lines.forEach(({ lineNumber, text }) => {
      const scanText = stripQuotedAndRegexLiterals(text);
      const codeText = stripQuotedAndRegexLiterals(text, false);
      for (const { kind, pattern, literal } of BLOCKER_PATTERNS) {
        const matched = literal
          ? [...codeText.matchAll(pattern)].some(match => literal.test(text.slice(match.index + match[0].length)))
          : pattern.test(scanText);
        if (matched) {
          blockers.push({ path, line: lineNumber, kind, text: text.trim().slice(0, 160) });
          break;
        }
      }
    });
  }
  return blockers.slice(0, 8);
}

function isAsciiWhitespace(char) {
  return char === ' ' || char === '\t' || char === '\r' || char === '\n';
}

function trimAscii(value) {
  return value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
}

function lineEndAt(text, start) {
  const nextNewline = text.indexOf('\n', start);
  return nextNewline === -1 ? text.length : nextNewline;
}

function maskDecisionNoise(message) {
  const chars = message.split('');
  const uncertainties = [];

  function maskRange(start, end) {
    for (let index = start; index < end; index += 1) {
      if (chars[index] !== '\n') chars[index] = ' ';
    }
  }

  function addUncertainty(start, end, reason) {
    uncertainties.push({ start, end, reason });
  }

  function runLength(start, character) {
    let end = start;
    while (message[end] === character) end += 1;
    return end - start;
  }

  function findFenceClose(start, character, minimumLength) {
    for (let index = start; index < message.length; index += 1) {
      if (message[index] === character && runLength(index, character) >= minimumLength) return index;
    }
    return -1;
  }

  function findInlineClose(start, delimiter) {
    for (let index = start; index < message.length; index += 1) {
      if (message.startsWith(delimiter, index)) return index;
    }
    return -1;
  }

  function findQuoteClose(start, quote) {
    let escaped = false;
    for (let index = start; index < message.length; index += 1) {
      const character = message[index];
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        return index;
      }
    }
    return -1;
  }

  function isRegexStart(index) {
    let previous = index - 1;
    while (previous >= 0 && (message[previous] === ' ' || message[previous] === '\t')) previous -= 1;
    if (previous < 0) return false;
    if ('=([{:,'.includes(message[previous])) return true;
    return /\breturn$/.test(message.slice(0, previous + 1));
  }

  function findRegexClose(start, lineEnd) {
    let escaped = false;
    let inCharacterClass = false;
    for (let index = start; index < lineEnd; index += 1) {
      const character = message[index];
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '[') {
        inCharacterClass = true;
      } else if (character === ']') {
        inCharacterClass = false;
      } else if (character === '/' && !inCharacterClass) {
        return index;
      }
    }
    return -1;
  }

  function ternaryExpressionStart(index, lineStart) {
    const before = message.slice(lineStart, index).replace(/[ \t]+$/, '');
    const match = before.match(/([A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*|\([^()]*\))*)$/);
    if (!match || match.index === undefined) return -1;
    const expressionStart = lineStart + match.index;
    let previous = expressionStart - 1;
    while (previous >= lineStart && (message[previous] === ' ' || message[previous] === '\t')) previous -= 1;
    if (previous < lineStart) return expressionStart;
    if ('=;([{,:'.includes(message[previous])) return expressionStart;
    return /\b(?:return|const|let|var)$/.test(message.slice(lineStart, previous + 1)) ? expressionStart : -1;
  }

  for (let index = 0; index < message.length;) {
    if (index === 0 || message[index - 1] === '\n') {
      let firstToken = index;
      while (message[firstToken] === ' ' || message[firstToken] === '\t') firstToken += 1;
      if (message[firstToken] === '>') {
        const end = lineEndAt(message, index);
        maskRange(index, end);
        index = end;
        continue;
      }
    }

    const character = message[index];
    if ((character === '`' || character === '~') && runLength(index, character) >= 3) {
      const length = runLength(index, character);
      const close = findFenceClose(index + length, character, length);
      if (close >= 0) {
        maskRange(index, close + runLength(close, character));
        index = close + runLength(close, character);
      } else {
        maskRange(index, message.length);
        addUncertainty(index, message.length, 'unclosed-fence');
        break;
      }
      continue;
    }

    if (character === '`') {
      const length = runLength(index, '`');
      const delimiter = '`'.repeat(length);
      const close = findInlineClose(index + length, delimiter);
      if (close >= 0) {
        maskRange(index, close + length);
        index = close + length;
      } else {
        maskRange(index, message.length);
        addUncertainty(index, message.length, 'unclosed-inline-code');
        break;
      }
      continue;
    }

    if (character === '"' || character === "'") {
      const previous = message[index - 1] || '';
      const next = message[index + 1] || '';
      if (character === "'" && /[A-Za-z0-9]/.test(previous) && /[A-Za-z0-9]/.test(next)) {
        index += 1;
        continue;
      }
      const close = findQuoteClose(index + 1, character);
      if (close >= 0) {
        maskRange(index, close + 1);
        index = close + 1;
      } else {
        maskRange(index, message.length);
        addUncertainty(index, message.length, 'unclosed-quote');
        break;
      }
      continue;
    }

    if (character === '‘' || character === '“') {
      const closeCharacter = character === '‘' ? '’' : '”';
      const close = message.indexOf(closeCharacter, index + 1);
      if (close >= 0) {
        maskRange(index, close + 1);
        index = close + 1;
      } else {
        maskRange(index, message.length);
        addUncertainty(index, message.length, 'unclosed-quote');
        break;
      }
      continue;
    }

    if (character === '/' && isRegexStart(index)) {
      const lineEnd = lineEndAt(message, index);
      const close = findRegexClose(index + 1, lineEnd);
      if (close >= 0) {
        let end = close + 1;
        while (/[A-Za-z]/.test(message[end] || '')) end += 1;
        maskRange(index, end);
        index = end;
      } else {
        maskRange(index, lineEnd);
        addUncertainty(index, lineEnd, 'ambiguous-regex');
        index = lineEnd;
      }
      continue;
    }

    if (character === '?') {
      const lineStart = message.lastIndexOf('\n', index - 1) + 1;
      const lineEnd = lineEndAt(message, index);
      const expressionStart = ternaryExpressionStart(index, lineStart);
      const codeContext = /\b(?:const|let|var|return)\b|=|;/.test(message.slice(lineStart, lineEnd));
      if (expressionStart >= 0 && codeContext) {
        const colon = message.indexOf(':', index + 1);
        if (colon >= 0 && colon < lineEnd) {
          maskRange(expressionStart, lineEnd);
          index = lineEnd;
        } else {
          maskRange(index, lineEnd);
          addUncertainty(index, lineEnd, 'malformed-ternary');
          index = lineEnd;
        }
        continue;
      }
    }

    index += 1;
  }

  return { masked: chars.join(''), uncertainties };
}

function isSentenceBoundaryAt(text, index) {
  const character = text[index];
  if (character === '\n' || character === '!' || character === '?') return true;
  if (character !== '.') return false;
  return !/[A-Za-z0-9._/+:-]/.test(text[index - 1] || '')
    || !/[A-Za-z0-9._/+:-]/.test(text[index + 1] || '');
}

function extractClosingQuestion(masked, original) {
  let end = masked.length;
  while (true) {
    const previousEnd = end;
    while (end > 0 && isAsciiWhitespace(masked[end - 1])) end -= 1;
    while (end > 0 && [')', ']', '}', '"', "'", '`'].includes(masked[end - 1])) end -= 1;
    if (end === previousEnd) break;
  }
  if (end === 0 || masked[end - 1] !== '?') return null;

  const questionEnd = end;
  let questionStart = 0;
  for (let index = questionEnd - 2; index >= 0; index -= 1) {
    if (isSentenceBoundaryAt(masked, index)) {
      questionStart = index + 1;
      break;
    }
  }
  while (questionStart < questionEnd && isAsciiWhitespace(masked[questionStart])) questionStart += 1;
  const text = trimAscii(masked.slice(questionStart, questionEnd));
  if (!text.endsWith('?')) return null;
  return {
    text,
    start: questionStart,
    end: questionEnd,
    source: original.slice(questionStart, questionEnd),
  };
}
function hasAmbiguousPreviousLine(masked, question) {
  const lineStart = masked.lastIndexOf('\n', question.start - 1) + 1;
  if (lineStart === 0) return false;
  const previousLineEnd = lineStart - 1;
  const previousLineStart = masked.lastIndexOf('\n', previousLineEnd - 1) + 1;
  const previousLine = trimAscii(masked.slice(previousLineStart, previousLineEnd));
  return previousLine !== '' && !/[.!?]$/.test(previousLine);
}


function stripBalancedOuterEmphasis(value) {
  const pairs = [['**', '**'], ['__', '__'], ['*', '*'], ['_', '_']];
  for (const [opening, closing] of pairs) {
    if (value.startsWith(opening) && value.endsWith(closing) && value.length > opening.length + closing.length) {
      return value.slice(opening.length, -closing.length);
    }
  }
  return value;
}

function normalizeCandidate(raw) {
  let value = trimAscii(raw);
  value = stripBalancedOuterEmphasis(value);
  value = trimAscii(value).replace(/^[*_~()[\]{}.,:;!]+|[*_~()[\]{}.,:;!]+$/g, '');
  value = value.replace(/[ \t\r\n]+/g, ' ');
  value = value.replace(/^(?:a|an|the) /i, '');
  return value.toLowerCase();
}

function classifyCandidate(raw) {
  const normalized = normalizeCandidate(raw);
  const escape = normalized === 'other' || normalized === 'other/free-form';
  return {
    raw,
    normalized,
    substantive: normalized !== '' && !RESERVED_CANDIDATES.has(normalized) && !escape,
    liveness: 'live',
    escape,
  };
}

function classifyCandidateLiveness(status) {
  return LIVENESS_STATUSES.includes(status.toLowerCase()) ? 'eliminated' : 'unknown';
}

function collapseCandidateIdentities(candidates) {
  const identities = new Map();
  let unknown = false;
  for (const candidate of candidates) {
    if (candidate.liveness === 'unknown') unknown = true;
    const previous = identities.get(candidate.normalized);
    if (!previous) {
      identities.set(candidate.normalized, { ...candidate });
      continue;
    }
    if (previous.substantive !== candidate.substantive || previous.liveness !== candidate.liveness) {
      unknown = true;
    }
  }
  return { candidates: [...identities.values()], unknown };
}

function hasRelevantUncertainty(record, uncertainties) {
  return uncertainties.some(uncertainty => uncertainty.end > record.contextStart);
}

function hasExplicitFreeFormEscape(record) {
  return record.freeForm === true || record.candidates.some(candidate => candidate.escape);
}

function isWordSequence(value, minimum, maximum) {
  const tokens = value.split(' ');
  return tokens.length >= minimum && tokens.length <= maximum && tokens.every(token => WORD_RE.test(token));
}

function countTopLevelOr(value) {
  const positions = [];
  for (let index = value.indexOf(' or '); index >= 0; index = value.indexOf(' or ', index + 1)) positions.push(index);
  return positions;
}

function makeCandidateRecord(source, question, candidates) {
  return {
    source,
    subtype: 'named-candidates',
    contextStart: question.start,
    contextEnd: question.end,
    questionStart: question.start,
    questionEnd: question.end,
    intent: source === 'binary-question' ? 'binary-interrogative' : 'selection-question',
    candidates,
    cardinality: null,
    unknown: false,
    freeForm: false,
  };
}

function buildBinaryQuestionEvidence(question) {
  const body = question.text.slice(0, -1);
  const records = [];

  function parseOperands(value, minimum, maximum) {
    const delimiters = countTopLevelOr(value);
    if (delimiters.length !== 1) return null;
    const left = value.slice(0, delimiters[0]);
    const right = value.slice(delimiters[0] + 4);
    if (!left || !right || left.includes(' and ') || right.includes(' and ')) return null;
    if (!isWordSequence(left, minimum, maximum) || !isWordSequence(right, minimum, maximum)) return null;
    return { left, right };
  }

  const bare = parseOperands(body, 1, 1);
  if (bare) {
    const normalizedLeft = normalizeCandidate(bare.left);
    const normalizedRight = normalizeCandidate(bare.right);
    if (!BARE_BINARY_REJECTED.has(normalizedLeft) && !BARE_BINARY_REJECTED.has(normalizedRight)) {
      records.push(makeCandidateRecord('binary-question', question, [classifyCandidate(bare.left), classifyCandidate(bare.right)]));
    }
  }

  const namedPrefix = body.match(/^(?:Would you prefer|Do you prefer) (.+)$/i);
  if (namedPrefix) {
    const operands = parseOperands(namedPrefix[1], 1, 6);
    if (operands) {
      records.push(makeCandidateRecord('binary-question', question, [classifyCandidate(operands.left), classifyCandidate(operands.right)]));
    }
  }

  const actionPrefix = body.match(/^Should I (.+)$/i);
  if (actionPrefix) {
    const operands = parseOperands(actionPrefix[1], 1, 8);
    if (operands) {
      const leftCandidate = classifyCandidate(operands.left);
      const rightCandidate = classifyCandidate(operands.right);
      const leftWords = leftCandidate.normalized.split(' ');
      const rightWords = rightCandidate.normalized.split(' ');
      const polarity = leftCandidate.normalized === `not ${rightCandidate.normalized}`
        || rightCandidate.normalized === `not ${leftCandidate.normalized}`
        || leftCandidate.normalized.replace(/^not /, '') === rightCandidate.normalized.replace(/^not /, '')
        || ACTION_AUXILIARIES.has(leftWords[0])
        || ACTION_AUXILIARIES.has(rightWords[0]);
      if (!polarity) records.push(makeCandidateRecord('binary-question', question, [leftCandidate, rightCandidate]));
    }
  }

  return records.length === 1 ? records[0] : null;
}

function isNamedSetupCandidate(value) {
  const unwrapped = trimAscii(stripBalancedOuterEmphasis(trimAscii(value)));
  const tokens = unwrapped.split(' ');
  return tokens.length >= 1 && tokens.length <= 4 && tokens.every(token => NAME_TOKEN_RE.test(token));
}

function parseNamedSetupEnumeration(core) {
  const parses = [];
  for (let delimiter = core.indexOf(' and '); delimiter >= 0; delimiter = core.indexOf(' and ', delimiter + 1)) {
    const candidates = [core.slice(0, delimiter), core.slice(delimiter + 5)];
    if (candidates.every(isNamedSetupCandidate)) parses.push(candidates);
  }

  const three = core.match(/^(.+), (.+), and (.+)$/);
  if (three && three.slice(1).every(isNamedSetupCandidate)) parses.push(three.slice(1));

  const four = core.match(/^(.+), (.+), (.+), and (.+)$/);
  if (four && four.slice(1).every(isNamedSetupCandidate)) parses.push(four.slice(1));

  return parses.length === 1 ? parses[0] : null;
}

function parseEnumerationWithSuffix(value) {
  const suffixes = ['are viable options', 'are viable', 'are options', 'were considered'];
  const parses = [];
  for (const suffix of suffixes) {
    const ending = ` ${suffix}`;
    if (!value.toLowerCase().endsWith(ending)) continue;
    const candidates = parseNamedSetupEnumeration(value.slice(0, -ending.length));
    if (candidates) parses.push(candidates);
  }
  return parses.length === 1 ? parses[0] : null;
}


function parseLivenessClause(value) {
  for (const status of LIVENESS_STATUSES) {
    for (const copula of [' is ', ' was ']) {
      if (!value.toLowerCase().endsWith(`${copula}${status}`)) continue;
      const candidate = value.slice(0, -`${copula}${status}`.length);
      if (isNamedSetupCandidate(candidate)) return { candidate, status };
    }
  }
  return null;
}

function parseLivenessSequence(value) {
  const parses = [];
  const single = parseLivenessClause(value);
  if (single) parses.push([single]);
  for (let delimiter = value.indexOf(' and '); delimiter >= 0; delimiter = value.indexOf(' and ', delimiter + 1)) {
    const left = parseLivenessClause(value.slice(0, delimiter));
    const right = parseLivenessClause(value.slice(delimiter + 5));
    if (left && right) parses.push([left, right]);
  }
  return parses.length === 1 ? parses[0] : null;
}

function buildNamedSetupRecord(setup, question) {
  if (!setup.text.endsWith('.')) return null;
  const sentence = setup.text.slice(0, -1);
  let enumerationText = sentence;
  let suffix = null;

  const semicolon = sentence.indexOf('; ');
  if (semicolon >= 0) {
    if (semicolon !== sentence.lastIndexOf('; ')) return null;
    enumerationText = sentence.slice(0, semicolon);
    suffix = { type: 'semicolon', value: sentence.slice(semicolon + 2) };
  } else {
    const freeFormMatches = [];
    for (let delimiter = sentence.indexOf(', or '); delimiter >= 0; delimiter = sentence.indexOf(', or ', delimiter + 1)) {
      freeFormMatches.push({
        enumerationText: sentence.slice(0, delimiter),
        value: sentence.slice(delimiter + 5),
      });
    }
    if (freeFormMatches.length > 0) {
      const valid = freeFormMatches.filter(match => parseEnumerationWithSuffix(match.enumerationText));
      if (valid.length !== 1) return null;
      enumerationText = valid[0].enumerationText;
      suffix = { type: 'free-form', value: valid[0].value };
    }
  }

  const rawCandidates = parseEnumerationWithSuffix(enumerationText);
  if (!rawCandidates) return null;
  const record = {
    ...makeCandidateRecord('adjacent-setup', question, rawCandidates.map(classifyCandidate)),
    contextStart: setup.start,
    contextEnd: question.end,
  };

  if (!suffix) return record;
  if (suffix.type === 'free-form') {
    const freeForm = suffix.value.match(/^(?:paste|provide|enter) the exact (.+)$/i)
      || suffix.value.match(/^describe (.+)$/i);
    if (!freeForm || !isWordSequence(freeForm[1], 1, 6)) return null;
    record.freeForm = true;
    return record;
  }

  if (suffix.value.toLowerCase() === 'the other module is unchanged') return record;

  const only = suffix.value.match(/^only (.+) remains$/i);
  if (only && isNamedSetupCandidate(only[1])) {
    const attached = record.candidates.filter(candidate => candidate.normalized === normalizeCandidate(only[1]));
    if (attached.length !== 1) {
      record.unknown = true;
      return record;
    }
    for (const candidate of record.candidates) candidate.liveness = candidate === attached[0] ? 'live' : 'eliminated';
    return record;
  }

  const clauses = parseLivenessSequence(suffix.value);
  if (!clauses) return null;
  for (const clause of clauses) {
    const attached = record.candidates.filter(candidate => candidate.normalized === normalizeCandidate(clause.candidate));
    if (attached.length !== 1) {
      record.unknown = true;
      continue;
    }
    attached[0].liveness = classifyCandidateLiveness(clause.status);
  }
  return record;
}

function classifyCardinality(setup, question) {
  const sentence = setup.text.toLowerCase();
  const nounPairs = new Map([['paths', 'path'], ['options', 'option'], ['approaches', 'approach']]);
  let minimumLiveCount = null;
  let phrase = null;

  for (const [plural] of nounPairs) {
    for (const prefix of ['i found', 'there are']) {
      const exact = `${prefix} two viable ${plural}.`;
      if (sentence === exact) {
        minimumLiveCount = 2;
        phrase = `two viable ${plural}`;
      }
    }
    if (sentence === `two viable ${plural} remain.`) {
      minimumLiveCount = 2;
      phrase = `two viable ${plural}`;
    }
  }

  for (const [plural, singular] of nounPairs) {
    for (const prefix of ['i found', 'there are']) {
      for (const copula of ['is', 'was']) {
        for (const status of CARDINALITY_STATUSES) {
          if (sentence === `${prefix} two viable ${plural}, but one ${singular} ${copula} ${status}.`) {
            minimumLiveCount = 'unknown';
            phrase = `two viable ${plural}`;
          }
          if (sentence === `one ${singular} ${copula} ${status}; two viable ${plural} remain.`) {
            minimumLiveCount = 2;
            phrase = `two viable ${plural}`;
          }
        }
      }
    }
  }

  if (minimumLiveCount === null) return null;
  return {
    source: 'adjacent-setup',
    subtype: 'cardinality',
    contextStart: setup.start,
    contextEnd: question.end,
    questionStart: question.start,
    questionEnd: question.end,
    intent: 'selection-question',
    candidates: [],
    cardinality: { phrase, start: setup.start, end: setup.start + phrase.length, minimumLiveCount },
    unknown: minimumLiveCount === 'unknown',
    freeForm: false,
  };
}

function extractAdjacentSetup(masked, question) {
  let setupEnd = question.start;
  while (setupEnd > 0 && isAsciiWhitespace(masked[setupEnd - 1])) setupEnd -= 1;
  if (setupEnd === 0 || masked[setupEnd - 1] !== '.') return null;
  let setupStart = 0;
  for (let index = setupEnd - 2; index >= 0; index -= 1) {
    if (isSentenceBoundaryAt(masked, index)) {
      setupStart = index + 1;
      break;
    }
  }
  while (setupStart < setupEnd && isAsciiWhitespace(masked[setupStart])) setupStart += 1;
  const text = trimAscii(masked.slice(setupStart, setupEnd));
  return text ? { start: setupStart, end: setupEnd, text } : null;
}

function buildAdjacentSetupEvidence(masked, question) {
  if (!SELECTION_CLOSERS.has(question.text.toLowerCase())) return null;
  const setup = extractAdjacentSetup(masked, question);
  if (!setup) return null;
  const records = [buildNamedSetupRecord(setup, question), classifyCardinality(setup, question)].filter(Boolean);
  return records.length === 1 ? records[0] : null;
}

function parseListItem(line) {
  const marker = line.match(/^(?:- |\* |\+ |[1-9]\. |[A-Za-z]\. )/);
  if (!marker) return null;
  let body = line.slice(marker[0].length);
  let status = null;
  for (const candidateStatus of LIST_STATUSES) {
    const emDashSuffix = ` — ${candidateStatus}`;
    const parentheticalSuffix = ` (${candidateStatus})`;
    if (body.toLowerCase().endsWith(emDashSuffix)) {
      body = body.slice(0, -emDashSuffix.length);
      status = candidateStatus;
      break;
    }
    if (body.toLowerCase().endsWith(parentheticalSuffix)) {
      body = body.slice(0, -parentheticalSuffix.length);
      status = candidateStatus;
      break;
    }
  }
  if (!isWordSequence(body, 1, 8)) return { invalid: true };
  return { body, status };
}

function buildOptionListEvidence(masked, question) {
  if (!SELECTION_CLOSERS.has(question.text.toLowerCase())) return null;
  const questionLineStart = masked.lastIndexOf('\n', question.start - 1) + 1;
  let lineEnd = questionLineStart - 1;
  if (lineEnd < 0) return null;
  const items = [];
  let sawBlank = false;

  while (lineEnd >= 0) {
    const lineStart = masked.lastIndexOf('\n', lineEnd - 1) + 1;
    const line = masked.slice(lineStart, lineEnd);
    if (trimAscii(line) === '') {
      if (items.length === 0) return null;
      sawBlank = true;
    } else {
      const item = parseListItem(line);
      if (!item) {
        sawBlank = false;
        break;
      }
      if (item.invalid) return null;
      items.unshift({ ...item, start: lineStart });
      sawBlank = false;
    }
    lineEnd = lineStart - 1;
  }
  if (lineEnd < 0) sawBlank = false;

  if (items.length < 2 || sawBlank) return null;
  const record = {
    ...makeCandidateRecord('option-list', question, items.map(item => classifyCandidate(item.body))),
    contextStart: items[0].start,
    contextEnd: question.end,
  };
  for (let index = 0; index < items.length; index += 1) {
    if (items[index].status) record.candidates[index].liveness = 'eliminated';
  }
  return record;
}

function isBlockingDecisionEvidence(record, uncertainties) {
  if (record.unknown || hasRelevantUncertainty(record, uncertainties)) return false;
  if (hasExplicitFreeFormEscape(record)) return false;
  if (record.cardinality) return record.cardinality.minimumLiveCount === 2;

  const collapsed = collapseCandidateIdentities(record.candidates);
  if (collapsed.unknown) return false;
  const liveCandidates = collapsed.candidates.filter(candidate => candidate.substantive && candidate.liveness === 'live');
  return liveCandidates.length >= 2;
}

function shouldBlockStructuredDecision(message) {
  const { masked, uncertainties } = maskDecisionNoise(message);
  const question = extractClosingQuestion(masked, message);
  if (!question) return false;
  let binaryRecord = buildBinaryQuestionEvidence(question);
  if (binaryRecord && hasAmbiguousPreviousLine(masked, question)) binaryRecord = null;
  const records = [
    binaryRecord,
    buildAdjacentSetupEvidence(masked, question),
    buildOptionListEvidence(masked, question),
  ].filter(Boolean);
  if (records.length !== 1) return false;
  return isBlockingDecisionEvidence(records[0], uncertainties);
}

function makeBlock(reason) {
  return { decision: 'block', reason };
}

// The plan turn guard is loaded only with OMC_PLAN_TURN_GUARD=1, so a lib/ copy that cannot load
// does not stop this hook while the guard is off. A failed load fails open.
async function loadPlanTurnGuard() {
  if (process.env.OMC_PLAN_TURN_GUARD !== '1') return null;
  try {
    return await import('./lib/plan-turn-guard.mjs');
  } catch {
    return null;
  }
}

async function main() {
  if (skippedByEnv()) {
    console.log(JSON.stringify({ suppressOutput: true }));
    return;
  }
  const input = safeJsonParse(await readStdin());
  // Claude Code docs warn Stop hooks receive stop_hook_active while already
  // continuing from a Stop hook; fail open to avoid self-reinforcing loops.
  if (input.stop_hook_active === true || input.stopHookActive === true) {
    console.log(JSON.stringify({ suppressOutput: true }));
    return;
  }

  const message = lastAssistantMessage(input);
  if (shouldBlockStructuredDecision(message)) {
    console.log(JSON.stringify(makeBlock('[WORKFLOW DRIFT GUARD] The final response contains a supported local selection fork that should be asked with structured AskUserQuestion. Continue by calling AskUserQuestion with 2-4 options and keep allowOther enabled unless free-form input is unsafe.')));
    return;
  }

  // Opt-in plan turn guard (OMC_PLAN_TURN_GUARD=1): a plan-mode turn ends with AskUserQuestion or ExitPlanMode.
  const planTurn = await loadPlanTurnGuard();
  if (planTurn) {
    const planTurnState = await planTurn.readPlanTurnState(input);
    if (planTurn.shouldBlockPlanTurn(input, planTurnState) && await planTurn.recordPlanTurnBlock(input, planTurnState)) {
      console.log(JSON.stringify(makeBlock('[WORKFLOW DRIFT GUARD] This plan-mode turn ended without a question or a plan. Ask the open question with AskUserQuestion, or present the plan with ExitPlanMode.')));
      return;
    }
  }

  const cwd = typeof input.cwd === 'string' ? input.cwd : (typeof input.directory === 'string' ? input.directory : process.cwd());
  if (message && claimsCompletion(message)) {
    const blockers = findCompletionBlockers(cwd);
    if (blockers.length > 0) {
      const details = blockers.map(b => `${b.path}:${b.line} ${b.kind} — ${b.text}`).join('\n');
      console.log(JSON.stringify(makeBlock(`[WORKFLOW DRIFT GUARD] Completion was claimed while changed code still contains TODO/stub/skipped-test blockers. Resolve them or explicitly report the blocker instead of claiming completion.\n${details}`)));
      return;
    }
  }

  console.log(JSON.stringify({ suppressOutput: true }));
}

main().catch((error) => {
  console.error(`[workflow-drift-guard] ${error instanceof Error ? error.message : String(error)}`);
  console.log(JSON.stringify({ suppressOutput: true }));
});
