// Follows lines of a commit through later history by their place, also where an entry of a list was edited into another one.
import { execFileSync } from 'node:child_process';

const MAX_BUFFER = 256 * 1024 * 1024;

function run(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', args, { cwd, input, stdio: 'pipe', windowsHide: true, maxBuffer: MAX_BUFFER }).toString('utf-8');
}

const git = (cwd: string, ...args: string[]): Buffer => Buffer.from(run(cwd, args));

/** Where a hunk changes the old file: the lines from `start` up to `end`, which are equal for an insertion. The new lines begin at `to`. */
export interface Place { start: number; end: number; to: number; added: number; text: string }

export function parseHunks(diff: string): Place[] {
  return diff.split(/^(?=@@ -)/m).slice(1).map((hunk) => {
    const [header, line, removed = '1', to, added = '1'] = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunk)!;
    // Git names the line before an insertion.
    const start = Number(line) + (removed === '0' ? 1 : 0);
    return { start, end: start + Number(removed), to: Number(to), added: Number(added), text: hunk.slice(header.length) };
  });
}

/** The hunks between two file contents, also for a file that has another path on each side. */
export function blobHunksOf(repoRoot: string, from: string, to: string): Place[] {
  return parseHunks(git(
    repoRoot, 'diff', '--text', '--unified=0', '--inter-hunk-context=0', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', from, to,
  ).toString('utf-8'));
}

/** The name and sign of a line that only sets a value, such as `mode:` of `mode: fast`: the value can be any text without quotes. */
export const settingOf = (line: string): string | undefined => (
  /^(?:-\s+)?((["'`]?)[\p{L}\p{N}_$.-]+\2\s*(?::(?=\s)|=(?![=>])))\s*\S/u.exec(line)?.[1]!.replace(/\s+/g, '')
);

const linesWith = (hunk: Place, sign: '+' | '-'): string[] => (
  hunk.text.split('\n').filter((line) => line.startsWith(sign)).map((line) => line.slice(1).trim())
);

/** Whether `mine` sets a name that `theirs` sets too, to another value, such as `mode: slow` and `mode: fast`. */
export function setsTheSame(mine: Place, theirs: Place): boolean {
  const own = linesWith(mine, '+');
  const names = new Set(own.map(settingOf));
  return linesWith(theirs, '+').some((line) => {
    const name = settingOf(line);
    return name !== undefined && names.has(name) && !own.includes(line);
  });
}

/** The last entry of a list gets a comma when another one follows it, and is still the same entry. */
const withoutComma = (line: string): string => (line.endsWith(',') ? line.slice(0, -1).trimEnd() : line);

/** What can follow a value alone in its line: a comma, and comments on either side of it. Each closed comment is read up to its first end only. */
const AFTER_VALUE = /^\s*(?:(?=(\/\*.*?\*\/))\1\s*)*(?:,\s*(?:(?=(\/\*.*?\*\/))\2\s*)*)?(?:\/\/.*|#.*|\/\*(?!.*?\*\/).*)?$/;
const VALUES = [
  /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[-+]?\.?\d[\w.+-]*)/,
  /^[\p{L}\p{N}_$.-]*[\p{L}\p{N}][\p{L}\p{N}_$.-]*/u,
  /^(?:\[.*\]|\{.*\})/,
];

/** A YAML or Markdown list entry, or a value alone in its line as in a JSON array: a text, a number, a bare word, an array or an object. */
export const isEntry = (line: string): boolean => (
  /^(?:[-*+]|\d+[.)])\s+\S/.test(line)
  || VALUES.some((value) => {
    const found = value.exec(line)?.[0];
    return found !== undefined && AFTER_VALUE.test(line.slice(found.length));
  })
);

export const KEYWORDS = new Set((
  'as async await break case class const continue default delete do else enum export extends false final fn for from func function '
  + 'if import in instanceof interface let mut new null of private protected public readonly return static switch this throw true try '
  + 'type typeof undefined val var void while yield'
).split(' '));

/** Line numbers, each with the text that the line had in the first commit. */
type Lines = ReadonlyMap<number, string>;

/** The words of a line that say what it is about, in lower case. */
export const topicsOf = (line: string): Set<string> => new Set((line.match(/[\p{L}\p{N}_$]{2,}/gu) ?? [])
  .filter((word) => !/^\d/.test(word) && !KEYWORDS.has(word)).map((word) => word.toLowerCase()));

/** The name that a line gives a value, in lower case: `limit` for `const limit: number = 100;`. */
const definedIn = (line: string): string | undefined => (
  /^(?:\p{L}+\s+)*?([\p{L}_$][\p{L}\p{N}_$.]*)\s*(?::[^=]*)?=(?![=>])/u.exec(line)?.[1]!.toLowerCase()
);

/** The signs before the first word, such as `#` of a heading or `//` of a comment. */
const markerOf = (line: string): string => /^[^\p{L}\p{N}\s"'`_$]*/u.exec(line)![0];

/** Whether all of these lines have only signs, such as `=====`, and at least one is not blank. */
export const areWordless = (lines: string[]): boolean => lines.some((line) => line !== '') && !lines.some((line) => /[\p{L}\p{N}_$\0]/u.test(line));

/** A line of at least three equal signs, such as `===`. Other short lines without words, such as `}`, are in many places by chance. */
const SEPARATOR = /^([^\p{L}\p{N}\s])\1{2,}$/u;

/** What a line assigns: `enableFast();` of `const handle = enableFast();`. */
const assignedIn = (line: string): string => line.replace(/^(?:(?:const|let|var)\s+)?[^=()"'`]+=(?![=>])\s*(?:[\p{L}_$][\p{L}\p{N}_$.]*\s*=(?![=>])\s*)*/u, '');

/** The head of a declaration, or an import. */
const DECLARATION = /^(?:import\b(?!\s*[(.])|(?:\p{L}+\s+)*(?:function|class|def|func|fn|interface|type|enum|namespace|module|struct|trait)\b)/u;
/** A line that gives something a name or imports one. Another line of the same form then names another thing. */
const isNaming = (line: string): boolean => definedIn(line) !== undefined || DECLARATION.test(line);

/** A text in quotes. */
const QUOTED = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/u.source;
/** What is between the brackets of a condition, with up to two more levels of brackets. */
const CONDITION = ['', '', ''].reduce((inner) => `(?:[^()"'\`]|${QUOTED}${inner && `|\\(${inner}\\)`})*`, '');
/**
 * Where a value can begin, and so a regular expression: also after an operator, a word such as `else`, or the condition of an `if`. What follows `++` is a
 * division. A sign that also ends a comment or a tag, or begins a path, counts only with spaces around it.
 */
const VALUE_START = `(?:^|[(=,:!&|?{};[%^]|(?<!\\+)\\+|(?<!-)-|(?:^|[\\s(=])(?:[*<>~]+|\\/)\\s|=>|\\b(?:await|case|default|delete|do|else|extends|in|instanceof|new|of|return|throw|typeof|void|yield)|\\b(?:if|for|while|with)\\s*\\(${CONDITION}\\))\\s*`;
/** A regular expression with its slashes. */
const PATTERN = '\\/(?![*/])(?:[^/\\\\[]|\\\\.|\\[(?:[^\\]\\\\]|\\\\.)*\\])+\\/';
/** What a regular expression has after it where its value is used, such as `.test(`. Nothing like it follows a comment, a tag or a path. */
const USED = '(?=[a-z]*\\s*(?:(?:\\?\\.|\\.)\\s*[\\p{L}_$][\\p{L}\\p{N}_$]*\\s*(?:\\?\\.)?[([.;,)&|]|\\[))';
/**
 * A text in quotes, or a regular expression. One that is used can also come right after a sign that ends a comment or a tag, or begins a path, if
 * a value comes before the sign. The slash is looked for first: looking back from each place in a long run of spaces takes seconds.
 */
const TEXT = new RegExp(`${QUOTED}|(?=\\/)(?:(?<=${VALUE_START})${PATTERN}|(?<=[\\p{L}\\p{N}_$)\\]"'\`]\\s*(?:\\*{1,2}|<{1,2}|>{1,3}|\\/\\s)\\s*(?:~\\s*)*|~\\s*)${PATTERN}${USED})`, 'u');
const CLOSED = /(?:\s*\/\*(?:(?!\*\/).)*\*\/)/u.source;
/** Comments up to the end of the line, or closed ones, which code can follow. The `//` of a URL is not one. */
const COMMENT = new RegExp(`${CLOSED}*\\s*(?:(?<!\\p{L}:)\\/\\/|\\/\\*(?!.*?\\*\\/)|(?<=^|\\s)#).*$|${CLOSED}+\\s*`, 'u');
const TEXT_OR_COMMENT = new RegExp(`(${TEXT.source})|${COMMENT.source}`, 'gu');
/** The patterns here can try every part of a line against the rest of it. Data and minified code have lines of any length, so a longer one than this is only read once. */
const LONG_LINE = 500;
/** A line without its comments. The signs of a comment can also be in a text, such as `"https://example.com"`. A long line keeps them. */
export const withoutComments = (line: string): string => line.length > LONG_LINE ? line : line.replace(TEXT_OR_COMMENT, (all: string, text: string | undefined, at: number) => {
  if (text !== undefined) return text;
  const [before, after] = [line.slice(0, at), line.slice(at + all.length)];
  // What is on both sides of a comment stays apart.
  return before !== '' && after !== '' && (/^\s/.test(all) || (/[\p{L}\p{N}_$]$/u.test(before) && /^[\p{L}\p{N}_$]/u.test(after))) ? ' ' : '';
});
/** The head of a method, such as `stop(code) {`, also with its body. */
const METHOD = /^(?:\p{L}+\s+)*[\p{L}_$#][\p{L}\p{N}_$]*\s*\([^()]*\)[^()=|&?]*\{/u;
/** The head of a control-flow statement, such as `if (ready) {`, which has the shape of a method but is not a declaration. */
const CONTROL = /^(?:else\s+)?(?:if|for|while|switch|catch|foreach|with)\s*\(|^for\s+await\s*\(/u;
/** A name with its opening bracket, also after type arguments, which can be function types. In a text a space is between them, so that counts only for the first word. */
const CALLED = /(?:^([\p{L}_$][\p{L}\p{N}_$.]*)\s+|([\p{L}_$][\p{L}\p{N}_$]*)(?:\?\.|!)?(?:<(?:[^()]|\((?:[^()]|\([^()]*\))*\))*>)?)\(/gu;
/** A name right before a backtick, except one that ends a text of several lines, such as `end` and a semicolon. */
const TAGGED = /([\p{L}_$][\p{L}\p{N}_$]*)(?:\[(?:[^[\]]|\[[^[\]]*\])*\])*(?:<(?:[^()]|\((?:[^()]|\([^()]*\))*\))*>)?`(?![;,)\]}]+\s*$)/gu;

/** A call through an element, such as `handlers["slow"]();`. A Markdown link has no name right before its brackets. */
const ELEMENT_CALL = /[\p{L}\p{N}_$)](?:(?:\?\.|!)?\[(?:[^[\]]|\[[^[\]]*\])*\])+(?:\?\.|!)?(?:<(?:[^()]|\((?:[^()]|\([^()]*\))*\))*>)?\(/u;
/** A constructor without brackets, such as `new Slow` at the end of a line. In a text another word follows: `new slow mode`. */
const NEW_CALL = /(?:^|=>|[(=,:!&|?{};[]|\b(?:await|case|default|delete|do|else|return|throw|typeof|void|yield))\s*\bnew\s+[\p{L}_$][\p{L}\p{N}_$.]*(?=\s+(?:as|instanceof|satisfies)\b|(?!\s*[\p{L}\p{N}_$.("'`]))/u;
/** A call of an expression, such as `(slow ?? fast)();`, or an import as a call. */
const OTHER_CALL = /^(?:(?:await|return|void|yield|new)\b\s*|[!;])*\(.*\)(?:\?\.|!)?\s*\(|\bimport(?:\(|\s+\(\s*["'`])/u;

/**
 * A name, also with an element as in `handlers["fast"]`, with a space before its opening bracket where a statement or a value begins, such as
 * `await enableFast ();`, or with empty brackets anywhere. In a text such as `the other mode (fast)`, other words come before it.
 */
const SPACED_CALL = new RegExp(
  '(?:(?:^(?:else\\s+)?(?:if|for|while)\\s*\\(.*\\)|^\\}?|=>|[(!{;?]|&&|\\|\\||\\?[^?:]*:)\\s*(?:(?:await|else|new|return|throw|typeof|void|yield)\\s+)*'
  + '(NAME(?:\\??\\.NAME|(?:\\?\\.|!)?\\[(?:[^[\\]]|\\[[^[\\]]*\\])*\\])*)END\\(|(?:(NAME)|[\\p{L}\\p{N}_$)]\\[[^[\\]]*\\])END\\(\\s*\\))'
    .replaceAll('END', '(?:\\?\\.|!)?(?:<(?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*>)?\\s+').replaceAll('NAME', '[\\p{L}_$][\\p{L}\\p{N}_$]*'), 'gu',
);

/**
 * A name right before a bracket, or with a space between them where the brackets are empty or a word such as `await` comes first, or a constructor
 * without brackets. For a line with single spaces.
 */
const CALL_IN_LONG_LINE = /[\p{L}\p{N}_$\])>.!]\(|[\])]\s\(|[\p{L}\p{N}_$]\s\(\)|\b(?:await|new|return|throw|void|yield)\s[\p{L}\p{N}_$.?]+\s\(|(?:^|[(=,:!&|?{};[>]|\b(?:await|return|throw|yield))\s?\bnew\s[\p{L}\p{N}_$.]+\s?(?:[;,)\]}]|$)/u;
/** The code at the beginning of a line, without its comments. */
const codeOf = (line: string): string => withoutComments(line.slice(0, LONG_LINE));
/** The same as hasCall() for a long line. Each part of it is only read once, except its beginning and what follows its last comment, which are short. */
const longLineHasCall = (code: string): boolean => CALL_IN_LONG_LINE.test(code.replace(/\s+/g, ' '))
  || hasCall(codeOf(code)) || (code.includes('*/') && hasCall(codeOf(code.slice(code.lastIndexOf('*/') + 2).trim())))
  || code.split('`').slice(0, -1).some((text, i) => i % 2 === 0 && /[\p{L}\p{N}_$\]]/u.test(text.slice(-1)));

/** Whether a line calls a function with a template. Behind an odd number of backticks, the next one ends a text, such as in a Markdown line. */
const hasTaggedTemplate = (code: string): boolean => Array.from(code.matchAll(TAGGED))
  .some(({ index, 1: name }) => !KEYWORDS.has(name!) && code.slice(0, index).split('`').length % 2 === 1);

/**
 * Whether a line is code and not a text, by its end, its first sign or word, or an operator that no text has. In code, a name that does not follow
 * another word and has a bracket after it is called, also with a space between them. `- slow (old)` and `[slow (old)](link)` can be a text.
 */
const CODE_LINE = new RegExp(`^(?![-*+>#]\\s|\\d+[.)]\\s)(?:${[
  '.*[;{}]\\s*$', '(?:[{}).?:,&]|\\[(?!.*\\]\\()|<\\p{L})', '(?:if|for|while)\\s*\\(', '(?:const|export|let|readonly|return|static|throw|var)\\s', 'case\\s.*:$',
  '[\\p{Ll}_$"\'][\\p{L}\\p{N}_$]*["\']?:\\s.*\\),$', '.*(?:=>|===|!==|&&|\\|\\||\\?\\?|\\$\\{)',
].join('|')})`, 'u');
/** What comes before a value in code: no word, no end of another value, or a word such as `in`. */
const BEFORE_VALUE = '(?:^|[^\\p{L}\\p{N}_$\\s)\\]"\'`@]|\\b(?:await|case|default|delete|do|else|extends|in|instanceof|new|of|return|throw|typeof|void|yield)\\s|^(?:\\}?\\s*else\\s+)?(?:if|for|while)\\s*\\(.*\\))\\s*';
/** Words that can have a bracket after them without a call. */
const NO_NAMES = [...KEYWORDS, 'and', 'catch', 'extends', 'foreach', 'infer', 'keyof', 'not', 'of', 'or', 'with'];
const NO_KEYWORD = `(?!(?:${NO_NAMES.join('|')})(?![\\p{L}\\p{N}_$]))`;
/** Calls in a line of code that the patterns for any line do not find: with a space before the bracket, of an expression, or a constructor without brackets. */
const CALL_IN_CODE = new RegExp(
  `${BEFORE_VALUE}(?:(${NO_KEYWORD}NAME(?:\\??\\.NAME|(?:\\?\\.|!)?\\[(?:[^[\\]]|\\[[^[\\]]*\\])*\\])*)(?:\\?\\.|!)?(?:<(?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*(?<!=)>)?\\s+\\(|new\\s+NAME(?:\\.NAME)*\\s*(?:[;,)\\]}]|$)|\\(${CONDITION}\\)\\s+\\()`
    .replaceAll('NAME', '[\\p{L}_$][\\p{L}\\p{N}_$]*'), 'gu',
);
/** The same in a long line, for a name with a space before its bracket. */
const CALL_IN_LONG_CODE = /[^\p{L}\p{N}_$\s)\]"'`@]\s?([\p{L}_$][\p{L}\p{N}_$.]*)\s\(/gu;
/** A name that no ordinary word looks like, such as `enableSlow`. With a dot it can be the name of a file. */
const isCodeName = (name: string): boolean => /^[\p{Ll}_$]/u.test(name) && /[\p{Ll}\p{N}]\p{Lu}|[_$[]/u.test(name.split('.')[0]!) && !/\.\p{L}+$/u.test(name);

/** A line with its texts left out: `""` for one in quotes or a regular expression, and only the values of a template. One can go on below. */
const withoutTexts = (code: string): string => {
  const left = code.replace(new RegExp(TEXT, 'gu'), (text) => (
    text.startsWith('`') && text.includes('${') ? `\`${(text.match(/\$\{[^{}]*\}/g) ?? []).join('')}\`` : '""'
  ));
  const open = left.split('`').length % 2 === 0 ? left.lastIndexOf('`') : -1;
  return open < 0 || left.includes('${', open) ? left : left.slice(0, open);
};

/** Whether a line calls something where only code, or a name of code, tells it from a text. `isValue`: the line gives the code a name. */
const hasCallInCode = (whole: string, isValue: boolean): boolean => {
  const code = whole.length > LONG_LINE ? whole : withoutTexts(whole);
  const isCode = isValue || CODE_LINE.test(code);
  if (code.length > LONG_LINE) return isCode && Array.from(code.matchAll(CALL_IN_LONG_CODE)).some(([, name]) => !NO_NAMES.includes(name!));
  return (isCode && /\)(?:\?\.|!)?\(/.test(code)) || Array.from(code.matchAll(CALL_IN_CODE)).some(({ 0: all, 1: name, index }) => (
    isCode || (name !== undefined && isCodeName(name) && !(index === 0 && /^[-*+]\s/.test(all)))
  ));
};

/** What can come before the name of a template with a space between them: the start of a statement or of a value. The name can have elements and type arguments. */
const BEFORE_SPACED_TEMPLATE = new RegExp(
  '(^|=>|&&|\\|\\||\\?\\?|[(!{;?:,=[+*/%^~<>}-]|\\.\\.\\.|\\b(?:case|default|delete|do|extends|in|instanceof|of)\\s|^(?:\\}?\\s*else\\s+)?(?:if|for|while)\\s*\\(.*\\))\\s*((?:(?:await|else|return|throw|typeof|void|yield)\\s+)*)(NAME(?:\\??\\.NAME|(?:\\?\\.)?\\[[^[\\]]*\\])*)(?:<[^()]*>)?\\s+$'
    .replaceAll('NAME', '[\\p{L}_$][\\p{L}\\p{N}_$]*'), 'u',
);
/** As much of the text on either side of a backtick as is read here. */
const NEAR = 200;

/**
 * Whether a line calls a function with a template after a space, such as `enableSlow `slow`;`. In a text, `Run `slow`.` looks the same, so the name must
 * begin a statement or a value, and a plain word counts only if the template ends the statement at the end of the line or has a method called. `isValue`: the line gives
 * the code a name, which a text does not.
 */
const hasSpacedTemplate = (code: string, isValue: boolean): boolean => {
  const isCodeLine = CODE_LINE.test(code) && !/^\p{Lu}/u.test(code);
  // In code, a backtick in quotes begins no template.
  const texts = (isCodeLine ? code.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""') : code).replace(/\\`/g, '').split('`');
  return texts.slice(0, -1).some((text, i) => {
    if (i % 2 === 1 || !/\s$/.test(text)) return false;
    // A sign that is no start stands for what comes before.
    const found = BEFORE_SPACED_TEMPLATE.exec(text.length > NEAR ? `\0${text.slice(-NEAR)}` : i === 0 ? text : `\0${text}`);
    if (!found) return false;
    const [, before, words, name] = found;
    if (KEYWORDS.has(name!)) return false;
    const after = texts[i + 2]?.slice(0, NEAR);
    const isCode = words !== '' || isCodeLine || ['=>', '&&', '||', '='].includes(before!) || (isValue && i === 0 && before === '')
      || /[\p{Ll}\p{N}]\p{Lu}|[_$.[]/u.test(name!);
    if (after === undefined) return isCode || texts[i + 1] === '';
    return isCode ? !/^(?:\s*[\p{L}\p{N}(]|\.(?:\s|$))/u.test(after) : /^(?:\s*[)\]}]*;[\s}]*$|\.[\p{L}_$][\p{L}\p{N}_$]*\()/u.test(after);
  });
};

/** The head of a function, a class and the like, or of a method. */
const isDeclaring = (code: string): boolean => DECLARATION.test(code) || (METHOD.test(code) && !CONTROL.test(code));

/**
 * What follows the declarations that a line begins with: `enableSlow();` of `function noop() {} enableSlow();`. Brackets and semicolons in a text or
 * a regular expression do not count. In a long line, only quotes show a text.
 */
const afterDeclarations = (code: string): string => {
  const plain = code.length > LONG_LINE ? code : code.replace(new RegExp(TEXT, 'gu'), (text) => '_'.repeat(text.length));
  let depth = 0;
  for (let i = 0; i < plain.length; i += 1) {
    const sign = plain[i]!;
    if (sign === '"' || sign === "'" || sign === '`') {
      for (i += 1; i < plain.length && plain[i] !== sign; i += 1) if (plain[i] === '\\') i += 1;
    } else if ('([{'.includes(sign)) depth += 1;
    else if (')]}'.includes(sign)) depth -= 1;
    if (depth !== 0 || (sign !== ';' && sign !== '}')) continue;
    const next = plain.slice(i + 1, i + 1 + LONG_LINE).replace(/^[\s;]+/, '');
    // The body can come after a type in braces, and the names of an import are in braces too.
    if (sign === '}' && /^(?:[{[|&>,]|from\b)/.test(next)) continue;
    if (!isDeclaring(next)) return code.slice(i + 1).replace(/^[\s;]+/, '');
  }
  return '';
};

/** Whether something is called after the declarations that a line begins with. What their bodies call is a part of them. */
const callsAfterDeclarations = (code: string): boolean => {
  const rest = afterDeclarations(code);
  return rest.length > LONG_LINE ? longLineHasCall(rest) : rest !== '' && hasCall(rest);
};

/**
 * Whether a line calls something, in whatever form: `await enableFast();`, `ready && enableFast(); // now`, or `return enableFast(` of a call
 * that goes on below. The head of a function or method names something instead, with what is in its body.
 */
export const hasCall = (line: string): boolean => {
  // `yield* run (1)` calls in the same way as `yield run (1)`.
  const whole = withoutComments(line.replace(/\byield\s*\*(?!\/)\s*/g, 'yield '));
  const code = assignedIn(whole);
  if (isNaming(code)) return callsAfterDeclarations(code);
  if (hasSpacedTemplate(code, code !== whole)) return true;
  if (code.length > LONG_LINE) return longLineHasCall(code) || hasCallInCode(code.replace(/\s+/g, ' '), code !== whole);
  if (isDeclaring(code)) return callsAfterDeclarations(code);
  if (!whole.startsWith('* ') && hasCallInCode(code, code !== whole)) return true;
  return hasTaggedTemplate(code) || ELEMENT_CALL.test(code) || OTHER_CALL.test(code) || NEW_CALL.test(code)
    || Array.from(code.matchAll(CALLED)).some(([, first, name]) => !KEYWORDS.has(first ?? name!) && !/^(?:foreach|with)$/.test(first ?? name!))
    || Array.from(code.matchAll(SPACED_CALL)).some(([, first, name]) => !KEYWORDS.has(first ?? name!) && !/^(?:foreach|with|catch)$/.test(first ?? name!));
};

/** Whether two adjacent lines call together, as `enableSlow` and `();` of a call split over two lines. */
export const callsAcrossLines = (line: string, next: string | undefined): boolean => (
  next !== undefined && !hasCall(line) && !hasCall(next) && hasCall(`${codeOf(line)}\n${codeOf(next)}`)
);

/** Whether a line has a name, also one of a single letter, or calls something. Signs, numbers and keywords alone are in many places by chance. */
const hasName = (line: string): boolean => (
  (line.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? []).some((word) => !KEYWORDS.has(word)) || hasCall(line)
);

/** A line with its words left out: lines such as `<Fast />` and `<Slow />` have the same form. So have `run(1)` and `run (1)`: only a space between words counts. */
const formOf = (line: string): string => line.replace(/[\p{L}\p{N}_$]+/gu, 'x').replace(/\s+/g, ' ').replace(/ ?([^x ]) ?/g, '$1');

/** A shorter line can be anywhere, such as `return;`, so an equal one in another place says nothing unless the line names something or is an entry. */
const TELLING_LENGTH = 8;

/** New lines by what they can share with an earlier one, so that not every pair of lines has to be compared. */
interface NewLines {
  equal: Map<string, number[]>;
  topics: Map<string, number[]>;
  defined: Map<number, string | undefined>;
  markers: Map<string, number[]>;
  forms: Map<string, number[]>;
  calls: number[];
  /** Lines without words, by their signs. */
  signs: Map<string, number[]>;
}

interface HunkIndex {
  from: string[];
  to: string[];
  /** The first new line with this text. */
  first: Map<string, number>;
  /** The new lines that the old side does not have. */
  fresh: NewLines;
  /** The entries among them, by the setting that they are. */
  entries: Map<string | undefined, number[]>;
  /** Whether both sides have only lines without words. */
  wordless: boolean;
  /** New lines that can be an expression in a list, once they were needed. */
  expressions?: { withComma: number[]; others: number[] };
}

/** New lines that an old one can have become. Old lines with the same key have the same ones. */
type Group = readonly [key: string, places: () => number[]];

function addTo<K>(map: Map<K, number[]>, key: K, place: number): void {
  const places = map.get(key);
  if (places) places.push(place);
  else map.set(key, [place]);
}

/**
 * The signs of a line without words, for a comparison with another one. Brackets close or open a block, and code has them everywhere, so
 * `});` is not an edited `}`. Any other signs can be edited ones, such as `;;;` for `;;` in a text.
 */
const signsOf = (line: string): string => (/[()[\]{}]/.test(line) ? Array.from(new Set(line.replace(/\s/g, ''))).sort().join('') : '');

function indexLines(lines: ReadonlyArray<readonly [number, string]>): NewLines {
  const index: NewLines = { equal: new Map(), topics: new Map(), defined: new Map(), markers: new Map(), forms: new Map(), calls: [], signs: new Map() };
  for (let i = 0; i < lines.length; i += 1) {
    const [place, line] = lines[i]!;
    addTo(index.equal, line, place);
    if (areWordless([line])) addTo(index.signs, signsOf(line), place);
    const next = lines[i + 1];
    // The first line of a call can be a keyword alone, such as `new`.
    if (hasCall(line) || (next?.[0] === place + 1 && callsAcrossLines(line, next[1]))) index.calls.push(place);
    // A line without a name is similar to none.
    if (!hasName(line)) continue;
    for (const word of topicsOf(line)) addTo(index.topics, word, place);
    index.defined.set(place, definedIn(line));
    addTo(index.markers, markerOf(line), place);
    if (!isNaming(line)) addTo(index.forms, formOf(line), place);
  }
  return index;
}

/** Whether a line has anything but a comment. */
const isFilled = (line: string | undefined): boolean => line !== undefined && withoutComments(line) !== '';

/** The new lines with a comma, and the ones with a word that the hunk did not have before. A statement with a semicolon is in no list. */
function expressionsOf({ from, to }: HunkIndex): { withComma: number[]; others: number[] } {
  const old = new Set(from.map(withoutComma));
  const filled = to.flatMap((line, i) => (isFilled(line) ? [i] : []));
  return {
    withComma: filled.filter((i) => to[i]!.endsWith(',')),
    others: filled.filter((i) => !areWordless([to[i]!]) && !withoutComments(to[i]!).trim().endsWith(';') && !old.has(withoutComma(to[i]!))),
  };
}

function indexHunk(hunk: Place): HunkIndex {
  const [from, to] = [linesWith(hunk, '-'), linesWith(hunk, '+')];
  const old = new Set(from.map(withoutComma));
  const first = new Map<string, number>();
  to.forEach((line, i) => { if (!first.has(withoutComma(line))) first.set(withoutComma(line), i); });
  const fresh = to.flatMap((line, i): Array<[number, string]> => (old.has(withoutComma(line)) ? [] : [[i, line]]));
  const entries = new Map<string | undefined, number[]>();
  for (const [i, line] of fresh) if (isEntry(line)) addTo(entries, settingOf(line), i);
  return { from, to, first, fresh: indexLines(fresh), entries, wordless: areWordless(from) && areWordless(to) };
}

/**
 * The new lines that have a word of `line` too, by word. A line that defines another name, such as `const size = limit;` after
 * `const limit = 100;`, only uses the first name, so that one does not count.
 */
function sharedGroups(index: NewLines, line: string): Group[] {
  const name = definedIn(line);
  return Array.from(topicsOf(line), (word): Group => {
    const places = index.topics.get(word) ?? [];
    return word === name
      ? [`name ${word}`, () => places.filter((place) => [undefined, name].includes(index.defined.get(place)))]
      : [`word ${word}`, () => places];
  });
}

/** Whether `places`, which ascend, have this one. */
function hasPlace(places: number[], place: number): boolean {
  let [low, high] = [0, places.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (places[middle]! < place) low = middle + 1;
    else high = middle;
  }
  return places[low] === place;
}

/** The new lines that have more than half of the words of `line`. Old lines that differ only in words that no new line has get the same key. */
function mostlyShared(index: NewLines, line: string): Group {
  const groups = sharedGroups(index, line);
  const found = groups.map(([key, places]) => ({ key, places: places() })).filter(({ places }) => places.length > 0)
    .sort((a, b) => a.places.length - b.places.length);
  return [`most ${groups.length} ${found.map(({ key }) => key).sort().join(' ')}`, () => {
    const needed = Math.floor(groups.length / 2) + 1;
    if (found.length < needed) return [];
    // Such a line lacks at most `found.length - needed` of these words, so one more than that, the rarest, find it.
    const rarest = found.length - needed + 1;
    const counts = new Map<number, number>();
    for (const place of found.slice(0, rarest).flatMap(({ places }) => places)) counts.set(place, (counts.get(place) ?? 0) + 1);
    for (const { places } of found.slice(rarest)) {
      for (const [place, count] of counts) if (hasPlace(places, place)) counts.set(place, count + 1);
    }
    return Array.from(counts).filter(([, count]) => count >= needed).map(([place]) => place);
  }];
}

/**
 * The lines of `added` that can be edited forms of lines that the same commit took out of another file: those with more than half of the
 * words of one, as for a line that moved within its file. A single word, as in `return items;`, is common, so then the rest must be the same
 * but for values. Each has the earlier line.
 */
export function editedMovesOf(gone: Iterable<string>, added: Iterable<string>): Map<string, string> {
  const to = Array.from(new Set(added));
  const moves = new Map<string, string>();
  let index: NewLines | undefined;
  const read = new Set<string>();
  for (const line of new Set(gone)) {
    if (!hasName(line)) continue;
    index ??= indexLines(to.map((next, i) => [i, next]));
    const [key, places] = mostlyShared(index, line);
    const form = topicsOf(line).size === 1 ? formOf(line) : undefined;
    if (read.has(`${key} ${form}`)) continue;
    read.add(`${key} ${form}`);
    for (const place of places()) {
      const next = to[place]!;
      if (next !== line && !moves.has(next) && (form === undefined || formOf(next) === form)) moves.set(next, line);
    }
  }
  return moves;
}

/** The new lines that share a word with `before` or `text`, the same line in the first commit, or have the marker or form of `before`. */
function similarLines(index: NewLines, before: string, text: string): Group[] {
  if (![before, text].some(hasName)) return areWordless([before]) ? [[`signs ${signsOf(before)}`, () => index.signs.get(signsOf(before)) ?? []]] : [];
  const groups = [before, text].flatMap((line) => sharedGroups(index, line));
  const [marker, form] = [markerOf(before), formOf(before)];
  if (marker !== '') groups.push([`marker ${marker}`, () => index.markers.get(marker) ?? []]);
  // Words alone have no form.
  if (!isNaming(before) && /[^x\s]/.test(form)) groups.push([`form ${form}`, () => index.forms.get(form) ?? []]);
  if (hasCall(before)) groups.push(['calls', () => index.calls]);
  return groups;
}

/**
 * Where these lines are after the hunks. A line stays where its hunk has it again, or an edited form of it:
 * - For an entry, nothing shows which new one is the edited one and which was added next to it or edited from another, so each counts.
 *   Without a new entry, an expression in the list can be the edited one, such as `slowMode(),`: a line with a comma, or the one in its place.
 *   Where neither shows it, as for a last entry with a new comment above it, each new line with a word counts.
 * - A setting such as `mode: fast` stays where a new line has its name, also in a comment.
 * - Any other line stays where a new one shares a word with it, or has the same marker or form, such as another heading or call.
 * - A line without words, such as `=====`, stays where its hunk has only such lines on both sides, or another one with such signs.
 * A line that is nowhere in its hunk can have been moved to another one, also with an edit that keeps more than half of its words.
 * A new line that several old ones can have become belongs to the last of them. The old lines are read from the last one, so each group of
 * new lines is read once, and a large rewrite does not compare each pair of lines.
 */
function moveLines(lines: Lines, hunks: Place[]): Lines {
  const moved = new Map<number, string>();
  const indexes = new Map<Place, HunkIndex>();
  const indexOf = (hunk: Place): HunkIndex => {
    const index = indexes.get(hunk) ?? indexHunk(hunk);
    indexes.set(hunk, index);
    return index;
  };
  let added: NewLines | undefined;
  const known = new Map<HunkIndex | NewLines, Map<string, boolean>>();
  /** Puts `text` in the places of these groups of a hunk, whose new lines begin at `start`, and tells whether there is one. */
  const put = (index: HunkIndex | NewLines, start: number, groups: Group[], text: string): boolean => {
    const read = known.get(index) ?? new Map<string, boolean>();
    known.set(index, read);
    let found = false;
    for (const [key, places] of groups) {
      if (!read.has(key)) {
        const all = places();
        read.set(key, all.length > 0);
        for (const place of all) if (!moved.has(start + place)) moved.set(start + place, text);
      }
      found ||= read.get(key)!;
    }
    return found;
  };
  for (const [line, text] of Array.from(lines).sort(([a], [b]) => b - a)) {
    const name = isEntry(text) ? undefined : settingOf(text)?.slice(0, -1).replace(/["'`]/g, '');
    let shift = 0;
    let inHunk = false;
    for (const hunk of hunks) {
      if (hunk.end <= line) shift += hunk.added - (hunk.end - hunk.start);
      else if (hunk.start <= line) {
        inHunk = true;
        const index = indexOf(hunk);
        const { from, to, first, fresh, entries } = index;
        const at = line - hunk.start;
        const before = from[at]!;
        const key = withoutComma(before);
        const same = to[at] !== undefined && withoutComma(to[at]!) === key ? at : first.get(key);
        const placesOf = (test: (next: string) => boolean) => (): number[] => to.flatMap((next, i) => (test(next) ? [i] : []));
        let groups: Group[];
        if (same !== undefined) groups = [[`at ${same}`, () => [same]]];
        else if (name) groups = [[`has ${name}`, placesOf((next) => next.includes(name))]];
        else if (isEntry(text)) {
          const setting = settingOf(before);
          if (entries.has(setting)) groups = [[`entry ${setting}`, () => entries.get(setting)!]];
          else {
            const { withComma, others } = (index.expressions ??= expressionsOf(index));
            groups = before.endsWith(',') && withComma.length > 0 ? [['comma', () => withComma]] : [];
            if (from.length === to.length && isFilled(to[at])) groups.push([`at ${at}`, () => [at]]);
            if (groups.length === 0) groups = [['expression', () => others]];
          }
        }
        else if (before !== '' && index.wordless) groups = [['filled', placesOf((next) => next !== '')]];
        else groups = similarLines(fresh, before, text);
        // Another line of signs in the hunk can also be a new one, so the same line elsewhere counts too.
        const isUnsure = same === undefined && !index.wordless && areWordless([before]);
        if ((!put(index, hunk.to, groups, text) || isUnsure) && (before.length >= TELLING_LENGTH || isEntry(before) || SEPARATOR.test(before) || hasName(before))) {
          added ??= indexLines(hunks.flatMap((other) => indexOf(other).to.map((next, i): [number, string] => [other.to + i, next])));
          const all = added;
          if (!put(all, 0, [[`equal ${before}`, () => all.equal.get(before) ?? []]], text) && !isEntry(text) && !name) put(all, 0, [mostlyShared(all, before)], text);
        }
        break;
      } else break;
    }
    if (!inHunk && !moved.has(line + shift)) moved.set(line + shift, text);
  }
  return new Map(Array.from(moved).sort(([a], [b]) => a - b));
}

/** The blob of each of these paths in each commit; none for a missing path, a folder or a submodule. */
function blobsOf(repoRoot: string, commits: string[], paths: string[]): Map<string, string> {
  const blobs = new Map<string, string>();
  const names = commits.flatMap((commit) => paths.map((path) => `${commit}:${path}`));
  // The input has one name in each line. A path with a line break is read alone.
  const plain = names.filter((name) => !name.includes('\n'));
  const found = plain.length === 0 ? [] : run(repoRoot, ['cat-file', '--batch-check=%(objecttype) %(objectname)'], `${plain.join('\n')}\n`).split('\n');
  plain.forEach((name, i) => {
    const blob = /^blob ([0-9a-f]+)$/.exec(found[i] ?? '')?.[1];
    if (blob) blobs.set(name, blob);
  });
  for (const name of names.filter((other) => other.includes('\n'))) {
    const at = name.indexOf(':');
    const blob = /^\d+ blob ([0-9a-f]+)\t/.exec(run(repoRoot, [
      '--literal-pathspecs', 'ls-tree', '-z', '--full-tree', name.slice(0, at), '--', name.slice(at + 1),
    ]))?.[1];
    if (blob) blobs.set(name, blob);
  }
  return blobs;
}

/** The files that each of these commits added, against any of its parents. */
function addedFilesOf(repoRoot: string, commits: string[]): Map<string, string[]> {
  const added = new Map<string, string[]>();
  if (commits.length === 0) return added;
  const output = run(repoRoot, [
    'diff-tree', '--stdin', '-r', '-m', '--no-renames', '--diff-filter=A', '--name-only', '--format=%x01%H', '-z',
  ], `${commits.join('\n')}\n`);
  // A merge has an entry for each parent.
  for (const entry of output.split('\x01').slice(1)) {
    const sha = /^[0-9a-f]+/.exec(entry)![0];
    const names = entry.slice(sha.length).split('\0').map((name) => name.replace(/^\n/, '')).filter(Boolean);
    added.set(sha, [...(added.get(sha) ?? []), ...names]);
  }
  return added;
}

/** The new names of the file `path` of `parent` in `sha`: where it was renamed, and each copy of it. */
function newNamesOf(repoRoot: string, parent: string, sha: string, path: string, added: string[]): string[] {
  const names: string[] = [];
  // In parts, because the names are arguments of the command.
  for (let at = 0; at < added.length; at += 500) {
    const fields = run(repoRoot, [
      '--literal-pathspecs', 'diff-tree', '-r', '-C', '--find-copies-harder', '-l0', '--diff-filter=CR', '--name-status', '-z', parent, sha,
      '--', path, ...added.slice(at, at + 500),
    ]).split('\0');
    for (let i = 0; i + 2 < fields.length; i += 3) if (fields[i + 1] === path) names.push(fields[i + 2]!);
  }
  return names;
}

/**
 * Where these lines of files of `commit` are in each later commit of the history of `tip`, by commit and file. Each step is compared with
 * each parent, so a line that a merge kept from one side counts. A file that was deleted and made again is another file. The caller can
 * know that `name` is the file, also where it is a copy.
 */
export function followLines(
  repoRoot: string, commit: string, starts: ReadonlyMap<string, Lines>, tip: string, name?: string,
): Map<string, Map<string, Lines>> {
  const steps = run(repoRoot, ['rev-list', '--topo-order', '--reverse', '--parents', `${commit}..${tip}`]).split('\n').filter(Boolean)
    .map((line) => line.split(' ') as [string, ...string[]]);
  const known = Array.from(new Set([...starts.keys(), ...(name === undefined ? [] : [name])]));
  const blobs = blobsOf(repoRoot, [commit, ...steps.map(([sha]) => sha)], known);
  const blobAt = (sha: string, file: string): string | undefined => {
    const key = `${sha}:${file}`;
    if (!blobs.has(key) && !known.includes(file)) {
      for (const [found, blob] of blobsOf(repoRoot, [sha], [file])) blobs.set(found, blob);
    }
    return blobs.get(key);
  };
  const added = addedFilesOf(repoRoot, steps.map(([sha]) => sha));
  const states = new Map<string, Map<string, Lines>>([[commit, new Map(starts)]]);
  for (const [sha, ...parents] of steps) {
    const files = new Map<string, Lines>();
    for (const parent of parents) {
      for (const [file, places] of states.get(parent) ?? []) {
        const from = blobAt(parent, file);
        if (!from) continue;
        // A copy can be all that is left of the file later, also under yet another name.
        const targets = new Set(newNamesOf(repoRoot, parent, sha, file, added.get(sha) ?? []));
        if (blobAt(sha, file)) targets.add(file);
        if (name !== undefined && blobAt(sha, name) && !blobAt(parent, name)) targets.add(name);
        for (const target of targets) {
          const to = blobAt(sha, target);
          if (!to) continue;
          const moved = from === to || places.size === 0 ? places : moveLines(places, blobHunksOf(repoRoot, from, to));
          files.set(target, new Map([...(files.get(target) ?? []), ...moved]));
        }
      }
    }
    if (files.size > 0) states.set(sha, files);
  }
  return states;
}

/** Where these lines of the file `path` in `commit` are in the file `name` of `tip`. Undefined when the history does not have the file all the way. */
export function linesSince(repoRoot: string, commit: string, path: string, lines: Lines, tip: string, name: string): Lines | undefined {
  return followLines(repoRoot, commit, new Map([[path, lines]]), tip, name).get(tip)?.get(name);
}

/**
 * Tells whether a hunk of `commit` replaces only leader lines that the file had again later in the history of `tip`, each as often as in
 * `leaderText`. The worker then took them back, and what it has in their place now is its own change of them.
 */
export function takenBackSince(repoRoot: string, since: { commit: string; path: string; name: string }, tip: string, leaderText: string): (theirs: Place) => boolean {
  const countsOf = (text: string): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const line of text.split('\n').map((other) => other.trim())) counts.set(line, (counts.get(line) ?? 0) + 1);
    return counts;
  };
  const needed = countsOf(leaderText);
  let versions: Array<Map<string, number>> | undefined;
  return (theirs) => {
    const lines = linesWith(theirs, '-').filter((line) => line !== '');
    if (lines.length === 0) return false;
    if (!versions) {
      const shas = run(repoRoot, ['rev-list', '--ancestry-path', `${since.commit}..${tip}`]).split('\n').filter(Boolean);
      const blobs = new Set(blobsOf(repoRoot, shas, Array.from(new Set([since.path, since.name]))).values());
      versions = Array.from(blobs, (blob) => countsOf(run(repoRoot, ['cat-file', 'blob', blob])));
    }
    return versions.some((counts) => lines.every((line) => (counts.get(line) ?? 0) >= needed.get(line)!));
  };
}

/**
 * The commits that a branch at `tip` had before and that `tip` does not contain, such as those before a squash. Undefined when no reflog
 * goes back to the time before the branch had `commit`: then there can have been others.
 */
function discardedTips(repoRoot: string, tip: string, commit: string): string[] | undefined {
  const words = (...args: string[]): string[] => run(repoRoot, args).split('\n').filter(Boolean);
  for (const branch of words('for-each-ref', '--format=%(refname)', `--points-at=${tip}`, 'refs/heads/')) {
    const entries = words('log', '-g', '--format=%H %gs', branch, '--');
    const first = entries.at(-1);
    if (!first) continue;
    const shas = Array.from(new Set(entries.map((entry) => entry.slice(0, entry.indexOf(' ')))));
    const without = new Set(words('rev-list', '--no-walk', '--ignore-missing', ...shas, `^${commit}`));
    const containing = new Set(words('rev-list', '--ancestry-path', '--ignore-missing', ...shas, `^${commit}`).concat(commit));
    const [oldest, message] = [first.slice(0, first.indexOf(' ')), first.slice(first.indexOf(' ') + 1)];
    if (containing.has(oldest) && !message.startsWith('branch: Created')) continue;
    const outside = new Set(words('rev-list', '--ignore-missing', ...shas, `^${tip}`));
    return shas.filter((sha) => outside.has(sha) && without.has(sha) && containing.has(sha));
  }
  return undefined;
}

/** Whether a followed line is still the one with this first text. A setting that now sets another name is a different line. */
export const isStillLine = (line: string, first: string): boolean => (
  line === first || (line !== '' && (isEntry(first) || settingOf(first) === undefined || settingOf(line) === settingOf(first)))
);

/** The new lines of these hunks that are followed lines, each with its first text. */
export function followedLinesIn(hunks: Place[], places: Lines): Array<{ line: string; first: string }> {
  return hunks.flatMap((hunk) => linesWith(hunk, '+').flatMap((line, i) => {
    const first = places.get(hunk.to + i);
    if (first === undefined) return [];
    return isStillLine(line, first) ? [{ line, first }] : [];
  }));
}

/**
 * Whether `tip` still has a line that a dropped commit added, with another text. Each pair is a hunk of `tip` and the one of the commit in
 * the same place, both against the leader, and `similar` gives the lines of the second one that the first one has in a similar form.
 * A worker that took the removal of a line and wrote a similar one later has its own line: the history does not lead from one to the other.
 * A squash hides the edit, so the lines are followed through the earlier tips of the branch too. A file that was deleted
 * and made again under its name is the worker's own. Where the branch does not have the commit, its history does not lead to a file with
 * another name, or the earlier tips are not known, the text decides. In a file with another name, an unchanged line counts as well,
 * because the other rules look at the first name only.
 * `mine` and `dropped` are all hunks of both sides: the history also follows a line that the worker moved away from its place.
 */
export function hasEditedLineOf(
  repoRoot: string, commit: string, path: string, tip: string, name: string, pairs: ReadonlyArray<readonly [Place, Place]>,
  mine: Place[], dropped: Place[], similar: (mine: Place, theirs: Place) => string[],
): boolean {
  const lines = new Map<number, string>();
  for (const theirs of dropped) {
    const replaced = new Set(linesWith(theirs, '-').map(withoutComma));
    const raw = Array.from(theirs.text.matchAll(/^\+(.*)$/gm), ([, line]) => line!);
    linesWith(theirs, '+').forEach((line, i) => {
      // A line of only spaces can be content, but an empty one says nothing.
      if ((line !== '' || name !== path || raw[i] !== '') && !replaced.has(withoutComma(line))) lines.set(theirs.to + i, line);
    });
  }
  if (lines.size === 0) return false;
  const kept = linesSince(repoRoot, commit, path, lines, tip, name);
  const isSimilar = (): boolean => pairs.some(([own, theirs]) => setsTheSame(own, theirs) || similar(own, theirs).length > 0);
  if (!kept) {
    const isInHistory = run(repoRoot, ['rev-list', '-1', commit, `^${tip}`]) === '';
    return !(isInHistory && name === path) && isSimilar();
  }
  const has = (places: Lines): boolean => {
    const left = new Set(places.values());
    return pairs.some(([own, theirs]) => similar(own, theirs).some((line) => left.has(line)))
      || followedLinesIn(mine, places).some(({ line, first }) => line !== first || name !== path);
  };
  if (has(kept)) return true;
  const discarded = discardedTips(repoRoot, tip, commit);
  if (!discarded) return isSimilar();
  const files = Array.from(new Set([path, name]));
  const blobs = blobsOf(repoRoot, [tip, ...discarded], files);
  const now = blobs.get(`${tip}:${name}`);
  return now !== undefined && discarded.some((sha) => files.some((file) => {
    const before = blobs.get(`${sha}:${file}`);
    const then = before && linesSince(repoRoot, commit, path, lines, sha, file);
    return then && has(before === now ? then : moveLines(then, blobHunksOf(repoRoot, before, now)));
  }));
}
