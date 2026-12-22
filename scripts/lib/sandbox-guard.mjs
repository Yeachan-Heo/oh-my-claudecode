// Guard of the sandbox tools (sandbox_run, sandbox_batch) in the PreToolUse hook (pre-tool-enforcer.mjs). A run is one program:
// bash text, or python or node code. The bash text goes through the Bash checks (the C1-08 intercept, the role profiles of
// role-bash-guard.mjs, and the shell checks, root search guard and careful mode of the Bash tool; the git guardrails are judged by
// git-guardrails.mjs, which the hooks.json matcher gives the sandbox tools too). A python or node
// program is refused when it imports a module on the deny list below. The deny list is a best-effort check of the text, not a
// boundary: a program can still build a name at run time from parts.
//
// Exports: SANDBOX_TOOL_PATTERN; sandboxRuns(toolName, toolInput) -> [{ language, code }]; sandboxImportDenial(language, code) -> reason | null.

// The sandbox tools of this server: the plugin's server (mcp__plugin_oh-my-claudecode_t__) or the bare server name t of a standalone
// server. A sandbox tool of another server is not ours to judge, in any guard that uses this pattern.
export const SANDBOX_TOOL_PATTERN = /^mcp__(plugin_oh-my-claudecode_)?t__sandbox_(run|batch)$/;

const PYTHON_DENIED = new Set(['subprocess', 'socket', 'ctypes', 'pty', 'multiprocessing', 'shutil', 'posix']);
// The os functions that start a process or replace the running one; `import os` alone stays allowed.
const OS_PROCESS_CALL = /\bos\s*\.\s*(system|popen|fork|forkpty|spawn\w*|exec\w*|posix_spawn\w*)\s*\(/;
const OS_PROCESS_IMPORT = /\bfrom\s+os\s+import\s+[^\n;#]*\b(system|popen|fork|forkpty|spawn\w*|exec\w*|posix_spawn\w*)\b/;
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
// A statement may share its line with others after `;`, and a line may end in CRLF, so both split the text.
function pythonModules(code) {
  const names = [];
  for (const line of code.split(/[\r\n;]/)) {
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
    if (denied !== undefined) return `[SANDBOX] python code imports ${denied.split('.')[0]}, which the sandbox refuses.`;
    if (OS_PROCESS_CALL.test(code) || OS_PROCESS_IMPORT.test(code)) return '[SANDBOX] python code starts a process through os, which the sandbox refuses.';
    return null;
  }
  if (language === 'node') {
    const denied = nodeModules(code).find((name) => NODE_DENIED.has(name.split('/')[0]));
    return denied === undefined ? null : `[SANDBOX] node code loads ${denied.split('/')[0]}, which the sandbox refuses.`;
  }
  return null;
}
