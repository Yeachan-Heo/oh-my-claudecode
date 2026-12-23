#!/usr/bin/env node
// Mechanical helper for the doc-sync skill. `scan` reads git history and markdown files and prints JSON; it never edits
// a document. `pr-section` splices one section between markers in a PR body and prints the result. Ported in idea and
// rules from claude-octopus .claude/skills/skill-doc-sync/SKILL.md (MIT): the comparison-base order, the risky heading
// list, and the path and version staleness checks. Node built-ins only.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

const DOC_CAP = 30;
const DOC_DEPTH = 2;
const SKIP_DIRS = new Set(['node_modules', '.git', 'vendor', '.claude', '.omc']);
const BASE_REFS = [
  'refs/heads/main',
  'refs/heads/master',
  'refs/remotes/origin/HEAD',
  'refs/remotes/origin/main',
  'refs/remotes/origin/master',
];
const RISKY_HEADINGS = [
  'Philosophy',
  'Principles',
  'Vision',
  'Mission',
  'Security',
  'Threat Model',
  'Architecture Decision',
  'Why',
  'Rationale',
];
const VERSION_FILES = ['package.json', 'pyproject.toml', 'Cargo.toml', 'VERSION'];
const SECTION_START = '<!-- omc-doc-sync:start -->';
const SECTION_END = '<!-- omc-doc-sync:end -->';

function fail(message) {
  process.stderr.write(`doc-sync: ${message}\n`);
  process.exit(1);
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function gitOrNull(args) {
  try {
    return git(args);
  } catch {
    return null;
  }
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Every tracked markdown file that exists and is not a symlink, at any depth. An untracked or ignored draft is not listed,
// so it is never reported as clean or edited.
function trackedMarkdown() {
  return git(['ls-files', '-z'])
    .split('\0')
    .filter((path) => path.endsWith('.md'))
    .filter((path) => {
      try {
        return existsSync(path) && !lstatSync(path).isSymbolicLink();
      } catch {
        return false;
      }
    });
}

// The automatic list: tracked markdown at most DOC_DEPTH path segments deep, outside SKIP_DIRS. Root documents sort first,
// then the deeper ones.
function findMarkdownDocs(tracked) {
  return tracked
    .filter((path) => path.split('/').length <= DOC_DEPTH)
    .filter((path) => !path.split('/').slice(0, -1).some((dir) => SKIP_DIRS.has(dir)))
    .sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : a > b ? 1 : 0));
}

function resolveBase(explicit) {
  if (explicit !== undefined) {
    const sha = gitOrNull(['rev-parse', '--verify', '--quiet', `${explicit}^{commit}`]);
    if (sha === null) fail(`base ref does not resolve to a commit: ${explicit}`);
    // The merge base, as the default base is: a base branch that moved on after the branch point would otherwise show its own changes
    // as reversed changes of this branch.
    const base = gitOrNull(['merge-base', 'HEAD', sha.trim()]);
    if (base === null) fail(`no merge base between HEAD and ${explicit}`);
    return base.trim();
  }
  const branch = gitOrNull(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch === null) fail('not a git repository with a commit');
  if (branch.trim() === 'main' || branch.trim() === 'master') {
    const parent = gitOrNull(['rev-parse', '--verify', '--quiet', 'HEAD~1^{commit}']);
    if (parent === null) fail(`no previous commit on ${branch.trim()} to compare with`);
    return parent.trim();
  }
  for (const ref of BASE_REFS) {
    const base = gitOrNull(['merge-base', 'HEAD', ref]);
    if (base !== null) return base.trim();
  }
  fail('no comparison base found (no main, master, or origin default branch); fetch the default branch and retry');
  return '';
}

// Paths renamed (R) or deleted (D) between base and HEAD, plus version strings that changed in the version files.
function diffFacts(base) {
  const nameStatus = git(['diff', '--name-status', '-z', '-M', base, 'HEAD']);
  const tokens = nameStatus.split('\0').filter((t) => t !== '');
  const paths = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (status.startsWith('R')) {
      paths.push({ old: tokens[i++], new: tokens[i++] });
    } else if (status.startsWith('D')) {
      paths.push({ old: tokens[i++], new: null });
    } else if (status.startsWith('C')) {
      i += 2;
    } else {
      i += 1;
    }
  }
  const versions = [];
  for (const file of VERSION_FILES) {
    const before = gitOrNull(['show', `${base}:${file}`]);
    const after = gitOrNull(['show', `HEAD:${file}`]);
    if (before === null || after === null) continue;
    const oldVersion = readVersion(file, before);
    const newVersion = readVersion(file, after);
    if (oldVersion && newVersion && oldVersion !== newVersion) {
      versions.push({ old: oldVersion, new: newVersion });
    }
  }
  return { paths, versions };
}

function readTomlVersion(text, tables) {
  const versions = new Map();
  let currentTable = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const header = line.match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
    if (header) {
      currentTable = header[1].trim();
      continue;
    }
    if (currentTable === null || !tables.includes(currentTable) || versions.has(currentTable)) continue;
    const match = line.match(/^version\s*=\s*(?:"([^"]+)"|'([^']+)')/);
    if (match) versions.set(currentTable, match[1] ?? match[2]);
  }
  for (const table of tables) {
    if (versions.has(table)) return versions.get(table);
  }
  return null;
}

function readVersion(file, text) {
  if (file === 'package.json') {
    try {
      const v = JSON.parse(text).version;
      return typeof v === 'string' ? v : null;
    } catch {
      return null;
    }
  }
  if (file === 'VERSION') return text.trim() || null;
  if (file === 'Cargo.toml') return readTomlVersion(text, ['package', 'workspace.package']);
  if (file === 'pyproject.toml') return readTomlVersion(text, ['project', 'tool.poetry']);
  return null;
}

function dirtyDocs() {
  const out = git(['status', '--porcelain=v1', '-z', '--untracked-files=no']);
  const tokens = out.split('\0').filter((t) => t !== '');
  const dirty = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i].slice(0, 2);
    dirty.add(tokens[i].slice(3));
    // A rename or copy record is followed by its origin path as a separate token.
    if (code[0] === 'R' || code[0] === 'C') i++;
  }
  return dirty;
}

function parseBlockquoteLine(line) {
  let rest = line;
  let depth = 0;
  for (;;) {
    const match = rest.match(/^ {0,3}>[ \t]?(.*)$/);
    if (match === null) return { raw: line, content: rest, depth };
    depth += 1;
    rest = match[1];
  }
}

function stripBlockquotePrefixes(line, count) {
  let rest = line;
  for (let i = 0; i < count; i += 1) {
    const match = rest.match(/^ {0,3}>[ \t]?(.*)$/);
    if (match === null) return rest;
    rest = match[1];
  }
  return rest;
}

function stripListItemPrefixWithWidth(line) {
  let rest = line;
  let width = 0;
  for (;;) {
    const match = rest.match(/^( {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)(.*)$/);
    if (match === null) return { content: rest, width };
    width += match[1].length;
    rest = match[2];
  }
}

function stripListItemPrefix(line) {
  return stripListItemPrefixWithWidth(line).content;
}

function normalizeListContinuation(line, listIndent) {
  if (listIndent > 0) {
    const leading = line.match(/^ */)[0].length;
    if (line.trim() !== '' && leading >= listIndent) return line.slice(listIndent);
  }
  return stripListItemPrefix(line);
}

function riskyHeadings(text) {
  const risky = [];
  const nodes = text.split(/\r?\n/).map(parseBlockquoteLine);
  const lines = nodes.map((node) => node.content);
  const setextUnderline = /^ {0,3}(?:=+|-+)[ \t]*$/;
  const riskyTitle = (title) => {
    if (RISKY_HEADINGS.some((word) => new RegExp(`\\b${escapeRegExp(word)}\\b`, 'i').test(title))) {
      risky.push(title);
    }
  };
  let fenceChar = null;
  let fenceLength = 0;
  let fenceDepth = 0;
  let fenceListIndent = 0;
  let listIndent = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const listItem = stripListItemPrefixWithWidth(line);
    const leadingSpaces = line.match(/^ */)[0].length;
    if (listItem.width > 0) listIndent = listItem.width;
    else if (line.trim() !== '' && leadingSpaces < listIndent) listIndent = 0;
    const containerPrefixWidth =
      listItem.width > 0 ? listItem.width : listIndent > 0 && leadingSpaces >= listIndent ? listIndent : 0;
    const containerLine = containerPrefixWidth > 0 ? line.slice(containerPrefixWidth) : line;
    if (fenceChar !== null && fenceDepth > 0 && nodes[i].depth < fenceDepth) {
      fenceChar = null;
      fenceLength = 0;
      fenceDepth = 0;
      fenceListIndent = 0;
    }
    if (fenceChar !== null) {
      const rawCandidate = fenceDepth > 0 ? stripBlockquotePrefixes(nodes[i].raw, fenceDepth) : nodes[i].raw;
      if (fenceListIndent > 0 && rawCandidate.trim() !== '' && !rawCandidate.startsWith(' '.repeat(fenceListIndent))) {
        fenceChar = null;
        fenceLength = 0;
        fenceDepth = 0;
        fenceListIndent = 0;
      } else {
        const candidate = fenceListIndent > 0 ? rawCandidate.slice(fenceListIndent) : rawCandidate;
        const fence = candidate.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
        if (fence && fence[1][0] === fenceChar && fence[1].length >= fenceLength && fence[2].trim() === '') {
          fenceChar = null;
          fenceLength = 0;
          fenceDepth = 0;
          fenceListIndent = 0;
        }
        continue;
      }
    }
    if (fenceChar === null) {
      const fence = containerLine.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
        fenceChar = fence[1][0];
        fenceLength = fence[1].length;
        fenceDepth = nodes[i].depth;
        fenceListIndent = containerPrefixWidth;
        continue;
      }
    }
    const heading = containerLine.match(/^ {0,3}#{1,6}[ \t]+(.*?)[ \t]*#*[ \t]*$/);
    if (heading) {
      riskyTitle(heading[1]);
      continue;
    }
    if (line.trim() === '' || setextUnderline.test(containerLine)) continue;
    const paragraph = [line.trim()];
    let j = i + 1;
    let setext = false;
    while (j < lines.length) {
      if (setextUnderline.test(normalizeListContinuation(lines[j], listIndent))) {
        setext = true;
        break;
      }
      const next = lines[j];
      const nextContainer = normalizeListContinuation(next, listIndent);
      if (
        next.trim() === '' ||
        /^ {0,3}#{1,6}[ \t]+/.test(nextContainer) ||
        /^ {0,3}(`{3,}|~{3,})/.test(nextContainer)
      ) break;
      paragraph.push(next.trim());
      j++;
    }
    if (setext) {
      riskyTitle(paragraph.join(' '));
      i = j;
    } else {
      i = j - 1;
    }
  }
  return risky;
}

function markdownLinkTargets(text) {
  const targets = [];
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] !== ']' || text[i + 1] !== '(') continue;
    let j = i + 2;
    while (j < text.length && /\s/.test(text[j])) j++;
    const innerStart = j;
    let depth = 1;
    let titleQuote = null;
    while (j < text.length) {
      const char = text[j];
      if (char === '\\' && j + 1 < text.length) {
        j += 2;
        continue;
      }
      if (titleQuote !== null) {
        if (char === titleQuote) titleQuote = null;
        j++;
        continue;
      }
      if ((char === '"' || char === "'") && (j === innerStart || /\s/.test(text[j - 1]))) {
        titleQuote = char;
        j++;
        continue;
      }
      if (char === '(') depth += 1;
      else if (char === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
      j++;
    }
    if (depth !== 0) continue;
    const inner = text.slice(innerStart, j).trim();
    let target = '';
    if (inner.startsWith('<')) {
      const end = inner.indexOf('>');
      if (end !== -1) target = inner.slice(1, end);
    } else {
      let nested = 0;
      let end = inner.length;
      for (let k = 0; k < inner.length; k++) {
        const char = inner[k];
        if (char === '\\' && k + 1 < inner.length) {
          k++;
          continue;
        }
        if (char === '(') nested += 1;
        else if (char === ')') nested = Math.max(0, nested - 1);
        else if (/\s/.test(char) && nested === 0) {
          end = k;
          break;
        }
      }
      target = inner.slice(0, end).trim();
    }
    if (target !== '') targets.push(target);
  }
  const referenceText = text
    .split(/\r?\n/)
    .map((line) => stripListItemPrefix(parseBlockquoteLine(line).content))
    .join('\n');
  for (const match of referenceText.matchAll(/^ {0,3}\[[^\]]+\]:[ \t]*(?:\r?\n[ \t]*)?(?:<([^>]+)>|(\S+))(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/gm)) {
    targets.push(match[1] ?? match[2]);
  }
  return targets;
}

const MARKDOWN_ESCAPABLE = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';

function unescapeMarkdownDestination(value) {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '\\' && i + 1 < value.length && MARKDOWN_ESCAPABLE.includes(value[i + 1])) {
      out += value[i + 1];
      i += 1;
    } else {
      out += value[i];
    }
  }
  return out;
}

function normalizeLocalLink(docPath, rawTarget) {
  let target = unescapeMarkdownDestination(rawTarget.trim());
  if (target === '' || target.startsWith('#') || target.startsWith('//')) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) return null;
  const suffix = target.search(/[?#]/);
  if (suffix !== -1) target = target.slice(0, suffix);
  if (target === '') return null;
  try {
    target = decodeURIComponent(target);
  } catch {
    return null;
  }
  const resolved = target.startsWith('/')
    ? posix.normalize(target.slice(1))
    : posix.normalize(posix.join(posix.dirname(docPath), target));
  return resolved === '' ? null : resolved;
}

function staleFindings(text, facts, docPath) {
  const stale = [];
  const linkedPaths = new Set(
    markdownLinkTargets(text)
      .map((target) => normalizeLocalLink(docPath, target))
      .filter((target) => target !== null),
  );
  for (const { old, new: replacement } of facts.paths) {
    // Only a backticked, quoted, or link-target mention counts; a bare word in prose is not a reference.
    const mention = new RegExp(`(?<=[\`'"(<])${escapeRegExp(old)}(?=:\\d+(?:-\\d+)?[\`'")>#]|[\`'")>#])`);
    if (mention.test(text) || linkedPaths.has(old)) stale.push({ kind: 'path', old, new: replacement });
  }
  for (const { old, new: replacement } of facts.versions) {
    const mention = new RegExp(`(?<![\\d.])${escapeRegExp(old)}(?![\\d]|\\.\\d)`);
    if (mention.test(text)) stale.push({ kind: 'version', old, new: replacement });
  }
  return stale;
}

function scan(args) {
  let explicitBase;
  const extraDocs = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--base' && i + 1 < args.length) {
      explicitBase = args[++i];
    } else if (args[i] === '--doc' && i + 1 < args.length) {
      extraDocs.push(args[++i]);
    } else {
      fail(`unknown or incomplete option for scan: ${args[i]}`);
    }
  }
  const top = gitOrNull(['rev-parse', '--show-toplevel']);
  if (top === null) fail('not a git repository');
  process.chdir(top.trim());

  const base = resolveBase(explicitBase);
  const facts = diffFacts(base);
  const dirty = dirtyDocs();
  const tracked = trackedMarkdown();
  const found = findMarkdownDocs(tracked);
  // A --doc page is reported even past the cap and at any depth, so a page the caller maps is never skipped.
  for (const path of extraDocs) {
    if (!tracked.includes(path)) fail(`--doc is not a tracked Markdown file of this repository: ${path}`);
  }
  const selected = [...new Set([...found.slice(0, DOC_CAP), ...extraDocs])];
  const docs = selected.map((path) => {
    const text = readFileSync(path, 'utf8');
    return {
      path,
      dirty: dirty.has(path),
      risky_sections: riskyHeadings(text),
      stale: staleFindings(text, facts, path),
    };
  });
  const diffStat = git(['diff', '--stat', '-M', base, 'HEAD']);
  const result = {
    base,
    diff_stat: diffStat,
    capped: found.length > DOC_CAP,
    docs,
  };
  if (diffStat === '') {
    result.warning = 'the diff against the base is empty, so the base may be HEAD; pass --base REF or ask the user for the base';
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function readOption(args, name) {
  const at = args.indexOf(name);
  if (at === -1 || at + 1 >= args.length) fail(`pr-section needs ${name} FILE`);
  return readFileSync(args[at + 1], 'utf8');
}

function prSection(args) {
  const body = readOption(args, '--body-file');
  const section = readOption(args, '--section-file').trim();
  if (section === '') fail('the section is empty');
  if (section.includes(SECTION_START) || section.includes(SECTION_END)) {
    fail('the section must not contain the section markers');
  }
  const block = `${SECTION_START}\n${section}\n${SECTION_END}`;
  const markers = [...body.matchAll(/^<!-- omc-doc-sync:(start|end) -->\r?$/gm)];
  let out;
  if (markers.length === 0) {
    const separator = body === '' || body.endsWith('\n\n') ? '' : body.endsWith('\n') ? '\n' : '\n\n';
    out = `${body}${separator}${block}\n`;
  } else if (markers.length === 2 && markers[0][1] === 'start' && markers[1][1] === 'end') {
    const [begin, finish] = markers;
    out = body.slice(0, begin.index) + block + body.slice(finish.index + finish[0].length);
  } else {
    fail('section markers are incomplete or duplicated in the PR body');
  }
  process.stdout.write(out);
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'scan') {
    scan(rest);
  } else if (command === 'pr-section') {
    prSection(rest);
  } else {
    fail('usage: doc-sync-scan.mjs scan [--base REF] [--doc PATH]... | pr-section --body-file FILE --section-file FILE');
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
