/**
 * The syntax report for an edited file that has no lint command (auto-check.mjs).
 *
 * The parse errors are the ERROR nodes of the file's syntax tree, read by the symbol module of dist/ (the parser and its
 * language table are shared with the grep context). Each error gives its line, the function, method or class around it, and
 * the code of the line with a marker under the error column. ast-grep is an optional dependency of the plugin: when it does not
 * load, or dist/ is not built, there is no report and no error.
 */

import { readFileSync } from 'fs';
import { pathToFileURL } from 'url';
import { join, relative } from 'path';

const MAX_REPORTED = 5;
const LINE_CHARS = 200;

async function loadSymbolModule(pluginRoot) {
  try {
    return await import(pathToFileURL(join(pluginRoot, 'dist', 'features', 'enclosing-symbol', 'index.js')).href);
  } catch {
    return null;
  }
}

/** The report text for `file`, or null when the file has no parse error or the report cannot be made. */
export async function syntaxReport(file, { pluginRoot, cwd }) {
  const mod = await loadSymbolModule(pluginRoot);
  if (!mod) return null;

  const found = mod.syntaxErrorLines(file);
  if (found.status !== 'ok' || found.errors.length === 0) return null;

  const shown = found.errors.slice(0, MAX_REPORTED);
  const enclosing = mod.enclosingSymbols(file, [...new Set(shown.map(error => error.line))]);
  const source = readFileSync(file, 'utf-8').split('\n');
  const rows = shown.map(({ line, column }) => {
    const symbol = enclosing.status === 'ok' ? enclosing.symbols.get(line) : null;
    const where = symbol ? `, in ${symbol.kind} ${symbol.name}` : '';
    const text = (source[line - 1] ?? '').slice(0, LINE_CHARS);
    return `- line ${line}${where}:\n    ${text}\n    ${' '.repeat(column)}^`;
  });

  const count = found.errors.length;
  const name = relative(cwd, file) || file;
  const more = count > shown.length ? `\n(${count - shown.length} more)` : '';
  return `[SYNTAX CHECK] ${name} has ${count} syntax error${count === 1 ? '' : 's'}. Fix the syntax before going on.\n${rows.join('\n')}${more}`;
}
