/**
 * The compiler and the matcher of the rules of the tool-result compression (scripts/lib/compress-rules.mjs documents the file format).
 * It has no imports, so the Jev hook (hooks/jev-compaction.mjs) checks and applies the same rules to the requests it compresses
 * as PostToolUse does. A rule with `"passthrough": true` and no chain keeps its result unchanged.
 */

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g; // eslint-disable-line no-control-regex
const HIT_LINE = /^([^\s:][^:]*):\d+:/;
const RULE_KEYS = new Set(['match', 'chain', 'passthrough']);
const MATCH_KEYS = new Set(['tool', 'command']);
const encoder = new TextEncoder();

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const pathOfHit = (line) => {
  const hit = HIT_LINE.exec(line);
  return hit ? hit[1] : null;
};
const byteLength = (text) => encoder.encode(text).length;

/**
 * Refuses a regular expression with a quantified group that holds a quantifier, such as `(a+)+` or `(\s+\w+)*`. The hooks and
 * the MCP server run a user regex synchronously with no time limit, and one long line can make such a pattern backtrack for
 * minutes. The check is a heuristic for the common shape: it does not prove that another pattern is fast.
 */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/;

/** Throws when `source` (the text of a regular expression) has a quantified group that holds a quantifier. */
export function assertNoNestedQuantifier(source) {
  if (NESTED_QUANTIFIER.test(source)) {
    throw new Error(`regex has a nested quantifier (such as (a+)+), which can backtrack without a bound: ${source}`);
  }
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
      if (lines.length <= head + tail) return lines;
      return [
        ...lines.slice(0, head),
        `[… ${lines.length - head - tail} lines elided …]`,
        ...lines.slice(lines.length - tail),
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
      assertNoNestedQuantifier(argument);
      return new RegExp(argument);
    },
    // Keeps the lines that match. When none matches, the lines stay, so a rule never empties a result.
    run: (lines, pattern) => {
      const kept = lines.filter((line) => pattern.test(line));
      return kept.length > 0 ? kept : lines;
    },
  },
];

const methodNamed = (name) => METHODS.find((method) => method.name === name);

// A chain item: a method name, or a one-key object `{name: argument}`. Returns the method with its prepared argument.
function compileChain(chain) {
  if (!Array.isArray(chain) || chain.length === 0) throw new Error('chain must be a non-empty array');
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
  const id = `${source}#${index + 1}`;
  const base = { id, file, tool: raw.match.tool, command };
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

/** The first rule that matches a tool and a command, or null. The command is null for a tool that has none. */
export function findCompressRule(rules, { tool, command }) {
  return rules.find((rule) => rule.tool === tool && (rule.command === null || (typeof command === 'string' && rule.command.test(command)))) ?? null;
}

/**
 * Applies the first matching rule to a result text. Returns `{ id, passthrough, text }`, or null when no rule matches or the
 * chain does not make the text shorter. A passthrough rule returns the text unchanged.
 */
export function applyCompressRules(rules, { tool, command, text }) {
  const rule = findCompressRule(rules, { tool, command });
  if (!rule) return null;
  if (rule.passthrough) return { id: rule.id, passthrough: true, text };
  let lines = text.split('\n');
  for (const step of rule.chain) lines = step.method.run(lines, step.prepared);
  const out = lines.join('\n');
  if (byteLength(out) >= byteLength(text)) return null;
  return { id: rule.id, passthrough: false, text: out };
}
