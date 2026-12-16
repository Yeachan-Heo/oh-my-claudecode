#!/usr/bin/env node
// Adapted from pstack no-comments, no-prose and unslop by Lauren Tan:
// https://github.com/cursor/plugins/tree/main/pstack
// Report validation is not semantic approval or evidence authentication.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const DISCLAIMER = 'Human review required: candidates and declared evidence are not semantic audit completion. No commands executed or files changed.';
const PHRASES = [
  [5, /\bexperts believe\b/gi],
  [7, /\b(?:additionally|crucial|delve|enhance|foster|landscape|pivotal|showcase|testament|underscore|vibrant)\b/gi],
  [8, /\b(?:serves as|stands as)\b/gi],
  [9, /\bnot just\b[^\n.!?]{1,100}?\bbut\b/gi],
  [20, /\bI hope this helps!|\blet me know if\b/gi],
  [22, /^(?:Great question!|You're absolutely right[.!])/gim],
  [23, /\b(?:in order to|it is important to note that)\b/gi],
  [31, /\b(?:utilize|leverage)\b/gi],
];
const KEEP = ['legal', 'public-api', 'external-constraint', 'style-directive', 'issue-link', 'intentional-fail-open', 'uncertain'];
const DELETE = ['narration', 'banner', 'dead-code', 'workaround', 'our-code-surprise'];
const PROTECTED = /\b(?:copyright|license|SPDX|external|vendor|protocol|platform|IMPORTANT)\b|@(?:public|api|param|returns?|throws|ts-ignore|ts-expect-error|ts-nocheck|ts-check)\b|eslint-(?:disable|enable)|prettier-ignore|istanbul ignore|c8 ignore|biome-ignore|deno-lint-ignore|tslint:|https?:\/\/|\bfail[ -]open\b|do not (?:remove|change)|talk to|source(?:Mapping)?URL\s*=|^\/\/\/|^\/\*\*/i;

const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const localPath = (value) => nonempty(value) && !/[\\:*?<>|]/.test(value)
  && !Array.from(value).some((char) => char.charCodeAt(0) < 32)
  && value.split('/').every((part) => part && part !== '.' && part !== '..');
const blank = (value) => value.replace(/[^\r\n]/g, ' ');

function object(value, label, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new TypeError(`${label}: unknown field ${key}`);
  }
}

function array(value, label) {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
}

function common(report, keys) {
  object(report, 'report', ['version', 'scope', 'attempt', ...keys]);
  if (report.version !== 1) throw new TypeError('report.version must be 1');
  if (![1, 2].includes(report.attempt)) throw new TypeError('report.attempt must be 1 or 2 (one rerun maximum)');
  array(report.scope, 'report.scope');
  if (!report.scope.length || report.scope.some((path) => !localPath(path)) || new Set(report.scope).size !== report.scope.length) {
    throw new TypeError('report.scope must contain unique repository-relative file paths, without globs or traversal');
  }
  return [];
}

function issue(issues, id, message, path) {
  issues.push({ id, message, ...(path === undefined ? {} : { path }) });
}

function scoped(report, entry, issues) {
  if (!report.scope.includes(entry.path)) issue(issues, 'report.scope', 'Entry is outside the explicit file scope', entry.path);
}

function unique(values, issues) {
  if (new Set(values).size !== values.length) issue(issues, 'report.duplicate', 'Duplicate entries are ambiguous');
}

function result(mode, report, issues, extra = {}) {
  return {
    version: 1, mode, ok: issues.length === 0, semanticAuditComplete: false,
    issues, next: issues.length ? (report.attempt === 1 ? 'retry-once' : 'fail-and-report-open') : 'human-review',
    disclaimer: DISCLAIMER, ...extra,
  };
}

function proseOnly(text) {
  let fence;
  const lines = text.split('\n').map((line) => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      return blank(line);
    }
    if (marker) { fence = marker[1]; return blank(line); }
    return /^(?: {4}|\t| {0,3}>)/.test(line) ? blank(line) : line;
  }).join('\n');
  // ponytail: this is a bounded Markdown subset, not a parser; raw HTML and multiline quotations require manual scoping.
  return lines
    .replace(/(`+)[\s\S]*?\1(?!`)/g, blank)
    .replace(/(?:https?:\/\/|mailto:|www\.)[^\s<>"`]+/gi, blank)
    .replace(/"(?:\\[^\r\n]|[^"\\\r\n])*"|“[^”\r\n]*”|‘[^’\r\n]*’|(?<![\p{L}\p{N}])'(?:\\[^\r\n]|[^'\\\r\n])*'(?![\p{L}\p{N}])/gu, blank);
}

export function scanUnslop(text) {
  if (typeof text !== 'string') throw new TypeError('unslop text must be a string');
  const prose = proseOnly(text);
  const findings = PHRASES.flatMap(([ruleId, pattern]) => [...prose.matchAll(new RegExp(pattern))].map((match) => {
    const preceding = text.slice(0, match.index);
    return {
      ruleId, line: preceding.split('\n').length,
      column: match.index - preceding.lastIndexOf('\n'), match: text.slice(match.index, match.index + match[0].length),
      offset: match.index,
    };
  })).sort((a, b) => a.offset - b.offset || a.ruleId - b.ruleId);
  return { version: 1, mode: 'unslop', findings, semanticAuditComplete: false, disclaimer: DISCLAIMER };
}

function enforcementValid(enforcement) {
  if (!enforcement) return false;
  object(enforcement, 'enforcement', ['path', 'mechanism', 'inspected', 'passing', 'violation']);
  for (const key of ['passing', 'violation']) {
    if (enforcement[key]) object(enforcement[key], `enforcement.${key}`, ['command', 'exitCode', 'output', ...(key === 'violation' ? ['description'] : [])]);
  }
  const { passing, violation } = enforcement;
  return localPath(enforcement.path) && ['test', 'lint', 'type', 'runtime'].includes(enforcement.mechanism)
    && enforcement.inspected === true && passing && violation
    && nonempty(passing.command) && passing.command === violation.command
    && passing.exitCode === 0 && integer(violation.exitCode) && violation.exitCode > 0 && violation.exitCode <= 255
    && nonempty(passing.output) && nonempty(violation.output) && nonempty(violation.description);
}

export function validateAgentDocs(report) {
  const issues = common(report, ['files', 'claims']);
  array(report.files, 'report.files');
  array(report.claims, 'report.claims');
  let before = 0;
  let after = 0;
  for (const file of report.files) {
    object(file, 'file', ['path', 'beforeBytes', 'afterBytes']);
    scoped(report, file, issues);
    if (!integer(file.beforeBytes) || !integer(file.afterBytes)) issue(issues, 'agent-docs.bytes', 'Byte counts must be nonnegative safe integers', file.path);
    else { before += file.beforeBytes; after += file.afterBytes; }
  }
  unique(report.files.map((file) => file.path), issues);
  for (const path of report.scope) {
    if (!report.files.some((file) => file.path === path)) issue(issues, 'agent-docs.inventory', 'Missing file byte inventory', path);
  }
  if (!integer(before) || !integer(after)) issue(issues, 'agent-docs.bytes', 'Byte totals exceed safe integer range');
  for (const claim of report.claims) {
    object(claim, 'claim', ['id', 'path', 'line', 'text', 'kind', 'action', 'enforcement']);
    scoped(report, claim, issues);
    if (!nonempty(claim.id) || !nonempty(claim.text) || !integer(claim.line) || claim.line < 1
      || !['restates', 'enforceable', 'judgment', 'guardrail'].includes(claim.kind) || !['keep', 'remove'].includes(claim.action)) {
      issue(issues, 'agent-docs.claim', 'Each claim needs an ID, source line, text, classification and action', claim.path);
    }
    const enforced = enforcementValid(claim.enforcement);
    if (claim.action !== 'remove') continue;
    if (claim.kind === 'judgment') issue(issues, 'agent-docs.ablation-required', 'Judgment removal requires blinded ablation; this validator does not validate ablation results', claim.path);
    else if (!enforced) issue(issues, 'agent-docs.enforcement-required', 'Removal requires inspected enforcing code, a passing run and the same check failing on a real violation', claim.path);
    if (claim.kind === 'guardrail') issue(issues, 'agent-docs.guardrail-retained', 'Guardrail retirement is outside this validator; retain the rule for separate authorized review', claim.path);
  }
  unique(report.claims.map((claim) => claim.id), issues);
  return result('agent-docs', report, issues, { bytes: { before, after } });
}

// Only an intentionally conservative JS/TS lexical subset is accepted. Reject
// templates, JSX, regex/division and unterminated tokens rather than guess.
function sourceComments(source) {
  if (/\r(?!\n)/.test(source) || [0x2028, 0x2029].some((code) => source.includes(String.fromCharCode(code)))) {
    throw new Error('Only LF and CRLF line separators are supported');
  }
  const comments = [];
  for (let i = 0; i < source.length;) {
    const char = source[i];
    if (source.startsWith('#!', i) || source.startsWith('<!--', i) || source.startsWith('-->', i)) {
      throw new Error('Hashbang and HTML-like comment prefixes are unsupported');
    }
    if (char === '"' || char === "'") {
      const quote = char;
      let closed = false;
      for (i++; i < source.length; i++) {
        if (source[i] === '\\') { i++; continue; }
        if (source[i] === quote) { i++; closed = true; break; }
        if (/[\r\n]/.test(source[i])) break;
      }
      if (!closed) throw new Error('Unterminated string');
    } else if (source.startsWith('//', i) || source.startsWith('/*', i)) {
      const start = i;
      if (source[i + 1] === '/') {
        i = source.indexOf('\n', i);
        if (i === -1) i = source.length;
        if (source[i - 1] === '\r') i--;
      } else {
        const close = source.indexOf('*/', i + 2);
        if (close === -1) throw new Error('Unterminated block comment');
        i = close + 2;
      }
      const lineStart = source.lastIndexOf('\n', start - 1) + 1;
      const nextLine = source.indexOf('\n', i);
      const lineEnd = nextLine === -1 ? source.length : nextLine;
      comments.push({
        line: source.slice(0, start).split('\n').length, text: source.slice(start, i),
        standalone: !source.slice(lineStart, start).trim() && !source.slice(i, lineEnd).trim(),
        cutStart: lineStart, cutEnd: nextLine === -1 ? source.length : nextLine + 1,
      });
    } else {
      if (char === '`' || char === '<' || char === '/' || char === '\\') throw new Error('Unsupported lexical syntax');
      i++;
    }
  }
  return comments;
}

export function validateComments(report) {
  const issues = common(report, ['files', 'comments', 'flags', 'open']);
  for (const key of ['files', 'comments', 'flags', 'open']) array(report[key], `report.${key}`);
  for (const flag of report.flags) {
    object(flag, 'flag', ['path', 'line', 'symbol', 'reason']);
    scoped(report, flag, issues);
    if (!integer(flag.line) || flag.line < 1 || !nonempty(flag.symbol) || !nonempty(flag.reason)) issue(issues, 'comments.flag', 'Flags need a line, exact symbol and actionable reason', flag.path);
  }
  if (report.open.some((item) => !nonempty(item))) issue(issues, 'comments.open', 'Open work must be named explicitly');
  for (const comment of report.comments) {
    object(comment, 'comment', ['path', 'line', 'text', 'action', 'reason', 'evidence']);
    scoped(report, comment, issues);
    if (!integer(comment.line) || comment.line < 1 || !nonempty(comment.text) || !['keep', 'delete'].includes(comment.action)) issue(issues, 'comments.inventory', 'Comments need exact source text, line and keep/delete action', comment.path);
    if (!nonempty(comment.evidence)) issue(issues, 'comments.evidence', 'Every keep or deletion needs inspected scoped evidence', comment.path);
    if (comment.action === 'keep' && !KEEP.includes(comment.reason)) issue(issues, 'comments.keep-list', 'Keep requires a protected exception or explicit uncertainty', comment.path);
    if (comment.action === 'delete' && (!DELETE.includes(comment.reason) || PROTECTED.test(comment.text))) issue(issues, 'comments.protected', 'Deletion conflicts with the keep-list or protected markers; preserve it', comment.path);
    if (comment.action === 'delete' && comment.reason === 'our-code-surprise'
      && !report.flags.some((flag) => flag.path === comment.path && flag.line === comment.line && nonempty(flag.symbol) && nonempty(flag.reason))) {
      issue(issues, 'comments.reshape-required', 'An our-code surprise must identify a scoped root-cause reshape target', comment.path);
    }
  }
  unique(report.comments.map((comment) => `${comment.path}:${comment.line}`), issues);
  unique(report.files.map((file) => file?.path), issues);
  let deletedComments = 0;
  for (const file of report.files) {
    object(file, 'file', ['path', 'before', 'after']);
    scoped(report, file, issues);
    if (!/\.(?:[cm]?[jt]s)$/.test(file.path) || typeof file.before !== 'string' || typeof file.after !== 'string') {
      issue(issues, 'comments.unsupported-syntax', 'Expected full JS/TS source snapshots (.js/.ts/.mjs/.cjs/.mts/.cts)', file.path);
      continue;
    }
    let actual;
    try { actual = sourceComments(file.before); }
    catch (error) { issue(issues, 'comments.unsupported-syntax', error.message, file.path); continue; }
    const declared = report.comments.filter((comment) => comment.path === file.path);
    if (declared.length !== actual.length || declared.some((comment) => !actual.some((found) => found.line === comment.line && found.text === comment.text))) {
      issue(issues, 'comments.inventory', 'Inventory must match every source comment exactly', file.path);
    }
    const removed = actual.filter((found) => declared.some((comment) => comment.line === found.line && comment.action === 'delete'));
    let expected = file.before;
    for (const comment of removed.toReversed()) {
      if (!comment.standalone) issue(issues, 'comments.standalone-only', 'Inline comments cannot be deleted by this checker; preserve them for semantic review', file.path);
      else expected = expected.slice(0, comment.cutStart) + expected.slice(comment.cutEnd);
    }
    if (expected !== file.after) issue(issues, 'comments.comment-only', 'After snapshot differs from declared standalone comment deletions', file.path);
    deletedComments += removed.length;
    for (const flag of report.flags.filter((flag) => flag.path === file.path)) {
      if (flag.line > file.before.split('\n').length) issue(issues, 'comments.flag', 'Flag line is outside the source snapshot', file.path);
    }
  }
  for (const path of report.scope) {
    if (!report.files.some((file) => file.path === path)) issue(issues, 'comments.inventory', 'Missing full source snapshot', path);
  }
  return result('comments', report, issues, { deletedComments });
}

const HELP = `Usage: node scripts/quality-audit.mjs --unslop|--agent-docs|--comments <file|->
Read-only stdlib checker. '-' reads stdin. --help prints this message.
Exit 0: no phrase candidates / structurally valid report (NOT audit approval).
Exit 1: phrase candidates / rejected report. Exit 2: invalid input or invocation.
Report attempt is 1 or 2; one rejected-report rerun, then fail and report open, retaining protections.
Unslop covers partial upstream rules 5,7,8,9,20,22,23,31; human review required.
See skills/ai-slop-cleaner/references/quality-audit.md and
skills/technical-writing/references/unslop.md for schemas and limits.\n`;

function main(args) {
  if (args.length === 1 && args[0] === '--help') { process.stdout.write(HELP); return 0; }
  const modes = { '--unslop': scanUnslop, '--agent-docs': validateAgentDocs, '--comments': validateComments };
  if (args.length !== 2 || !Object.hasOwn(modes, args[0]) || !nonempty(args[1]) || (args[1].startsWith('-') && args[1] !== '-')) {
    throw new TypeError(HELP.trim());
  }
  const text = readFileSync(args[1] === '-' ? 0 : args[1], 'utf8').replace(/^\uFEFF/, '');
  const output = modes[args[0]](args[0] === '--unslop' ? text : JSON.parse(text));
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  return output.findings ? Number(output.findings.length > 0) : Number(!output.ok);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`quality-audit: ${error.message}\n`); process.exitCode = 2; }
}
