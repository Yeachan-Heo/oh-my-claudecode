'use strict';
// Start of a `claude` child process for a one-shot model call that has no tools, no hooks and no project settings.
// Shared by the provider advisor (provider-advisor.cjs) and by the session premise audit (session-audit-bundle.mjs
// --child, D2-14); the later steps that call claude (session history, autonomous memory) use the same functions.
//
// Safety of the call: the environment is cleared of the provider and of every ANTHROPIC_* variable, the hooks of OMC do
// not load (DISABLE_OMC=1), the native advisor tool is off, the child runs in an empty temporary directory (removed
// afterwards), there are no tools, no MCP servers, no slash commands and no user or project settings
// (`--setting-sources ""`), no session is written to disk, and plan mode is the second layer next to the lack of tools.
// The prompt goes to stdin; no shell is involved. The time limit kills the child with SIGKILL.
// Test seam: OMC_CLAUDE_CHILD_BIN names the binary instead of `claude` from PATH (the caller passes the environment).
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { stripOverrides, stripProviderEnv } = require('./env.cjs');

// Limit of one call, in milliseconds (the audit reads a bundle of up to 120 000 characters in one call).
const CHILD_TIMEOUT_MS = 240000;

// Arguments of the safe call; the role goes in with --system-prompt, the prompt on stdin. maxTurns (optional) adds --max-turns,
// jsonSchema (optional) adds --json-schema, the shape the answer must have.
function safeCallArgs({ model, role, maxTurns, jsonSchema }) {
  const turns = maxTurns ? ['--max-turns', String(maxTurns)] : [];
  const schema = jsonSchema ? ['--json-schema', JSON.stringify(jsonSchema)] : [];
  return ['-p', '--model', model, '--tools', '', '--setting-sources', '', '--no-session-persistence', '--disable-slash-commands', '--output-format', 'json', '--permission-mode', 'plan', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--system-prompt', role, ...turns, ...schema];
}

// Environment of the child: the caller's environment without the provider, the overrides and every ANTHROPIC_* variable.
// The PATH is left to the caller (the advisor removes its shim directories from it).
function childEnv(env) {
  const clean = stripProviderEnv(stripOverrides(env));
  for (const key of Object.keys(clean)) if (/^ANTHROPIC_/.test(key)) delete clean[key];
  clean.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = '1';
  clean.DISABLE_OMC = '1';
  return clean;
}

// The claude binary: the test seam, otherwise `claude` from the PATH of the environment.
function childBinary(env) {
  return String(env.OMC_CLAUDE_CHILD_BIN || '').trim() || 'claude';
}

// Starts the child with the prompt written to its stdin and returns it. The caller collects stdout and stderr.
function startChild({ binary, args, env, cwd, prompt }) {
  const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'], env, cwd });
  child.stdin.on('error', () => { /* the child closed stdin before the write ended: the result comes in the exit */ });
  child.stdin.end(prompt);
  return child;
}

// One complete call in an empty temporary directory. Resolves { code, signal, stdout, stderr, timedOut, error } and never
// rejects: a start error is in `error`, the caller decides what it means.
function runClaudeChild({ env, role, model, prompt, timeoutMs = CHILD_TIMEOUT_MS, maxTurns, jsonSchema }) {
  return new Promise((resolve) => {
    const workDir = mkdtempSync(join(tmpdir(), 'claude-child-'));
    const cleanEnv = childEnv(env);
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
      child = startChild({ binary: childBinary(env), args: safeCallArgs({ model, role, maxTurns, jsonSchema }), env: cleanEnv, cwd: workDir, prompt });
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
