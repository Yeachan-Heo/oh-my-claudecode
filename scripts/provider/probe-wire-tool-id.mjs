#!/usr/bin/env node
/* global process, console, Buffer, URL, setTimeout, clearTimeout */
// Probe of the tool id mapping of the wire translation. Runs the real claude CLI with ANTHROPIC_BASE_URL on
// the provider gateway, whose model is served by a fake OpenAI chat-completions provider on 127.0.0.1. The fake
// answers the first request with a tool call whose id is call_abc, and checks that the next request carries a
// tool result for call_abc. Everything runs in a temporary HOME with a placeholder key; no account token is read
// and no real provider is contacted.
//   node scripts/provider/probe-wire-tool-id.mjs
// Prints "probe: ok" or "probe: <reason>" and exits 0 or 1.

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hardenWindowsExeSearch } from '../lib/windows-search.mjs';

hardenWindowsExeSearch();

const GATEWAY = fileURLToPath(new URL('./provider-proxy.mjs', import.meta.url));
const PROVIDER_KEY = 'PROBE-KEY-0123456789';
const CLAUDE_TIMEOUT_MS = 120000;

function runGateway(args, env) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [GATEWAY, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => done({ code, err }));
  });
}

const sandbox = mkdtempSync(join(tmpdir(), 'wire-probe-'));
const home = join(sandbox, 'home');
mkdirSync(home, { recursive: true });
const probeFile = join(sandbox, 'probe.txt');
writeFileSync(probeFile, 'PROBE-CONTENT\n');
const stateDir = join(sandbox, 'state');

const seen = { toolResult: false, mismatch: null };
const requests = [];

// What the gateway must send for this probe: the chat-completions path, the provider key as a bearer token and the probe model. Anything else is
// recorded and answered with 404, so a wrong path, key or model cannot look like a pass.
function mismatchOf(req, body) {
  if (body === null || typeof body !== 'object') return 'the request body is not a JSON object';
  if (req.url !== '/chat/completions') return `path ${req.url} is not /chat/completions`;
  if (req.headers.authorization !== `Bearer ${PROVIDER_KEY}`) return 'the bearer key is not the profile key';
  if (body.model !== 'probe-model') return `model ${body.model} is not probe-model`;
  return null;
}

const fake = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* reported by mismatchOf */ }
    const mismatch = mismatchOf(req, body);
    if (mismatch) {
      seen.mismatch ??= mismatch;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: mismatch } }));
      return;
    }
    requests.push(body);
    const messages = body.messages ?? [];
    const toolResult = messages.some((m) => m.role === 'tool' && m.tool_call_id === 'call_abc' && String(m.content).includes('PROBE-CONTENT'));
    if (toolResult) seen.toolResult = true;
    const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const id = `chatcmpl-${requests.length}`;
    // The first turn has no tool result yet: the fake asks for the tool call, every later turn answers in text.
    if (!messages.some((m) => m.role === 'tool')) {
      send({ id, choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'Read', arguments: JSON.stringify({ file_path: probeFile }) } }] }, finish_reason: null }] });
      send({ id, choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
    } else {
      send({ id, choices: [{ delta: { content: 'PROBE-DONE' }, finish_reason: null }] });
      send({ id, choices: [{ delta: {}, finish_reason: 'stop' }] });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((done) => fake.listen(0, '127.0.0.1', done));
const providerUrl = `http://127.0.0.1:${fake.address().port}`;

const keyFile = join(sandbox, 'key');
writeFileSync(keyFile, `${PROVIDER_KEY}\n`, { mode: 0o600 });
const profilesFile = join(sandbox, 'providers.jsonc');
const model = { id: 'probe-model', wireApi: 'chat-completions' };
writeFileSync(profilesFile, JSON.stringify({ defaultProfile: 'probe', profiles: { probe: { baseUrl: providerUrl, apiKey: { file: keyFile }, models: { opus: model, sonnet: model, haiku: model } } } }), { mode: 0o600 });

const gatewayEnv = { PATH: process.env.PATH, HOME: home, OMC_PROVIDER_PROFILES_FILE: profilesFile };
let result;
let stopFailure = null;
try {
  const started = await runGateway(['start', '--profile', 'probe', '--state-dir', stateDir, '--port', '0', '--client-token', 'none'], gatewayEnv);
  if (started.code !== 0) throw new Error(`gateway did not start (exit ${started.code})${started.err.trim() ? `: ${started.err.trim().slice(-500)}` : ''}`);
  const port = Number(readFileSync(join(stateDir, 'proxy.port'), 'utf8'));

  const claude = await new Promise((done) => {
    const child = spawn(process.env.CLAUDE_BIN ?? 'claude', ['-p', 'Read probe.txt and answer PROBE-DONE', '--allowedTools', 'Read', '--model', model.id], {
      cwd: sandbox,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
        ANTHROPIC_API_KEY: 'probe-placeholder',
        ANTHROPIC_MODEL: model.id,
        // Auxiliary requests of claude go to the probe model too, so each one reaches the fake and is checked against the expectation.
        ANTHROPIC_SMALL_FAST_MODEL: model.id,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model.id,
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), CLAUDE_TIMEOUT_MS);
    // A missing binary (ENOENT) is an error event, not an exit: without this listener the probe would crash and skip its cleanup.
    child.on('error', (e) => {
      clearTimeout(timer);
      done({ code: null, error: e.code ?? e.message, out });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, error: null, out });
    });
  });

  if (claude.error) result = `claude could not be started (${claude.error})`;
  else if (seen.mismatch) result = `provider request not as expected: ${seen.mismatch}`;
  else if (claude.code === null) result = 'claude did not finish within the time limit';
  else if (claude.code !== 0) result = `claude exited with ${claude.code}`;
  else if (!seen.toolResult) result = `tool result for call_abc not seen (${requests.length} provider requests)`;
  else if (!claude.out.includes('PROBE-DONE')) result = 'claude did not print PROBE-DONE';
  else result = 'ok';
} catch (error) {
  result = error.message;
} finally {
  // Stop is idempotent and always runs: the gateway is a detached daemon that never stops on its own.
  const stopped = await runGateway(['stop', '--state-dir', stateDir], gatewayEnv);
  if (stopped.code !== 0) stopFailure = `gateway stop failed (exit ${stopped.code})${stopped.err.trim() ? `: ${stopped.err.trim().slice(-300)}` : ''}`;
  await new Promise((done) => fake.close(done));
  // A failed stop leaves the state directory in place, so the gateway can be stopped by hand.
  if (stopFailure === null) rmSync(sandbox, { recursive: true, force: true });
}

const outcome = stopFailure === null ? result : `${result}; ${stopFailure}; state kept in ${sandbox}`;
console.log(`probe: ${outcome}`);
process.exitCode = outcome === 'ok' ? 0 : 1;
