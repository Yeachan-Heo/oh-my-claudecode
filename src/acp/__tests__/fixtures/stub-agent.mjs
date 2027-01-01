/* global process, setTimeout */
// Test fixture: a minimal ACP agent that speaks NDJSON JSON-RPC over stdio.
// Options (argv): --proto N (protocol version, default 1), --no-load (no loadSession),
// --mode pong|large|write|block, --kind K (tool call kind for write/block), --out FILE
// (written when write permission is granted), --log FILE (one line per event),
// --delay-ms N (first prompt waits N ms, then answers), --mode silent (never answers initialize),
// --mode crash (writes to stderr and exits during the prompt), --mode refuse (answers with stopReason refusal),
// --log-keys (with --log: one `keys` line with the *_API_KEY variables of its environment),
// --model-option (offers a model config option, which rejects a model[effort] name with -32602 as the Codex adapter does),
// --set-model (answers session/set_model). Both reject the model "nope". Without --set-model, session/set_model answers -32601.
// --effort-model (with --set-model: session/set_model accepts only a model[effort] name; any other name is an internal error, -32603).
// --mode markdown (a line of agent text in two chunks, then a quote line), --mode control (text with an ESC clear-screen sequence),
// --mode hang (never answers a prompt and ignores session/cancel), --mode die-at-new (exits without answering session/new).
// A prompt whose text is "break" gets a JSON-RPC error.
import { appendFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const at = args.indexOf(name);
  return at === -1 ? fallback : args[at + 1];
};
const proto = Number(opt('--proto', '1'));
const mode = opt('--mode', 'pong');
const kind = opt('--kind', 'edit');
const outFile = opt('--out', null);
const logFile = opt('--log', null);
const delayMs = Number(opt('--delay-ms', '0'));
const capabilities = proto >= 2 ? { loadSession: false } : { loadSession: !args.includes('--no-load') };
const configOptions = args.includes('--model-option') ? [{ id: 'model', category: 'model', type: 'select' }] : undefined;

const record = (line) => {
  if (logFile) appendFileSync(logFile, `${line}\n`);
};
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
record(`pid ${process.pid}`);
record(`cwd ${process.cwd()}`);
if (args.includes('--log-keys')) {
  record(`keys ${JSON.stringify(Object.entries(process.env).filter(([name]) => name.endsWith('_API_KEY')))}`);
}

let nextRequestId = 1000;
const awaitingClient = new Map();
let promptCount = 0;

function update(sessionId, text) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  });
}

function askPermission(sessionId) {
  const id = nextRequestId++;
  record('permission requested');
  send({
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: 't1', kind, title: 'write file' },
      options: [
        { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
        { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
      ],
    },
  });
  return new Promise((resolve) => awaitingClient.set(id, resolve));
}

async function prompt(params) {
  promptCount += 1;
  const text = (params.prompt ?? []).map((block) => block.text ?? '').join('');
  record(`prompt ${text}`);
  if (promptCount === 1 && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (mode === 'hang') return new Promise(() => undefined);
  if (mode === 'markdown') {
    update(params.sessionId, '* Runn');
    update(params.sessionId, 'ing the tests...\n> quote');
    return { stopReason: 'end_turn' };
  }
  if (mode === 'control') {
    update(params.sessionId, '\u001b[2Jhi there');
    return { stopReason: 'end_turn' };
  }
  if (mode === 'crash') {
    process.stderr.write('stub-boom\n');
    setTimeout(() => process.exit(3), 200);
    return new Promise(() => undefined);
  }
  if (mode === 'refuse') {
    update(params.sessionId, 'no');
    return { stopReason: 'refusal' };
  }
  if (mode === 'large') {
    update(params.sessionId, 'x'.repeat(70 * 1024 * 1024));
    return { stopReason: 'end_turn' };
  }
  if (mode === 'write' || mode === 'block') {
    const response = await askPermission(params.sessionId);
    const outcome = response.result?.outcome ?? response.error ?? {};
    record(`permission ${JSON.stringify(outcome)}`);
    if (outcome.outcome === 'selected' && outcome.optionId === 'allow' && outFile) {
      writeFileSync(outFile, 'written');
    }
    if (outcome.outcome === 'cancelled') return { stopReason: 'cancelled' };
  }
  update(params.sessionId, 'pong');
  return { stopReason: 'end_turn' };
}

function handleRequest(message) {
  const { id, method, params } = message;
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  const fail = (code, text) => send({ jsonrpc: '2.0', id, error: { code, message: text } });
  switch (method) {
    case 'initialize':
      if (mode === 'silent') return;
      reply({ protocolVersion: proto, agentCapabilities: capabilities });
      return;
    case 'session/new':
      record(`session cwd ${params.cwd}`);
      if (mode === 'die-at-new') process.exit(1);
      reply({ sessionId: 'agent-s1', configOptions });
      return;
    case 'session/load':
      if (!capabilities.loadSession) break;
      record(`load ${params.sessionId}`);
      reply({ configOptions });
      return;
    case 'session/resume':
      if (proto < 2) break;
      record(`resume ${params.sessionId}`);
      reply({ configOptions });
      return;
    case 'session/set_model':
      if (!args.includes('--set-model')) break;
      record(`set_model ${params.modelId}`);
      if (params.modelId === 'nope') return fail(-32602, 'unknown model');
      if (args.includes('--effort-model') && !/\[[^\]]+\]$/.test(params.modelId)) {
        return fail(-32603, 'the model needs an effort: model[effort]');
      }
      reply({});
      return;
    case 'session/set_config_option':
      if (!configOptions) break;
      record(`config ${params.configId} ${params.value}`);
      if (params.value === 'nope') return fail(-32602, 'unknown model');
      if (/\[[^\]]+\]$/.test(params.value)) return fail(-32602, 'a model[effort] name is not a config option value');
      reply({ configOptions });
      return;
    case 'session/prompt': {
      const text = (params.prompt ?? []).map((block) => block.text ?? '').join('');
      if (text === 'break') return fail(-32000, 'model overloaded');
      prompt(params).then((result) => reply(result));
      return;
    }
    default:
      break;
  }
  fail(-32601, `method not found: ${method}`);
}

function handleMessage(message) {
  if (message.id !== undefined && message.method) {
    handleRequest(message);
    return;
  }
  if (message.id !== undefined) {
    const resolve = awaitingClient.get(message.id);
    awaitingClient.delete(message.id);
    if (resolve) resolve(message);
    return;
  }
  if (message.method === 'session/cancel') record('cancel');
}

let buffered = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  let at = buffered.indexOf('\n');
  while (at !== -1) {
    const line = buffered.slice(0, at);
    buffered = buffered.slice(at + 1);
    if (line.trim()) handleMessage(JSON.parse(line));
    at = buffered.indexOf('\n');
  }
});
process.stdin.on('end', () => process.exit(0));
