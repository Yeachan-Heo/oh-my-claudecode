/**
 * Expands the file name patterns of a shell word the way `sh` does before it starts a command.
 * Quoted characters are escaped with a backslash in the pattern, so they match only themselves.
 */

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const CHARACTER_CLASSES: Record<string, string> = {
  alnum: '\\p{L}\\p{N}', alpha: '\\p{L}', blank: ' \\t', cntrl: '\\p{Cc}', digit: '0-9', graph: '!-~', lower: '\\p{Ll}',
  print: ' -~', punct: '!-\\/:-@\\[-`\\{-~', space: '\\s', upper: '\\p{Lu}', xdigit: '0-9A-Fa-f',
};

const escapeForRegExp = (char: string): string => (/[\\^$.*+?()[\]{}|/]/.test(char) ? `\\${char}` : char);
/** A dash may only be escaped inside a class. */
const escapeInClass = (char: string): string => (char === '-' ? '\\-' : escapeForRegExp(char));

/** A bracket expression that starts at `start`, as a RegExp class; undefined when it has no end, so `[` is a plain character. */
function bracketExpression(part: string, start: number): { source: string; end: number } | undefined {
  let at = start + 1;
  const negated = part[at] === '!' || part[at] === '^';
  if (negated) at += 1;
  let source = '';
  for (let first = true; at < part.length; first = false) {
    const char = String.fromCodePoint(part.codePointAt(at)!);
    if (char === ']' && !first) return { source: `[${negated ? '^' : ''}${source}]`, end: at };
    const named = /^\[:([a-z]+):\]/.exec(part.slice(at));
    if (named && Object.hasOwn(CHARACTER_CLASSES, named[1]!)) {
      source += CHARACTER_CLASSES[named[1]!];
      at += named[0].length;
    } else if (char === '\\' && at + 1 < part.length) {
      const escaped = String.fromCodePoint(part.codePointAt(at + 1)!);
      source += escapeInClass(escaped);
      at += 1 + escaped.length;
    } else {
      const isRange = char === '-' && !first && part[at + 1] !== ']';
      source += isRange ? '-' : escapeInClass(char);
      at += char.length;
    }
  }
  return undefined;
}

/** One path component: the plain name, or a RegExp when the component is a pattern. */
function readComponent(part: string): string | RegExp {
  let source = '';
  let name = '';
  let isPattern = false;
  for (let at = 0; at < part.length; at += 1) {
    const char = part[at]!;
    const bracket = char === '[' ? bracketExpression(part, at) : undefined;
    if (char === '*' || char === '?' || bracket) {
      isPattern = true;
      source += char === '*' ? '.*' : char === '?' ? '.' : bracket!.source;
      if (bracket) at = bracket.end;
      continue;
    }
    if (char === '\\' && at + 1 < part.length) at += 1;
    const plain = String.fromCodePoint(part.codePointAt(at)!);
    at += plain.length - 1;
    name += plain;
    source += escapeForRegExp(plain);
  }
  if (!isPattern) return name;
  try {
    // A leading dot matches only a dot in the pattern.
    return new RegExp(`^${source.startsWith('\\.') ? '' : '(?!\\.)'}${source}$`, 'su');
  } catch {
    return name; // Such as a range whose ends are in the wrong order, which matches nothing.
  }
}

/** The existing paths a pattern stands for, sorted. None when it is no pattern or matches nothing, so the word stays as it is. */
export function expandShellGlob(cwd: string, pattern: string): string[] {
  const components = pattern.split('/').map(readComponent);
  if (!components.some(component => component instanceof RegExp)) return [];
  let paths = [''];
  for (const [index, component] of components.entries()) {
    const separator = index < components.length - 1 ? '/' : '';
    paths = paths.flatMap((path) => {
      if (typeof component === 'string') return [`${path}${component}${separator}`];
      try {
        const directory = path.startsWith('/') ? path : join(cwd, path);
        return readdirSync(directory).filter(name => component.test(name)).map(name => `${path}${name}${separator}`);
      } catch {
        return []; // Not a directory, or not readable.
      }
    });
  }
  return paths.filter(path => existsSync(path.startsWith('/') ? path : join(cwd, path))).sort();
}
