#!/usr/bin/env node
/* global AbortSignal, console, fetch, process, setTimeout */
/**
 * Owner probe for `omc --headroom` on a subscription login. Not run in CI: it needs a logged-in
 * Claude Code session, a `headroom` program on PATH and one MCP server configured in --mcp-config.
 *
 *   node scripts/probe-headroom.mjs --mcp-config <file.json> [--port 8787]
 *
 * It starts the proxy with a log in a temporary directory, then sends `claude -p "say ok"` through it
 * with the subscription login (ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN are removed for this run).
 * Opening result: reply `ok`, a /v1/messages line in the proxy log, and no 400 or 422 status in it
 * (tool search survives the proxy). Closing result: a 401, or a 400 followed by a retry without tool
 * search. The closing result means `--headroom` must keep refusing subscription logins, which is
 * what this tree does by default. The probe prints the reply and the match counts only, never the
 * key, the token, or the proxy log itself.
 */

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const port = Number(flag('--port') ?? 8787);
const mcpConfig = flag('--mcp-config');
if (!mcpConfig || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('usage: node scripts/probe-headroom.mjs --mcp-config <file.json> [--port 8787]');
  process.exit(2);
}

hardenWindowsExeSearch();

const env = { ...process.env, HEADROOM_BEACON: 'off' };
delete env.ANTHROPIC_API_KEY;
delete env.ANTHROPIC_AUTH_TOKEN;
delete env.ANTHROPIC_BASE_URL;

const dir = mkdtempSync(join(tmpdir(), 'omc-headroom-probe-'));
const logPath = join(dir, 'proxy.log');
const proxy = spawn('headroom', ['proxy', '--host', '127.0.0.1', '--port', String(port), '--mode', 'cache'], {
  env,
  stdio: ['ignore', openSync(logPath, 'a'), openSync(logPath, 'a')],
});
let proxyFailed = false;
proxy.on('error', () => { proxyFailed = true; });

async function healthy() {
  for (let i = 0; i < 50 && !proxyFailed; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
      await response.body?.cancel();
      if (response.status === 200) return true;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => { setTimeout(resolve, 200); });
  }
  return false;
}

let exitCode = 1;
try {
  if (!(await healthy())) {
    console.error('probe: the proxy did not answer GET /health 200; check that headroom is on PATH.');
  } else {
    const claude = spawnSync('claude', ['-p', 'say ok', '--mcp-config', mcpConfig], {
      env: {
        ...env,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
        OMC_ALLOW_LOOPBACK_PROXY_PORT: String(port),
        OMC_PROXY_TRANSPARENT: '1',
      },
      encoding: 'utf8',
      timeout: 180_000,
    });
    const reply = (claude.stdout ?? '').trim();
    const log = readFileSync(logPath, 'utf8');
    const messageLines = log.split('\n').filter((line) => line.includes('/v1/messages'));
    const rejected = log.split('\n').filter((line) => /\b(400|422)\b/.test(line)).length;
    console.log(`reply: ${reply.slice(0, 200)}`);
    console.log(`claude exit: ${claude.status}`);
    console.log(`proxy log /v1/messages lines: ${messageLines.length}`);
    console.log(`proxy log 400/422 lines: ${rejected}`);
    const opening = reply === 'ok' && messageLines.length > 0 && rejected === 0;
    console.log(opening ? 'result: opening (tool search survives the proxy)' : 'result: not the opening result; read the closing rule in the header');
    exitCode = opening ? 0 : 1;
  }
} finally {
  proxy.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
}
process.exit(exitCode);
