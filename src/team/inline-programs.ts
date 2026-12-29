/**
 * Reads the programs that shell commands give to awk and sed as an argument, to find the files and commands they name.
 * The results are names to look up, not a full parse of either language.
 */

/** The end of the bracket that opens at `start`, or the end of the code. */
function closingBracket(code: string, start: number): number {
  let depth = 0;
  for (let at = start; at < code.length; at += 1) {
    if ('([{'.includes(code[at]!)) depth += 1;
    else if (')]}'.includes(code[at]!) && (depth -= 1) === 0) return at;
  }
  return code.length;
}

/** The code from `start` until one of `ends`, or a closing bracket, outside brackets of its own. */
function codeUntil(code: string, start: number, ends: RegExp): string {
  let at = start;
  while (at < code.length && !')]}'.includes(code[at]!) && !ends.test(code[at]!)) {
    at = '([{'.includes(code[at]!) ? closingBracket(code, at) + 1 : at + 1;
  }
  return code.slice(start, at);
}

/** The code before `end`, back to one of `ends` or an opening bracket, outside brackets of its own. */
function codeBefore(code: string, end: number, ends: RegExp): string {
  let depth = 0;
  let at = end;
  for (; at > 0; at -= 1) {
    const char = code[at - 1]!;
    if (')]'.includes(char)) depth += 1;
    else if ('(['.includes(char) && (depth -= 1) < 0) break;
    else if (depth === 0 && ends.test(char)) break;
  }
  return code.slice(at, end);
}

/**
 * The strings of an awk program that may name a file it opens or a command it runs: with getline, system(), a pipe, an
 * include, ARGV or printing into a file. Strings also count when they get there through a variable, an array or a function.
 * Printed strings count when they go into a pipe, also one after the program (`passesOn`).
 */
export function awkProgramNames(program: string, passesOn = false): string[] {
  // The program with each string replaced by its quoted number, and without comments and regular expressions.
  const strings: string[] = [];
  let code = '';
  for (let at = 0; at < program.length; at += 1) {
    const char = program[at]!;
    if (char === '#') {
      while (at + 1 < program.length && program[at + 1] !== '\n') at += 1;
      continue;
    }
    if (char === '\\' && program[at + 1] === '\n') {
      code += ' ';
      at += 1;
      continue;
    }
    // A slash after a value divides. Anywhere else it starts a regular expression.
    if (char !== '"' && (char !== '/' || /[\w)\]$"]\s*$/.test(code))) {
      code += char;
      continue;
    }
    let text = '';
    for (at += 1; at < program.length && program[at] !== char && program[at] !== '\n'; at += 1) {
      if (program[at] === '\\' && at + 1 < program.length) at += 1;
      text += program[at];
    }
    code += char === '"' ? `"${strings.push(text) - 1}"` : '""';
  }

  const used = new Set<number>();
  const names = new Set<string>();
  const pending = ['ARGV'];
  const use = (expression: string): void => {
    for (const [, index] of expression.matchAll(/"(\d+)"/g)) used.add(Number(index));
    for (const [name] of expression.replace(/"\d*"/g, ' ').matchAll(/[A-Za-z_]\w*/g)) pending.push(name);
  };
  const argumentsOf = (called: RegExp): string[] => [...code.matchAll(called)].map((call) => {
    const start = call.index + call[0].length;
    return code.slice(start, closingBracket(code, start - 1));
  });

  for (const read of code.matchAll(/\bgetline\b\s*(?:\$?\s*[A-Za-z_]\w*\s*(?:\[[^\]]*\])?|\$\s*(?:\d+|\([^)]*\)))?\s*</g)) {
    use(codeUntil(code, read.index + read[0].length, /[;\n,&|<>?=]/));
  }
  for (const pipe of code.matchAll(/\|&?\s*getline\b/g)) use(codeBefore(code, pipe.index, /[;\n,&|!=?:{}]/));
  for (const print of code.matchAll(/\bprintf?\b/g)) {
    const start = print.index + print[0].length;
    const printed = codeUntil(code, start, /[;\n>|]/);
    const target = /^(?:>>?|\|&?)/.exec(code.slice(start + printed.length));
    if (target) use(codeUntil(code, start + printed.length + target[0].length, /[;\n]/));
    if (target ? target[0].startsWith('|') : passesOn) use(printed);
  }
  for (const command of argumentsOf(/\bsystem\s*\(/g)) use(command);
  for (const included of code.matchAll(/@(?:include|load)\b[^\n;]*/g)) use(included[0]);

  const functions = [...code.matchAll(/\bfunc(?:tion)?\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*(?=\{)/g)].map(match => ({
    name: match[1]!,
    parameters: match[2]!.split(',').map(parameter => parameter.trim()),
    body: code.slice(match.index + match[0].length, closingBracket(code, match.index + match[0].length)),
  }));
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    if (names.has(name)) continue;
    names.add(name);
    for (const set of code.matchAll(new RegExp(`\\b${name}\\b\\s*(?:\\[[^\\]]*\\]\\s*)?=(?![=~])`, 'g'))) {
      use(codeUntil(code, set.index + set[0].length, /[;\n,]/));
    }
    for (const [, list] of code.matchAll(new RegExp(`\\(\\s*${name}\\s+in\\s+([A-Za-z_]\\w*)\\s*\\)`, 'g'))) {
      use(list!);
      for (const [, key] of code.matchAll(new RegExp(`\\b${list}\\s*\\[([^\\]]*)\\]`, 'g'))) use(key!);
    }
    for (const changed of argumentsOf(/\b(?:split|g?sub)\s*\(/g)) {
      if (new RegExp(`,\\s*${name}\\b`).test(changed)) use(changed);
    }
    for (const { name: called, parameters, body } of functions) {
      if (parameters.includes(name)) for (const values of argumentsOf(new RegExp(`\\b${called}\\(`, 'g'))) use(values);
      if (called === name) for (const result of body.matchAll(/\breturn\b/g)) use(codeUntil(body, result.index + 6, /[;\n]/));
    }
  }
  return strings.filter((_text, index) => used.has(index));
}

/** Code for awkProgramNames that sets a variable as the argument `name=value` does. */
export function awkAssignment(argument: string): string {
  const [, name, value] = /^(\w+)\+?=([\s\S]*)$/.exec(argument)!;
  // Awk reads escapes in the value like those in a string.
  const text = value!.replace(/\\[\s\S]|["\n\\]/g, match => (match.length > 1 ? match : `\\${match}`));
  return `BEGIN { ${name} = "${text}" }`;
}

/** The files a sed script reads or writes (`r`, `R`, `w`, `W`, `s///w`) and the commands it runs (`e`, `s///e`). */
export function sedScriptNames(script: string): string[] {
  const names: string[] = [];
  let at = 0;
  const restOfLine = (): string => {
    const end = script.indexOf('\n', at);
    const rest = script.slice(at, end < 0 ? undefined : end);
    at += rest.length;
    return rest.trim();
  };
  const readUntil = (delimiter: string): string => {
    let text = '';
    for (; at < script.length && script[at] !== delimiter; at += 1) {
      if (script[at] === '\\' && at + 1 < script.length) at += 1;
      text += script[at];
    }
    at += 1;
    return text;
  };
  while (at < script.length) {
    const char = script[at]!;
    at += 1;
    if (char === '/' || char === '\\') {
      // The address `/pattern/` or `\cpatternc`.
      if (char === '\\') at += 1;
      readUntil(script[at - 1]!);
      while (script[at] === 'I' || script[at] === 'M') at += 1;
    } else if (char === '#') {
      restOfLine();
    } else if ('rRwWe'.includes(char)) {
      names.push(restOfLine());
    } else if (char === 's' || char === 'y') {
      const delimiter = script[at]!;
      at += 1;
      readUntil(delimiter);
      const replacement = readUntil(delimiter);
      if (char === 'y') continue;
      const flags = /^[gpiImMe0-9]*/.exec(script.slice(at))![0];
      at += flags.length;
      if (flags.includes('e')) names.push(replacement);
      if (script[at] === 'w') {
        at += 1;
        names.push(restOfLine());
      }
    } else if ('aic'.includes(char)) {
      // Text goes on after a line that ends in a backslash.
      while (restOfLine().endsWith('\\') && at < script.length) at += 1;
    } else if (':btT'.includes(char)) {
      while (at < script.length && !';\n'.includes(script[at]!)) at += 1;
    }
  }
  return names.filter(Boolean);
}
