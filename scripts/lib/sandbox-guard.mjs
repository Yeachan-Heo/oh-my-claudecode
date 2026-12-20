// Guard of the sandbox tools (sandbox_run, sandbox_batch) in the PreToolUse hook (pre-tool-enforcer.mjs). A run is one program:
// bash text, or python or node code. The bash text goes through the Bash rules (C1-08 intercept, and the role profiles of
// role-bash-guard.mjs). A python or node program is refused when it imports a module on the deny list below. The deny list is
// a best-effort check of the text, not a boundary: a program can still build a name at run time from parts.
//
// Exports: SANDBOX_TOOL_PATTERN; sandboxRuns(toolName, toolInput) -> [{ language, code }]; sandboxImportDenial(language, code) -> reason | null.

export const SANDBOX_TOOL_PATTERN = /(^|__)sandbox_(run|batch)$/;

const PYTHON_DENIED = new Set(['subprocess', 'socket', 'ctypes', 'pty', 'multiprocessing', 'shutil']);
const NODE_DENIED = new Set(['child_process', 'cluster', 'worker_threads', 'net', 'dgram', 'tls']);

// The runs of one call: sandbox_run has one program; sandbox_batch has one bash command per entry of commands.
export function sandboxRuns(toolName, toolInput) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (/(^|__)sandbox_run$/.test(toolName)) {
    return [{ language: String(input.language ?? ''), code: typeof input.code === 'string' ? input.code : '' }];
  }
  if (/(^|__)sandbox_batch$/.test(toolName)) {
    const commands = Array.isArray(input.commands) ? input.commands : [];
    return commands.filter((command) => typeof command === 'string').map((code) => ({ language: 'bash', code }));
  }
  return [];
}

// The module names a python program imports: `import a.b, c`, `from a.b import x`, and the names given to __import__ or import_module.
function pythonModules(code) {
  const names = [];
  for (const line of code.split('\n')) {
    const from = /^\s*from\s+([\w.]+)\s+import\b/.exec(line);
    if (from) names.push(from[1]);
    const plain = /^\s*import\s+(.+)$/.exec(line);
    if (plain) {
      for (const part of plain[1].split(',')) {
        const name = /^\s*([\w.]+)/.exec(part);
        if (name) names.push(name[1]);
      }
    }
  }
  for (const dynamic of code.matchAll(/(?:__import__|import_module)\(\s*['"]([\w.]+)['"]/g)) names.push(dynamic[1]);
  return names;
}

// The module names a node program loads: require('x'), import ... from 'x', import 'x', import('x'), with an optional node: prefix.
function nodeModules(code) {
  const names = [];
  for (const match of code.matchAll(/(?:require\s*\(\s*|from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)) {
    names.push(match[1].replace(/^node:/, ''));
  }
  return names;
}

// The reason that refuses a python or node program, or null. Bash is not judged here.
export function sandboxImportDenial(language, code) {
  if (language === 'python') {
    const denied = pythonModules(code).find((name) => PYTHON_DENIED.has(name.split('.')[0]));
    return denied === undefined ? null : `[SANDBOX] python code imports ${denied.split('.')[0]}, which the sandbox refuses.`;
  }
  if (language === 'node') {
    const denied = nodeModules(code).find((name) => NODE_DENIED.has(name.split('/')[0]));
    return denied === undefined ? null : `[SANDBOX] node code loads ${denied.split('/')[0]}, which the sandbox refuses.`;
  }
  return null;
}
