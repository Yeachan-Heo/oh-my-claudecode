/**
 * Reads the programs that shell commands give to awk and sed as an argument, to find the files and commands they name.
 * The results are names to look up, not a full parse of either language.
 */

/** A program that opens files or runs commands: getline, system(), ARGV, a pipe, an include, or printing into a file. */
const AWK_OPENS_FILES = /\b(?:getline|ARGV)\b|\bsystem\s*\(|@(?:include|load)\b|(?<!\|)\|(?!\|)|\bprintf?\b[^;}\n]*>/;

/** The strings of an awk program that may name a file or a command. None when the program only compares or prints text. */
export function awkProgramNames(program: string): string[] {
  const strings: string[] = [];
  let code = '';
  for (let at = 0; at < program.length; at += 1) {
    const char = program[at]!;
    if (char === '#') {
      while (at + 1 < program.length && program[at + 1] !== '\n') at += 1;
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
    if (char === '"') strings.push(text);
    code += '""';
  }
  return AWK_OPENS_FILES.test(code) ? strings : [];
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
