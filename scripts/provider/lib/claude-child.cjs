/* global require, module, process, setTimeout, clearTimeout */
'use strict';
// Launcher of one `claude -p` child for a hook decision (the model check of the TDD guard). The prompt goes to stdin and the
// answer comes back in stdout (--output-format json). The child is a plain login call: no tools, no user or project settings,
// no MCP servers, no session on disk, and no ANTHROPIC_* variable from the caller, so the login token never meets a foreign
// address. DISABLE_OMC=1 keeps the OMC hooks of the child off, so a hook that calls the child is not called again by it.
// The child is killed with SIGKILL when timeoutMs runs out; the result then has timedOut true.
const { spawn } = require('node:child_process');

const CLAUDE_ARGS = [
  '-p',
  '--tools', '',
  '--setting-sources', '',
  '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
  '--no-session-persistence',
  '--disable-slash-commands',
  '--permission-mode', 'plan',
  '--output-format', 'json',
];

function childEnv(env) {
  const clean = { ...env };
  for (const key of Object.keys(clean)) if (key.startsWith('ANTHROPIC_')) delete clean[key];
  clean.DISABLE_OMC = '1';
  return clean;
}

/**
 * Runs one child and resolves with { code, signal, stdout, stderr, timedOut, error }; it never rejects.
 * `args` are added after the call arguments (for example --system-prompt <text>); `binary` is the claude executable.
 */
function runClaudeChild({ binary = 'claude', args = [], prompt = '', timeoutMs, env = process.env, cwd = process.cwd() }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve({ code: null, signal: null, stdout, stderr, timedOut: false, error: null, ...result });
    };
    let child;
    try {
      child = spawn(binary, [...CLAUDE_ARGS, ...args], { cwd, env: childEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      finish({ error });
      return;
    }
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already ended */ }
      finish({ signal: 'SIGKILL', timedOut: true });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => { /* the child closed stdin early: its exit code decides */ });
    child.on('error', (error) => finish({ error }));
    child.on('close', (code, signal) => finish({ code, signal }));
    child.stdin.end(prompt);
  });
}

module.exports = { runClaudeChild };
