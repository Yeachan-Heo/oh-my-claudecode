'use strict';
// Start of a `claude` child process for a one-shot model call that has no tools, no hooks and no project settings.
// Shared by the provider advisor (provider-advisor.cjs), the session premise audit (session-audit-bundle.mjs --child) and
// the model check of the TDD guard (tdd-model-guard.mjs), which passes its own binary.
//
// Safety of the call: the environment is cleared of the provider, of every ANTHROPIC_* variable and of inherited team
// worker identity (OMC_TEAM_*), PATH has the generated provider shim directories removed, the hooks of OMC do not load
// (DISABLE_OMC=1), the native advisor tool is off, the child runs in an empty temporary directory (removed afterwards),
// there are no tools, no MCP servers, no slash commands and no user or project settings (`--setting-sources ""`), no
// session is written to disk, and plan mode is the second layer next to the lack of tools. The prompt goes to stdin; no
// shell is involved. The time limit kills the child with SIGKILL.
// Test seam: OMC_CLAUDE_CHILD_BIN names the binary instead of `claude` from PATH (the caller passes the environment);
// a caller that passes `binary` to runClaudeChild uses that path instead.
const { spawn } = require('node:child_process');
const { accessSync, closeSync, constants: fsConstants, mkdtempSync, openSync, readSync, rmSync, statSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { delimiter, join, resolve } = require('node:path');
const { stripOverrides, stripProviderEnv } = require('./env.cjs');
const { starterCommand, windowsPathDirs } = require('./settings.cjs');

// Limit of one call, in milliseconds (the audit reads a bundle of up to 120 000 characters in one call).
const CHILD_TIMEOUT_MS = 240000;

// Arguments of the safe call; the role goes in with --system-prompt and the model with --model when they are given, the prompt on stdin. maxTurns (optional) adds --max-turns,
// jsonSchema (optional) adds --json-schema, the shape the answer must have.
function safeCallArgs({ model, role, maxTurns, jsonSchema }) {
  return ['-p', ...(model ? ['--model', model] : []), '--tools', '', '--setting-sources', '', '--no-session-persistence', '--disable-slash-commands', '--output-format', 'json', '--permission-mode', 'plan', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', ...(role ? ['--system-prompt', role] : []), ...(maxTurns ? ['--max-turns', String(maxTurns)] : []), ...(jsonSchema ? ['--json-schema', JSON.stringify(jsonSchema)] : [])];
}

// A generated provider shim is never the real claude binary, wherever its directory is on PATH. Read only the header, so
// checking a large native executable does not load the whole file.
function isShimFile(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(200);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, count).toString('utf8').includes('Generated provider shim');
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// The inherited PATH value, whichever casing the environment uses (Windows commonly has `Path`).
function inheritedPath(env) {
  if (typeof env.PATH === 'string') return env.PATH;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH' && typeof env[key] === 'string') return env[key];
  }
  return undefined;
}

// PATH entries without a generated provider shim in `claude`. On Windows the entries are windowsPathDirs' (quotes removed, relative entries such as "." skipped).
function childPath(env) {
  const dirs = process.platform === 'win32' ? windowsPathDirs({ PATH: inheritedPath(env) }) : String(inheritedPath(env) || '/usr/bin:/bin').split(delimiter).filter(Boolean);
  return dirs.filter((dir) => !isShimFile(join(dir, 'claude')));
}

// Environment of the child: the caller's environment without the provider, the overrides, every ANTHROPIC_* variable and
// inherited team worker identity, with the shim directories removed from PATH.
function childEnv(env) {
  const clean = stripProviderEnv(stripOverrides(env));
  for (const key of Object.keys(clean)) {
    if (/^ANTHROPIC_/.test(key) || /^OMC_TEAM_/.test(key)) delete clean[key];
  }
  clean.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = '1';
  clean.DISABLE_OMC = '1';
  const nextPath = childPath(clean).join(delimiter);
  for (const key of Object.keys(clean)) {
    if (key.toUpperCase() === 'PATH') delete clean[key];
  }
  clean.PATH = nextPath;
  return clean;
}

function isExecutableFile(file) {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform !== 'win32') accessSync(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// The claude binary: the test seam, otherwise the first executable, non-shim `claude` on PATH.
function childBinary(env) {
  const explicit = String(env.OMC_CLAUDE_CHILD_BIN || '').trim();
  if (explicit) return explicit;
  // Windows: the program carries its extension; every directory is searched for claude.exe before any claude.cmd (the extensionless npm script is not a program).
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
  for (const name of names) {
    for (const dir of childPath(env)) {
      const candidate = resolve(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return 'claude';
}

// Starts the child with the prompt written to its stdin and returns it. The caller collects stdout and stderr.
function startChild({ binary, args, env, cwd, prompt }) {
  const invocation = starterCommand(binary, args, { env });
  const child = spawn(invocation.file, invocation.args, { stdio: ['pipe', 'pipe', 'pipe'], env, cwd });
  child.stdin.on('error', () => { /* the child closed stdin before the write ended: the result comes in the exit */ });
  child.stdin.end(prompt);
  return child;
}

// One complete call in an empty temporary directory. Resolves { code, signal, stdout, stderr, timedOut, error } and never
// rejects: a start error is in `error`, the caller decides what it means. `binary` replaces the claude executable of childBinary.
function runClaudeChild({ env, role, model, prompt, timeoutMs = CHILD_TIMEOUT_MS, binary = childBinary(env), maxTurns, jsonSchema }) {
  return new Promise((resolve) => {
    let workDir;
    let cleanEnv;
    try {
      workDir = mkdtempSync(join(tmpdir(), 'claude-child-'));
      cleanEnv = childEnv(env);
    } catch (error) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, error: error.code || error.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let child = null;
    let timer = null;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rmSync(workDir, { recursive: true, force: true });
      resolve({ stdout, stderr, timedOut, ...result });
    };
    try {
      child = startChild({ binary: binary === 'claude' ? childBinary(env) : binary, args: safeCallArgs({ model, role, maxTurns, jsonSchema }), env: cleanEnv, cwd: workDir, prompt });
    } catch (error) {
      done({ code: null, signal: null, error: error.code || error.message });
      return;
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already ended */ }
    }, timeoutMs);
    child.on('error', (error) => done({ code: null, signal: null, error: error.code || error.message }));
    child.on('close', (code, signal) => done({ code, signal, error: null }));
  });
}

module.exports = { CHILD_TIMEOUT_MS, safeCallArgs, childEnv, childBinary, startChild, runClaudeChild };
