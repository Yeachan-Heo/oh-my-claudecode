/**
 * Tells whether a text in code that a shell command gives to an interpreter (perl, python, ruby, node, bun, php or lua)
 * can name a file or a command, or is only printed or compared. This is no parser for any of these languages: a text
 * counts as used unless the code around it is known to treat it as data.
 */

/** Functions that only print their arguments. */
const PRINTS = /^(?:print|printf|say|puts|pp?|echo|print_r|var_dump|console\.\w+|(?:process|sys)\.std(?:out|err)\.write|\$?std(?:out|err)(?:\.|->)\w+|io\.write)$/i;
/** Functions that return text made from their arguments, so what counts is where that text goes. */
const RETURNS_TEXT = /^(?:.*(?:\.|::|->))?(?:str|String|repr|len|length|strlen|join|format|sprintf|stringify|uc|lc|upper|lower|strtoupper|strtolower|toUpperCase|toLowerCase)$/;
const ASSIGNMENT = /^\s*(?:(?:my|our|local|const|let|var)\s+)?[$@%]?([A-Za-z_]\w*)\s*[-+.|&?*]{0,2}=(?![=~>])/;

/** For each character the quote of the string it belongs to, if any. Undefined when a string does not end. */
function stringQuotes(code: string): Array<string | undefined> | undefined {
  const quotes: Array<string | undefined> = [];
  // Open strings and the code inserted into them, such as `${...}` in a template.
  const open: Array<{ quote: string; formatted: boolean } | { depth: number }> = [];
  for (let at = 0; at < code.length; at += 1) {
    const char = code[at]!;
    const current = open.at(-1);
    if (current && 'quote' in current) {
      const inserts = current.quote !== "'" && /^[$#]\{/.test(code.slice(at, at + 2));
      if (inserts || (current.formatted && char === '{' && code[at + 1] !== '{')) {
        if (inserts) quotes[at++] = current.quote;
        quotes[at] = undefined;
        open.push({ depth: 0 });
        continue;
      }
      quotes[at] = current.quote;
      if (char === '\\' && at + 1 < code.length) quotes[++at] = current.quote;
      else if (current.formatted && char === '{') quotes[++at] = current.quote;
      else if (char === current.quote) open.pop();
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      // A prefix as in Python's f"..." belongs to the string.
      const prefix = /(?<![\w$@%])[fFrRbBuU]{1,2}$/.exec(code.slice(0, at))?.[0] ?? '';
      for (let back = 1; back <= prefix.length; back += 1) quotes[at - back] = char;
      open.push({ quote: char, formatted: /f/i.test(prefix) });
      quotes[at] = char;
      continue;
    }
    if (char === '#' && /(?:^|\s)$/.test(code.slice(0, at))) {
      while (at < code.length && code[at] !== '\n') quotes[at++] = undefined;
      at -= 1;
      continue;
    }
    quotes[at] = undefined;
    if (current && char === '{') current.depth += 1;
    else if (current && char === '}' && (current.depth -= 1) < 0) open.pop();
  }
  return open.length === 0 ? quotes : undefined;
}

type Use = 'data' | 'used' | { variable: string } | undefined;

/**
 * What the last part of a statement, or of an argument in a list, does with the text after it; undefined when it leaves
 * that to the code around it.
 */
function useAfter(statement: string, inList: boolean): Use {
  let text = statement;
  for (let shorter = ''; shorter !== text;) {
    shorter = text;
    text = text.replace(/\([^()[\]{}]+\)|\[[^()[\]{}]+\]|\{[^()[\]{}]+\}/g, group => `${group[0]}${group.at(-1)}`);
  }
  if (inList) text = text.slice(text.lastIndexOf(',') + 1);
  if (/(?:[=!]=|\b(?:eq|ne))\s*$/.test(text)) return 'data';
  for (const part of text.split(/&&|\|\||\?|\b(?:and|or)\b/).reverse()) {
    // `{}` is what is left of a value inserted into the string.
    if (/^(?:[\s.+]|\{\})*$/.test(part)) continue;
    const variable = ASSIGNMENT.exec(part)?.[1];
    if (variable) return { variable };
    const command = /^\s*([\w$.:>-]+)(?:\s+(?![-+*/.%<>=!&|:])|\s*$)/.exec(part)?.[1];
    return command && PRINTS.test(command) ? 'data' : 'used';
  }
  return undefined;
}

/**
 * Whether the code uses the text at `index` for something else than to print or compare it. Text in backquotes is a
 * command, unless the language has `templates`.
 */
export function usesText(code: string, index: number, templates: boolean): boolean {
  const quotes = stringQuotes(code);
  if (!quotes) return true;
  const followed = new Set<string>();
  const useAt = (position: number): boolean => {
    if (!templates && quotes[position] === '`') return true;
    let depth = 0;
    let opener = position - 1;
    let start = -1;
    for (; opener >= 0; opener -= 1) {
      if (quotes[opener]) continue;
      const char = code[opener]!;
      if (')]}'.includes(char)) depth += 1;
      else if ('([{'.includes(char) && (depth -= 1) < 0) break;
      else if (depth === 0 && start < 0 && (char === ';' || char === '\n')) start = opener + 1;
    }
    const before = code.slice(0, Math.max(opener, 0));
    const isBlock = opener < 0
      || (code[opener] === '{' && !quotes[opener - 1] && !/(?:[(,=:[?]|\breturn|=>)\s*$/.test(before));
    const from = isBlock && start >= 0 ? start : opener + 1;
    const callee = code[opener] === '(' ? /(?:[$@]?\w+(?:\.|::|->|\?\.))*[$@]?\w+\s*$/.exec(before) : null;
    const statement = code.slice(from, position).split('').filter((_char, at) => !quotes[from + at]).join('');
    const use = useAfter(statement, !isBlock && (callee !== null || code[opener] === '['));
    if (use === 'data') return false;
    if (use === 'used') return true;
    if (use) return variableIsUsed(use.variable);
    if (isBlock) return false; // The value of an expression, which `node -p` prints.
    if (code[opener] === '(') {
      if (!callee) return /[)\]}]\s*$/.test(before) || useAt(opener);
      const name = callee[0].trim();
      if (PRINTS.test(name)) return false;
      return !RETURNS_TEXT.test(name) || useAt(callee.index);
    }
    return useAt(quotes[opener - 1] ? opener - 1 : opener);
  };
  const variableIsUsed = (name: string): boolean => {
    if (/^argv$/i.test(name)) return true;
    if (followed.has(name)) return false;
    followed.add(name);
    return [...code.matchAll(new RegExp(`(?<!\\w)${name}\\b`, 'g'))].some(({ index: at }) => {
      if (/^\s*[-+.|&?*]{0,2}=(?![=~>])/.test(code.slice(at + name.length))) return false;
      if (quotes[at] && !/[${]$/.test(code.slice(0, at))) return false;
      return useAt(at);
    });
  };
  return useAt(index);
}
