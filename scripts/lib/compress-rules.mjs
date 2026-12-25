/**
 * Rules file of the tool-result compression (OMC_COMPRESS_OUTPUT, scripts/post-tool-verifier.mjs). A rule matches a tool and,
 * for Bash, a command regex. Its chain of methods cuts the masked result before the command filters and the generic
 * compressor. Two files hold rules: the user file and the project file, read in that order, and the first matching rule
 * wins. The project file takes effect only after `omc compress trust` has stored its sha256 in the trust file, so a
 * repository cannot hide results from the model by its own file.
 *
 * The file is JSON: `{"rules": [{"match": {"tool": "Bash", "command": "^make "}, "chain": ["ansi", {"cap": {"head": 5, "tail": 5}}]}]}`.
 * A rule with `"passthrough": true` and no chain keeps its result unchanged and stops the later rules.
 * Methods are the entries of METHODS; a method takes no argument (a string in the chain) or one argument (a one-key object).
 *
 * The idea of the method chain comes from the documentation of rtk (Apache-2.0); no code or text is copied from it.
 */

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';

import { withStateFileLockAtPathSync } from './atomic-write.mjs';
import { assertNoNestedQuantifier } from './regex-guard.mjs';
import { readRegularFile, writeRegularFile } from './regular-file.mjs';
import { safeSegment } from './tool-output-compress.mjs';

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g; // eslint-disable-line no-control-regex
const HIT_LINE = /^([^\s:][^:]*):\d+:/;
const RULE_KEYS = new Set(['match', 'chain', 'passthrough', 'tests']);
const MATCH_KEYS = new Set(['tool', 'command']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const hashText = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

// The stages of rtk (rtk/src/filters/README.md, the pipeline of 8 stages). A chain lists them in this order; the other methods
// are not ordered.
const RTK_STAGE_RANK = new Map([
  ['ansi', 0],
  ['replace', 1],
  ['match_output', 2],
  ['strip_lines_matching', 3],
  ['keep_lines_matching', 3],
  ['truncate_lines_at', 4],
  ['tail_lines', 5],
  ['max_lines', 6],
  ['on_empty', 7],
]);

const countOf = (name, min) => (argument) => {
  if (!Number.isSafeInteger(argument) || argument < min) throw new Error(`${name} takes a whole number of ${min} or more`);
  return argument;
};

// A regex of a rule runs synchronously over a result with no time limit, so every one is checked for a nested quantifier.
const regexOf = (source, flags) => {
  assertNoNestedQuantifier(source);
  return new RegExp(source, flags);
};

const regexesOf = (name, argument) => {
  if (!Array.isArray(argument) || argument.length === 0 || argument.some((item) => typeof item !== 'string')) {
    throw new Error(`${name} takes a non-empty list of regex strings`);
  }
  return argument.map((item) => regexOf(item));
};
const pathOfHit = (line) => {
  const hit = HIT_LINE.exec(line);
  return hit ? hit[1] : null;
};

// A text that ends with a newline has an empty last element after the split. That element ends the text and is not a line, so
// the stages that count lines leave it out of the count and put it back at the end of their result.
function splitFinalNewline(lines) {
  return lines[lines.length - 1] === '' ? [lines.slice(0, -1), ['']] : [lines, []];
}

/**
 * The methods of a chain. `run(lines, prepared)` takes the lines of a result and returns the new lines; `prepare(argument)`
 * checks the argument of a method that takes one and returns what `run` gets (it throws on a bad argument).
 */
export const METHODS = [
  {
    name: 'ansi',
    takesArgument: false,
    run: (lines) => lines.map((line) => line.replace(ANSI, '')),
  },
  {
    name: 'dedup',
    takesArgument: false,
    // Collapses a run of identical lines into one line with its count, as the generic compressor does.
    run: (lines) => {
      const out = [];
      for (let i = 0; i < lines.length;) {
        let j = i + 1;
        while (j < lines.length && lines[j] === lines[i]) j++;
        out.push(j - i > 1 ? `${lines[i]} [×${j - i}]` : lines[i]);
        i = j;
      }
      return out;
    },
  },
  {
    name: 'cap',
    takesArgument: true,
    prepare: (argument) => {
      const valid = isPlainObject(argument) && Object.keys(argument).every((key) => key === 'head' || key === 'tail');
      if (!valid || !Number.isSafeInteger(argument.head) || !Number.isSafeInteger(argument.tail) || argument.head < 0 || argument.tail < 0) {
        throw new Error('cap takes {"head": n, "tail": n} with two whole numbers of 0 or more');
      }
      return { head: argument.head, tail: argument.tail };
    },
    // Keeps the first `head` and the last `tail` lines; the lines between them are replaced by one marker line.
    run: (lines, { head, tail }) => {
      const [body, end] = splitFinalNewline(lines);
      if (body.length <= head + tail) return lines;
      return [
        ...body.slice(0, head),
        `[… ${body.length - head - tail} lines elided …]`,
        ...body.slice(body.length - tail),
        ...end,
      ];
    },
  },
  {
    name: 'grep-group',
    takesArgument: false,
    // Two or more consecutive `path:line:` hits of one file are written as the path once, then `  line:text` per hit.
    run: (lines) => {
      const out = [];
      for (let i = 0; i < lines.length;) {
        const path = pathOfHit(lines[i]);
        let j = i;
        while (path !== null && j < lines.length && pathOfHit(lines[j]) === path) j++;
        if (j - i >= 2) {
          out.push(path);
          for (let k = i; k < j; k++) out.push(`  ${lines[k].slice(path.length + 1)}`);
          i = j;
        } else {
          out.push(lines[i]);
          i++;
        }
      }
      return out;
    },
  },
  {
    name: 'errors-only',
    takesArgument: true,
    prepare: (argument) => {
      if (typeof argument !== 'string' || argument === '') throw new Error('errors-only takes a regex string');
      return regexOf(argument);
    },
    // Keeps the lines that match. When none matches, the lines stay, so a rule never empties a result.
    run: (lines, pattern) => {
      const kept = lines.filter((line) => pattern.test(line));
      return kept.length > 0 ? kept : lines;
    },
  },
  {
    name: 'replace',
    takesArgument: true,
    prepare: (argument) => {
      if (!Array.isArray(argument) || argument.length === 0) {
        throw new Error('replace takes a list of {"pattern": regex, "replacement": text}');
      }
      return argument.map((item) => {
        if (!isPlainObject(item) || typeof item.pattern !== 'string' || typeof item.replacement !== 'string') {
          throw new Error('replace takes a list of {"pattern": regex, "replacement": text}');
        }
        return { pattern: regexOf(item.pattern, 'g'), replacement: item.replacement };
      });
    },
    // Regex substitutions, per line, in the order of the list.
    run: (lines, substitutions) => lines.map((line) => substitutions.reduce((text, { pattern, replacement }) => text.replace(pattern, replacement), line)),
  },
  {
    name: 'match_output',
    takesArgument: true,
    prepare: (argument) => {
      if (!Array.isArray(argument) || argument.length === 0) {
        throw new Error('match_output takes a list of {"pattern": regex, "message": text}');
      }
      return argument.map((item) => {
        if (!isPlainObject(item) || typeof item.pattern !== 'string' || typeof item.message !== 'string') {
          throw new Error('match_output takes a list of {"pattern": regex, "message": text}');
        }
        return { pattern: regexOf(item.pattern), message: item.message };
      });
    },
    // The first pattern that matches the whole result replaces the result by its message.
    run: (lines, rules) => {
      const blob = lines.join('\n');
      const hit = rules.find((rule) => rule.pattern.test(blob));
      return hit ? [hit.message] : lines;
    },
  },
  {
    name: 'strip_lines_matching',
    takesArgument: true,
    prepare: (argument) => regexesOf('strip_lines_matching', argument),
    run: (lines, patterns) => lines.filter((line) => !patterns.some((pattern) => pattern.test(line))),
  },
  {
    name: 'keep_lines_matching',
    takesArgument: true,
    prepare: (argument) => regexesOf('keep_lines_matching', argument),
    run: (lines, patterns) => lines.filter((line) => patterns.some((pattern) => pattern.test(line))),
  },
  {
    name: 'truncate_lines_at',
    takesArgument: true,
    prepare: countOf('truncate_lines_at', 1),
    // Keeps the first N-1 characters of a longer line and ends it with an ellipsis, so the line stays within N characters.
    run: (lines, max) => lines.map((line) => {
      const chars = [...line];
      return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : line;
    }),
  },
  {
    name: 'tail_lines',
    takesArgument: true,
    prepare: countOf('tail_lines', 1),
    // Keeps the last N lines and names the lines cut by one marker line, as cap does.
    run: (lines, count) => {
      const [body, end] = splitFinalNewline(lines);
      if (body.length <= count) return lines;
      return [`[… ${body.length - count} lines elided …]`, ...body.slice(body.length - count), ...end];
    },
  },
  {
    name: 'max_lines',
    takesArgument: true,
    prepare: countOf('max_lines', 1),
    // Keeps the first N lines and names the lines cut by one marker line, as rtk does.
    run: (lines, count) => {
      const [body, end] = splitFinalNewline(lines);
      if (body.length <= count) return lines;
      return [...body.slice(0, count), `[… ${body.length - count} lines elided …]`, ...end];
    },
  },
  {
    name: 'on_empty',
    takesArgument: true,
    prepare: (argument) => {
      if (typeof argument !== 'string') throw new Error('on_empty takes a message string');
      return argument;
    },
    // The message replaces a result that is empty after the other stages.
    run: (lines, message) => (lines.join('\n').trim() === '' ? [message] : lines),
  },
];

const methodNamed = (name) => METHODS.find((method) => method.name === name);

// A chain item: a method name, or a one-key object `{name: argument}`. Returns the method with its prepared argument.
export function compileChain(chain) {
  if (!Array.isArray(chain) || chain.length === 0) throw new Error('chain must be a non-empty array');
  let lastRank = -1;
  let lastName = null;
  return chain.map((item, index) => {
    const at = `chain item ${index + 1}`;
    let name;
    let argument;
    let hasArgument;
    if (typeof item === 'string') {
      name = item;
      hasArgument = false;
    } else if (isPlainObject(item) && Object.keys(item).length === 1) {
      [name] = Object.keys(item);
      argument = item[name];
      hasArgument = true;
    } else {
      throw new Error(`${at}: expected a method name or an object with one key`);
    }
    const method = methodNamed(name);
    if (!method) throw new Error(`${at}: unknown method "${name}"`);
    const rank = RTK_STAGE_RANK.get(name);
    if (rank !== undefined) {
      if (rank < lastRank) throw new Error(`${at}: method "${name}" is out of the rtk stage order (after "${lastName}")`);
      lastRank = rank;
      lastName = name;
    }
    if (method.takesArgument !== hasArgument) {
      throw new Error(`${at}: method "${name}" ${method.takesArgument ? 'needs an argument' : 'takes no argument'}`);
    }
    let prepared;
    try {
      prepared = method.takesArgument ? method.prepare(argument) : undefined;
    } catch (error) {
      throw new Error(`${at}: ${error.message}`);
    }
    return { name, method, prepared, label: hasArgument ? `${name}(${JSON.stringify(argument)})` : name };
  });
}

// The optional tests of a rule, run by `omc compress rules test`: `[{name, input, expected}]` with text values.
function compileTests(raw, where) {
  if (raw === undefined) return [];
  const valid = Array.isArray(raw) && raw.every((item) => isPlainObject(item) && typeof item.name === 'string'
    && typeof item.input === 'string' && typeof item.expected === 'string');
  if (!valid) throw new Error(`${where}: tests must be a list of {"name", "input", "expected"} with text values`);
  return raw;
}

// One rule of the document, checked. `id` names it in the savings log and in explain: `user#2`, `project#1`.
function compileRule(raw, index, source, file) {
  const where = `rule ${index + 1}`;
  if (!isPlainObject(raw)) throw new Error(`${where}: expected an object`);
  for (const key of Object.keys(raw)) {
    if (!RULE_KEYS.has(key)) throw new Error(`${where}: unknown key "${key}"`);
  }
  if (!isPlainObject(raw.match)) throw new Error(`${where}: match must be an object`);
  for (const key of Object.keys(raw.match)) {
    if (!MATCH_KEYS.has(key)) throw new Error(`${where}: match: unknown key "${key}"`);
  }
  if (typeof raw.match.tool !== 'string' || raw.match.tool === '') throw new Error(`${where}: match.tool must be a non-empty string`);
  let command = null;
  if (raw.match.command !== undefined) {
    if (typeof raw.match.command !== 'string') throw new Error(`${where}: match.command must be a regex string`);
    assertNoNestedQuantifier(raw.match.command);
    try {
      command = new RegExp(raw.match.command);
    } catch {
      throw new Error(`${where}: match.command is not a valid regex`);
    }
  }
  if (raw.passthrough !== undefined && typeof raw.passthrough !== 'boolean') throw new Error(`${where}: passthrough must be true or false`);
  const tests = compileTests(raw.tests, where);
  const id = `${source}#${index + 1}`;
  const base = { id, file, tool: raw.match.tool, command, tests };
  if (raw.passthrough === true) {
    if (raw.chain !== undefined) throw new Error(`${where}: passthrough and chain are exclusive`);
    return { ...base, passthrough: true, chain: [] };
  }
  try {
    return { ...base, passthrough: false, chain: compileChain(raw.chain) };
  } catch (error) {
    throw new Error(`${where}: ${error.message}`);
  }
}

/** Parses the text of a rules file into its rules. Throws with the file name and the first error. */
export function parseRulesText(text, { source, file }) {
  let document;
  try {
    document = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file}: not valid JSON (${error.message})`);
  }
  if (!isPlainObject(document) || Object.keys(document).some((key) => key !== 'rules') || !Array.isArray(document.rules)) {
    throw new Error(`${file}: the file must hold {"rules": [...]}`);
  }
  try {
    return document.rules.map((raw, index) => compileRule(raw, index, source, file));
  } catch (error) {
    throw new Error(`${file}: ${error.message}`);
  }
}

/** Reads and checks one rules file. Throws when it is missing, is not a regular file or does not check. */
export function readRulesFile(file, source) {
  return parseRulesText(readRegularFile(file), { source, file });
}

/**
 * The files of a call. The user rules and the trust file are in the user config directory. The project rules are in the OMC state
 * root of the call (`stateRoot`, resolved by the caller with scripts/lib/state-root.mjs or getOmcRoot), or null when the call has
 * none. The trust file is the user's, not the workspace's: a repository cannot write it.
 */
export function ruleFilePaths({ stateRoot = null, home = homedir() } = {}) {
  const configDir = process.platform === 'win32'
    ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME || join(home, '.config');
  const userDir = join(configDir, 'claude-omc');
  return {
    user: join(userDir, 'compress-rules.json'),
    project: stateRoot === null ? null : join(stateRoot, 'compress-rules.json'),
    trust: join(userDir, 'compress-trust.json'),
  };
}

function readTrustDocument(file) {
  if (!existsSync(file)) return { trusted: [] };
  const document = JSON.parse(readRegularFile(file));
  if (!isPlainObject(document) || !Array.isArray(document.trusted)) throw new Error(`${file}: not a trust file`);
  return document;
}

/**
 * Stores the sha256 of the project rules file in the trust file, under a lock. The file is checked first: an invalid file is
 * not trusted. With `expectedSha256` (the value a review of the file showed) the file must still have it. Returns `{ sha256,
 * path }`. Throws when the file is missing or does not check, when it changed since the review, or when the trust file is corrupt.
 */
export function trustRuleFile(projectFile, trustFile, now = new Date(), expectedSha256 = null) {
  const text = readRegularFile(projectFile);
  parseRulesText(text, { source: 'project', file: projectFile });
  const sha256 = hashText(text);
  if (expectedSha256 !== null && sha256 !== expectedSha256) {
    throw new Error(`${projectFile}: the file changed after it was shown; run omc compress trust again`);
  }
  mkdirSync(dirname(trustFile), { recursive: true, mode: 0o700 });
  const { acquired } = withStateFileLockAtPathSync(`${trustFile}.lock`, () => {
    const trusted = readTrustDocument(trustFile).trusted.filter((entry) => entry?.sha256 !== sha256);
    trusted.push({ sha256, path: projectFile, trustedAt: now.toISOString() });
    writeRegularFile(trustFile, `${JSON.stringify({ trusted }, null, 2)}\n`, 0o600);
  }, true);
  if (!acquired) throw new Error(`${trustFile}: the trust file is locked or its lock could not be released`);
  return { sha256, path: projectFile };
}

// The sha256 values of the trust file. A missing or corrupt trust file trusts nothing.
function trustedHashes(file) {
  try {
    return new Set(readTrustDocument(file).trusted.map((entry) => entry?.sha256));
  } catch {
    return new Set();
  }
}

/**
 * The rules in force: the user rules, then the project rules when the project file is trusted. `notices` are lines for the
 * model (once per session, see claimCompressNotice): an untrusted or invalid file is skipped and named, the rest still applies. `failures` names the files that do not check (an untrusted project file is not a failure).
 */
export function loadCompressRules(paths) {
  const rules = [];
  const notices = [];
  const failures = [];
  const collect = (label, load) => {
    try {
      rules.push(...load());
    } catch (error) {
      failures.push(label);
      notices.push(`[omc-compress] ${label} rules not applied: ${error.message}`);
    }
  };
  if (existsSync(paths.user)) collect('user', () => readRulesFile(paths.user, 'user'));
  if (paths.project !== null && existsSync(paths.project)) {
    collect('project', () => {
      const text = readRegularFile(paths.project);
      if (!trustedHashes(paths.trust).has(hashText(text))) {
        notices.push('[omc-compress] project rules not applied: the file is not trusted. Do not run omc compress trust yourself: ask the user to review the project rules file and to run omc compress trust in a terminal.');
        return [];
      }
      return parseRulesText(text, { source: 'project', file: paths.project });
    });
  }
  return { rules, notices, failures };
}

/** The first rule that matches a tool and a command, or null. The command is null for a tool that has none. */
export function findCompressRule(rules, { tool, command }) {
  return rules.find((rule) => rule.tool === tool && (rule.command === null || (typeof command === 'string' && rule.command.test(command)))) ?? null;
}

/** Runs a compiled chain on a result text, stage by stage. */
export function applyChain(chain, text) {
  let lines = text.split('\n');
  for (const step of chain) lines = step.method.run(lines, step.prepared);
  return lines.join('\n');
}

/**
 * Applies the first matching rule to a result text. Returns `{ id, passthrough, text }`, or null when no rule matches or the
 * chain does not make the text shorter. A passthrough rule returns the text unchanged.
 */
export function applyCompressRules(rules, { tool, command, text }) {
  const rule = findCompressRule(rules, { tool, command });
  if (!rule) return null;
  if (rule.passthrough) return { id: rule.id, passthrough: true, text };
  const out = applyChain(rule.chain, text);
  if (Buffer.byteLength(out, 'utf8') >= Buffer.byteLength(text, 'utf8')) return null;
  return { id: rule.id, passthrough: false, text: out };
}

/**
 * Claims the once-per-session notice of the rules. Returns true for the first call of a session and false after it, so the
 * line reaches the model once per session.
 */
export function claimCompressNotice(stateRoot, session) {
  const dir = join(stateRoot, 'state', 'compress');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    closeSync(openSync(join(dir, `${safeSegment(session)}.rules-notice`), 'wx', 0o600));
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}
