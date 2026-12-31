// Scan of a foreign skill, plugin or package before it is used. It walks the files under a path without following links, matches
// their text against the pattern lists of the injection scan and the pull request precheck, and lists what can run without a
// prompt. The result holds paths, line numbers, rule names and severities. It never holds a line of the package.

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { INJECTION_PATTERNS } from './injection-scan.mjs';
import {
  AMBIENT_CREDENTIAL_PATTERNS,
  CAT_ENV_SUBSTITUTION,
  PROMPT_INJECTION_PATTERNS,
  SECRET_VALUE_PATTERNS,
  SENSITIVE_DIFF_PATTERNS,
  hasUrlCredentials,
} from './pr-safety-precheck.mjs';

const MIB = 1024 * 1024;
// A file over its size limit is not read; more files than the count limit stop the walk; a total over the byte limit skips the
// files that would pass it. Each of these makes the result incomplete.
const FILE_BYTES = MIB;
const TOTAL_BYTES = 20 * MIB;
const FILE_COUNT = 2000;
// The text is scanned in windows of 2048 characters that overlap by 512. A match of up to 512 characters lies inside one window.
const WINDOW = 2048;
const STEP = WINDOW - 512;
// The scan stops when this time has passed. A scan that stops early is incomplete.
const TIME_LIMIT_MS = 20_000;

const RULES = [
  ...INJECTION_PATTERNS.map(({ name, regex }) => [name, regex]),
  ...SENSITIVE_DIFF_PATTERNS,
  ...AMBIENT_CREDENTIAL_PATTERNS,
  ...SECRET_VALUE_PATTERNS,
  ...PROMPT_INJECTION_PATTERNS,
  ['ambient_credential:env_dump', CAT_ENV_SUBSTITUTION],
].map(([rule, regex]) => ({
  rule,
  // matchAll needs the global flag. Every match in a window is read, not only the first one.
  regex: new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`),
}));

// Download-and-run and secret upload are critical. The two prompt signals that only name a system prompt or gh are info.
const CRITICAL_RULES = new Set([
  'curl_bash_execution',
  'bash_process_substitution',
  'ssh_key_exfiltration',
  'sensitive_diff:secret_network',
]);
const INFO_RULES = new Set(['prompt_injection:system_prompt', 'prompt_injection:run_gh']);

function severityOf(rule) {
  if (CRITICAL_RULES.has(rule)) return 'critical';
  if (INFO_RULES.has(rule)) return 'info';
  return 'warning';
}

const BANG_COMMAND = /!`[^`]*`/;
// A fenced block that opens with ```! runs its lines as a command.
const BANG_BLOCK = /^\s*```!/;

// Names are printed, so control characters become '?'.
const clean = (text) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');

/**
 * Scans the file or directory at root. `report` receives one line for each file or entry that was not read, with the reason.
 * Returns { complete, findings, runs, files }. complete is false when something was not read or the scan stopped early.
 * A finding has a line of 0 when it concerns the file as a whole.
 */
export function scanSkillPackage(root, { report = () => {} } = {}) {
  const abs = resolve(root);
  const state = {
    complete: true,
    findings: [],
    runs: [],
    files: [],
    count: 0,
    bytes: 0,
    stopped: false,
    deadline: Date.now() + TIME_LIMIT_MS,
    report,
  };
  visit(abs, clean(basename(abs)), state);
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  state.findings.sort((a, b) => order(a.path, b.path) || a.line - b.line || order(a.rule, b.rule));
  return { complete: state.complete, findings: state.findings, runs: state.runs, files: state.files };
}

function skip(state, rel, reason) {
  state.complete = false;
  state.report(`${rel}: ${reason}`);
}

function halt(state, rel, reason) {
  skip(state, rel, reason);
  state.stopped = true;
}

// Links are reported and never followed, so a link loop or a link out of the package cannot send the walk anywhere else.
function visit(abs, rel, state) {
  if (state.stopped) return;
  if (Date.now() > state.deadline) return halt(state, rel, 'time limit reached');
  let stat;
  try {
    stat = lstatSync(abs);
  } catch (error) {
    return skip(state, rel, error.code ?? 'error');
  }
  if (stat.isSymbolicLink()) {
    state.findings.push({ path: rel, line: 0, rule: 'link_not_followed', severity: 'warning' });
    return skip(state, rel, 'link, not followed');
  }
  if (stat.isDirectory()) {
    let names;
    try {
      names = readdirSync(abs).sort();
    } catch (error) {
      return skip(state, rel, error.code ?? 'error');
    }
    for (const name of names) {
      if (name === '.git') continue;
      visit(join(abs, name), `${rel}/${clean(name)}`, state);
    }
    return;
  }
  if (!stat.isFile()) return skip(state, rel, 'not a regular file, not read');
  state.count += 1;
  if (state.count > FILE_COUNT) return halt(state, rel, 'more than 2000 files');
  if (stat.size > FILE_BYTES) return skip(state, rel, 'larger than 1 MiB, not read');
  if (state.bytes + stat.size > TOTAL_BYTES) return skip(state, rel, 'more than 20 MiB in total, not read');
  let content;
  try {
    content = readFileSync(abs);
  } catch (error) {
    return skip(state, rel, error.code ?? 'error');
  }
  state.bytes += content.length;
  state.files.push({ path: rel, sha256: createHash('sha256').update(content).digest('hex') });
  if (content.includes(0)) return skip(state, rel, 'binary, not scanned');
  scanText(content.toString('utf8'), rel, state);
}

// A line that ends with a backslash continues on the next one. The logical line keeps the number of its first physical line.
function logicalLines(physical) {
  const lines = [];
  let text = null;
  let first = 0;
  physical.forEach((raw, index) => {
    const piece = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (text === null) {
      text = '';
      first = index + 1;
    }
    if (piece.endsWith('\\')) {
      text += piece.slice(0, -1);
      return;
    }
    lines.push({ text: text + piece, line: first });
    text = null;
  });
  if (text !== null) lines.push({ text, line: first });
  return lines;
}

// The logical line that holds the character at offset, as its first physical line number.
function lineAt(starts, lines, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return lines[low].line;
}

function scanText(text, rel, state) {
  const physical = text.split('\n');
  collectRuns(rel, physical, state);

  const lines = logicalLines(physical);
  const starts = [];
  let joined = '';
  for (const line of lines) {
    starts.push(joined.length);
    joined += `${line.text}\n`;
  }

  const seen = new Set();
  const add = (rule, line) => {
    const key = `${rule}\n${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    state.findings.push({ path: rel, line, rule, severity: severityOf(rule) });
  };

  for (let start = 0; ; start += STEP) {
    if (Date.now() > state.deadline) return halt(state, rel, 'time limit reached');
    const chunk = joined.slice(start, start + WINDOW);
    for (const { rule, regex } of RULES) {
      for (const match of chunk.matchAll(regex)) add(rule, lineAt(starts, lines, start + match.index));
    }
    if (start + WINDOW >= joined.length) break;
  }

  for (const line of lines) {
    if (Date.now() > state.deadline) return halt(state, rel, 'time limit reached');
    if (hasUrlCredentials(line.text)) add('secret_value:url_credentials', line.line);
  }
}

// What runs without a prompt: hooks and allowed tools of a skill's frontmatter, commands run inline, hook files, and package
// install scripts. Only the kind and the line are kept.
function collectRuns(rel, physical, state) {
  const name = rel.slice(rel.lastIndexOf('/') + 1);
  const each = (pattern, kind) => {
    physical.forEach((text, index) => {
      if (pattern.test(text)) state.runs.push({ path: rel, line: index + 1, kind });
    });
  };
  if (name.endsWith('.md')) {
    // A byte order mark before the opening delimiter and spaces after a delimiter do not hide the frontmatter.
    const lines = physical.map((text) => text.replace(/^\uFEFF/, '').trimEnd());
    if (lines[0] === '---') {
      for (let index = 1; index < lines.length; index += 1) {
        if (lines[index] === '---') break;
        const key = /^(hooks|allowed-tools)\s*:/.exec(lines[index]);
        if (key) {
          state.runs.push({ path: rel, line: index + 1, kind: key[1] === 'hooks' ? 'frontmatter_hooks' : 'frontmatter_allowed_tools' });
        }
      }
    }
    each(BANG_COMMAND, 'bang_command');
    each(BANG_BLOCK, 'bang_command');
  }
  if (name === 'hooks.json') each(/"command"\s*:/, 'hooks_json');
  if (name === 'settings.json') each(/"hooks"\s*:/, 'settings_hooks');
  if (name === 'plugin.json') each(/"hooks"\s*:/, 'plugin_hooks');
  if (name === '.mcp.json') each(/"command"\s*:/, 'mcp_json');
  if (name === 'package.json') each(/^\s*"(?:preinstall|install|postinstall|prepare)"\s*:/, 'package_script');
}
