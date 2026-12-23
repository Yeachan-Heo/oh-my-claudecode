/* global process */
// The one starter for command files on Windows. npm writes a .cmd shim beside every package bin, and gems and other installers
// write .cmd or .bat files. spawn cannot start those without a shell, so commandInvocation picks how each one runs: a shim that
// names a JavaScript file from a package's bin field runs through node, and any other .cmd or .bat runs through cmd.exe with
// every argument quoted. A program of any other kind runs as it is.
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readRegularFile } from './regular-file.mjs';

const COMMAND_FILE = /\.(?:cmd|bat)$/i;
const JAVASCRIPT_FILE = /\.(?:c|m)?js$/i;
// npm's shim names its script relative to its own directory: "%~dp0\..\prettier\bin\prettier.cjs" or "%dp0%\node_modules\...".
const SHIM_TARGET = /"%(?:~dp0|dp0%)\\([^"]+)"/gi;
// cmd.exe reads these even inside double quotes: a percent sign expands a variable, a bang does when delayed expansion is on
// (a registry setting), and a double quote ends the argument. A Windows file name cannot hold a double quote, so a path with one
// is refused as well. A control character is refused because it ends the command line.
const UNSAFE_FOR_CMD = /[\r\n\0"%!]/;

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

// The package bin script a .cmd shim starts, or null. A shim can name other files (node.exe), so every target is tried.
function binScriptOf(shim) {
  let text;
  try {
    text = readRegularFile(shim);
  } catch {
    return null;
  }
  for (const match of text.matchAll(SHIM_TARGET)) {
    const file = resolve(dirname(shim), ...match[1].split('\\'));
    if (JAVASCRIPT_FILE.test(file) && existsSync(file) && isPackageBin(file)) return file;
  }
  return null;
}

// One argument for cmd.exe. Inside double quotes cmd.exe reads & | < > ( ) ^ and spaces as text, so the argument is only quoted.
function quoteForCmd(arg) {
  if (UNSAFE_FOR_CMD.test(arg)) throw new Error(`cannot pass ${JSON.stringify(arg)} through cmd.exe`);
  return `"${arg}"`;
}

/**
 * How spawn starts a program with its arguments on this platform: `{ file, args, windowsVerbatimArguments }`, to pass to spawn as
 * they are. Throws, before anything starts, when a .cmd or .bat path or argument holds a character cmd.exe would read.
 */
export function commandInvocation(program, args, { platform = process.platform, comspec = process.env.ComSpec || 'cmd.exe' } = {}) {
  if (platform !== 'win32' || !COMMAND_FILE.test(program)) return { file: program, args, windowsVerbatimArguments: false };
  const script = binScriptOf(program);
  if (script !== null) return { file: process.execPath, args: [script, ...args], windowsVerbatimArguments: false };
  const line = [program, ...args].map(quoteForCmd).join(' ');
  return { file: comspec, args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
}
