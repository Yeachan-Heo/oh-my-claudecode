/**
 * The production core of the A2A server: one isolated `claude -p` run per message. The run reads only (Read, Grep, Glob), has no
 * MCP servers, and asks no question: it runs with dontAsk, so a tool it may not use is denied and listed in
 * permission_denials. A denial means the run needs an owner decision, so the task is input-required.
 */

import { spawn } from 'node:child_process';
import type { A2aCore } from './server.js';

const CLAUDE_ARGS = [
  '-p',
  '--output-format',
  'json',
  '--tools',
  'Read,Grep,Glob',
  '--disallowedTools',
  'mcp__*',
  '--strict-mcp-config',
  '--permission-mode',
  'dontAsk',
  '--max-turns',
  '5',
];

interface ClaudeJson {
  result?: unknown;
  is_error?: unknown;
  permission_denials?: unknown;
}

/** Runs `claude -p` with the message on stdin and returns its reply. A failed run throws. */
export function claudeCore(env: NodeJS.ProcessEnv = process.env): A2aCore {
  return ({ text }) =>
    new Promise((resolve, reject) => {
      const child = spawn('claude', CLAUDE_ARGS, { env, stdio: ['pipe', 'pipe', 'ignore'] });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new Error(`claude exited with ${code}`));
          return;
        }
        let parsed: ClaudeJson;
        try {
          parsed = JSON.parse(stdout) as ClaudeJson;
        } catch {
          reject(new Error('claude did not print JSON'));
          return;
        }
        if (parsed.is_error === true || typeof parsed.result !== 'string') {
          reject(new Error('claude returned an error'));
          return;
        }
        const denials = Array.isArray(parsed.permission_denials) ? parsed.permission_denials.length : 0;
        resolve({ text: parsed.result, inputRequired: denials > 0 });
      });
      child.stdin.end(text);
    });
}
