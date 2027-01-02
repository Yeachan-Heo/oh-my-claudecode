/* global process */
// The one starter for command files on Windows. npm writes a .cmd shim beside every package bin, and gems and other installers
// write .cmd or .bat files. spawn cannot start those without a shell, so commandInvocation picks how each one runs: a shim that
// names a package bin script runs through node (a JavaScript file, or a file without an extension whose first line is a node
// shebang, as oxfmt and biome ship), a shim whose line passes only %* to a native .exe other than node.exe runs that .exe as it is
// (a package bin written as an .exe, as the claude package ships), and any other .cmd or .bat runs through cmd.exe with every argument quoted,
// unless the caller asks for literal words to go bare (bareWords).
// A program of any other kind runs as it is.
import { Buffer } from 'node:buffer';
import { closeSync, existsSync, readSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { openRegularFile, readRegularFile } from './regular-file.mjs';

const COMMAND_FILE = /\.(?:cmd|bat)$/i;
const PATH_EXTENSIONS = ['.com', '.exe', '.bat', '.cmd'];
const HAS_PATH_EXTENSION = /\.(?:com|exe|bat|cmd)$/i;
const JAVASCRIPT_FILE = /\.(?:c|m)?js$/i;
// Only the node interpreter itself, with no flags. Another interpreter (ts-node, vite-node) or a flag (env -S node --flag) would be
// lost on the node route, so such a bin keeps the shim's own route.
const NODE_SHEBANG = /^#!\s*(?:\S*\/)?(?:env\s+(?:-S\s+)?)?node\s*$/;
// npm's shim names its script relative to its own directory: "%~dp0\..\prettier\bin\prettier.cjs" or "%dp0%\node_modules\...".
const SHIM_TARGET = /"%(?:~dp0|dp0%)\\([^"]+)"/gi;
const EXECUTABLE_FILE = /\.exe$/i;
// What may follow the .exe on its shim line: only %*. Fixed arguments before it would be lost when the .exe runs directly, so such a line keeps cmd.exe.
const ARGUMENTS_ONLY = /^\s*%\*\s*$/;
// npm's shim runs node.exe beside it before the bin, so that target is not the bin of the package.
const NODE_EXE = /(^|[\\/])node\.exe$/i;
// cmd.exe reads these even inside double quotes: a percent sign expands a variable, a bang does when delayed expansion is on
// (a registry setting), and a double quote ends the argument. A Windows file name cannot hold a double quote, so a path with one
// is refused as well. A line break or a NUL is refused too, since it ends the command line. The message names the character only,
// never the text, since the text may be a prompt.
// A literal word: cmd.exe reads none of these characters, so with bareWords it goes to cmd.exe without quotes.
const BARE_WORD = /^[A-Za-z0-9._-]+$/;
const UNSAFE_FOR_CMD = [
  [/[\r\n]/, 'a line break'],
  [/\0/, 'a NUL character'],
  [/"/, 'a double quote'],
  [/%/, 'a percent sign'],
  [/!/, 'a bang'],
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readJsonOrNull(path) {
  try {
    return JSON.parse(readRegularFile(path));
  } catch {
    return null;
  }
}

// The nearest package.json above the file names it in its bin field, as a path or as one value of a map of names to paths.
function isPackageBin(file) {
  let dir = dirname(file);
  for (;;) {
    const manifestPath = join(dir, 'package.json');
    if (existsSync(manifestPath)) {
      const bin = readJsonOrNull(manifestPath)?.bin;
      const paths = typeof bin === 'string' ? [bin] : isPlainObject(bin) ? Object.values(bin) : [];
      return paths.some((path) => typeof path === 'string' && resolve(dir, path) === file);
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

// The first line of a file, read from its head only: a bin script may be a large native executable.
function firstLineOf(path) {
  const fd = openRegularFile(path);
  try {
    const head = Buffer.alloc(256);
    const length = readSync(fd, head, 0, head.length, 0);
    return head.toString('utf8', 0, length).split('\n', 1)[0];
  } finally {
    closeSync(fd);
  }
}

// A bin script runs through node when its name is JavaScript, or when it has no extension and its first line is a node shebang.
function isNodeScript(file) {
  if (JAVASCRIPT_FILE.test(file)) return true;
  if (extname(file) !== '') return false;
  try {
    return NODE_SHEBANG.test(firstLineOf(file));
  } catch {
    return false;
  }
}

/** The package bin script a .cmd shim starts, or null. A shim can name other files (node.exe), so every target is tried. */
export function binScriptOf(shim) {
  let text;
  try {
    text = readRegularFile(shim);
  } catch {
    return null;
  }
  for (const match of text.matchAll(SHIM_TARGET)) {
    const file = resolve(dirname(shim), ...match[1].split('\\'));
    if (existsSync(file) && isPackageBin(file) && isNodeScript(file)) return file;
  }
  return null;
}

// The native .exe a .cmd shim starts, other than node.exe: the first existing one its line names with only %* after it, or null when none.
function binExecutableOf(shim) {
  let text;
  try {
    text = readRegularFile(shim);
  } catch {
    return null;
  }
  for (const line of text.split(/\r?\n/)) {
    for (const match of line.matchAll(SHIM_TARGET)) {
      const file = resolve(dirname(shim), ...match[1].split('\\'));
      const rest = line.slice(match.index + match[0].length);
      if (EXECUTABLE_FILE.test(file) && !NODE_EXE.test(file) && ARGUMENTS_ONLY.test(rest) && existsSync(file)) return file;
    }
  }
  return null;
}

// One argument for cmd.exe. Inside double quotes cmd.exe reads & | < > ( ) ^ and spaces as text, so the argument is only quoted.
// The program that receives the line reads a backslash right before the closing quote as an escaped quote, so that run is doubled.
function quoteForCmd(arg) {
  const found = UNSAFE_FOR_CMD.filter(([pattern]) => pattern.test(arg)).map(([, name]) => name);
  if (found.length > 0) throw new Error(`cannot pass an argument through cmd.exe: it holds ${found.join(', ')}`);
  return `"${arg.replace(/\\+$/, (run) => run + run)}"`;
}

/**
 * How spawn starts a program with its arguments on this platform: `{ file, args, windowsVerbatimArguments }`, to pass to spawn as
 * they are. A shim whose line passes only %* to a native .exe starts that .exe with the arguments unchanged. Throws, before anything starts, when a
 * .cmd or .bat path or argument holds a character cmd.exe would read, which only the cmd.exe route reads.
 * With bareWords, an argument that matches BARE_WORD goes to cmd.exe without quotes; the program path is always quoted, and any other
 * argument is quoted as before.
 */
export function commandInvocation(program, args, { platform = process.platform, comspec = process.env.ComSpec || 'cmd.exe', bareWords = false } = {}) {
  if (platform !== 'win32' || !COMMAND_FILE.test(program)) return { file: program, args, windowsVerbatimArguments: false };
  const script = binScriptOf(program);
  if (script !== null) return { file: process.execPath, args: [script, ...args], windowsVerbatimArguments: false };
  const executable = binExecutableOf(program);
  if (executable !== null) return { file: executable, args, windowsVerbatimArguments: false };
  const line = [quoteForCmd(program), ...args.map((arg) => (bareWords && BARE_WORD.test(arg) ? arg : quoteForCmd(arg)))].join(' ');
  return { file: comspec, args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
}

// The absolute file a command name starts on Windows. A name that already ends in .com, .exe, .bat or .cmd is looked for as it is in every
// PATH entry first; then each PATH entry is tried with each of those extensions added, in that order. A PATH entry may be wrapped in double
// quotes, as Windows allows. Null when no entry holds it.
export function findWindowsCommand(name, pathValue = process.env.PATH ?? '') {
  const dirs = pathValue
    .split(delimiter)
    .map((entry) => entry.replace(/^"(.*)"$/, '$1'))
    .filter((dir) => dir && isAbsolute(dir));
  const asIs = HAS_PATH_EXTENSION.test(name) ? firstExisting(dirs, [name]) : null;
  return asIs ?? firstExisting(dirs, PATH_EXTENSIONS.map((extension) => `${name}${extension}`));
}

function firstExisting(dirs, files) {
  for (const dir of dirs) {
    for (const file of files) {
      const candidate = join(dir, file);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}
