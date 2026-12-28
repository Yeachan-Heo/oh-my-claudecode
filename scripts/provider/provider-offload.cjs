#!/usr/bin/env node
'use strict';
// Offload worker: runs one task on a model tier of the profile, so that the files a task reads do not enter the context of the
// agent. The tasks are the built-in ones (BUILTIN_TASKS: summary, log-digest) and the profile's offload.tasks table; a task of the
// table with a built-in name replaces that built-in task whole. The request is one JSON object on stdin: {task, text, files, target}.
// The answer is one JSON line on stdout: {ok:true, kind, text, usage:{input, output}} or {ok:false, error}. With a built-in task, or
// with OMC_OFFLOAD_PROFILE set, a success also carries {host, model}: the host of the provider and the model id that received the call.
// Exit codes: 0 answered; 2 refused before any provider call (bad request, unknown task, a tier the profile does not define,
// a path that is refused); 1 the provider call, the ledger or the write failed.
// Kinds: summarize (files and a question), digest (a file with command output and a question; names, numbers, paths and
// error lines are kept as written), generate (a template file, a specification, and a target file that is written atomically).
// Known secret shapes in the files are masked before they reach the provider (maskFile); generate refuses such a file, so that the
// marker is never written into a target.
// Paths follow the advisor input checks (verifyPath): real path under the project root, no .git, .claude or .omc component,
// no key files. A target is checked by verifyTarget (advisor-input.cjs): the same checks on the resolved directory and name.
// Each call is one line in <stateDir>/offload/ledger.jsonl (cost, no text). The worker has its own limit of 120 s per call.
// Calls go through callModel (lib/model-call.cjs): the wire format of the tier, the key of the profile, no gateway.
// The idea (a tool reads the files and the cost of the worker is explicit) follows rtk docs/guide/pipelines/tasks.md (Apache-2.0).
const { randomBytes } = require('node:crypto');
const { appendFileSync, chmodSync, closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } = require('node:fs');
const { dirname } = require('node:path');
const { loadProfile, statePath } = require('./lib/profile.cjs');
const { callModel } = require('./lib/model-call.cjs');
const { maskFileSecrets, verifyPath, verifyTarget } = require('./lib/advisor-input.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');

hardenWindowsExeSearch();

const CALL_TIMEOUT_MS = 120000;
const MAX_TOKENS = { summarize: 1024, digest: 1024, generate: 8192 };
// The files of a built-in task are limited together to this many bytes; once they are used up, the next file is refused.
const BUILTIN_FILE_BYTES = 400000;
// The built-in tasks use haiku, or sonnet in a profile without haiku.
const BUILTIN_TASKS = {
  summary: { kind: 'summarize', model: 'haiku', temperature: null, instructions: '', maxFileBytes: BUILTIN_FILE_BYTES, maxResultChars: 4000 },
  'log-digest': { kind: 'digest', model: 'haiku', temperature: null, instructions: '', maxFileBytes: BUILTIN_FILE_BYTES, maxResultChars: 4000 },
};
// A generate answer is written only when the model ended it itself: a cut or refused answer leaves the target as it was.
const COMPLETE_STOPS = new Set(['end_turn', 'stop_sequence']);
const SYSTEM = {
  summarize: 'Answer the question using only the files given. Be brief.',
  digest: 'Keep names, numbers, paths and error lines exactly as written. Drop repeated lines. Add no commentary.',
  generate: 'Write only the complete content of the target file, following the template. No commentary and no code fences.',
};

const refuse = (error) => ({ code: 2, answer: { ok: false, error } });
const fail = (error, usage) => ({ code: 1, answer: usage ? { ok: false, error, usage } : { ok: false, error } });

function readStdin() {
  return new Promise((done, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => done(data));
    process.stdin.on('error', reject);
  });
}

// The head of a file up to maxBytes; a cut never splits a UTF-8 sequence, and the cut is marked with the size of the file (total).
function capBytes(buffer, maxBytes, total = buffer.length) {
  if (total <= maxBytes) return buffer.toString('utf8');
  let keep = maxBytes;
  while (keep > 0 && (buffer[keep] & 0xc0) === 0x80) keep--;
  return `${buffer.subarray(0, keep).toString('utf8')}\n[${total - keep} bytes cut]`;
}

// The file masks of the advisor package (maskFileSecrets, by the file name). A private key block without its END line (the file was cut inside it) is masked to the end.
const maskFile = (text, file) => maskFileSecrets(text, file).replace(/-----BEGIN [A-Za-z ]{0,100}PRIVATE KEY[A-Za-z ]{0,100}-----[\s\S]*$/, '[REDACTED]');

// The first maxBytes + 1 bytes of a regular file and the size of the file. Only regular files are read: a FIFO or a device
// would block the read, and a large file is not loaded whole.
function readHead(path, maxBytes) {
  if (!statSync(path).isFile()) throw Object.assign(new Error('not a regular file'), { refusal: 'not a regular file' });
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, maxBytes + 1));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return { buffer: buffer.subarray(0, read), size };
  } finally {
    closeSync(fd);
  }
}

// The mode of an existing file (its permission bits), or undefined when there is no file.
function existingMode(path) {
  try {
    return statSync(path).mode & 0o7777;
  } catch (e) {
    if (e.code === 'ENOENT') return undefined;
    throw e;
  }
}

// The temporary name is random and the file is created exclusively, so a link planted at a guessable name is never followed.
// The rename replaces the target, so an existing target keeps its mode (chmod: the umask applies to the mode of creation).
function writeAtomic(path, content) {
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    const mode = existingMode(path);
    writeFileSync(tmp, content, { mode: 0o644, flag: 'wx' });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* not created */ }
    throw error;
  }
}

function appendLedger(profile, env, row) {
  const file = statePath(profile, env, 'offload', 'ledger.jsonl');
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...row })}\n`, { mode: 0o600 });
}

const countLines = (text) => (text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0));

async function run(request) {
  const env = process.env;
  // OMC_OFFLOAD_PROFILE names the profile; empty means the profile the provider tools choose.
  const named = (env.OMC_OFFLOAD_PROFILE ?? '').trim() !== '';
  let profile;
  try {
    profile = loadProfile(env, { name: env.OMC_OFFLOAD_PROFILE }).profile;
  } catch (e) {
    return refuse(e.message);
  }

  const name = typeof request.task === 'string' ? request.task : '';
  const builtin = !Object.hasOwn(profile.offload.tasks, name) && Object.hasOwn(BUILTIN_TASKS, name);
  const tasks = { ...BUILTIN_TASKS, ...profile.offload.tasks };
  if (!Object.hasOwn(tasks, name)) return refuse(`offload task "${name}" is neither built in nor defined in offload.tasks of the profile`);
  const task = tasks[name];
  const tier = builtin && !profile.models.haiku ? 'sonnet' : task.model;
  if (!profile.models[tier]) return refuse(`offload.tasks.${name}.model names the tier "${tier}", which the profile does not define`);
  // callModel has no Kiro wire (lib/model-call.cjs): a Kiro tier is refused here, before any provider call.
  if (profile.models[tier].wireApi === 'kiro') return refuse(`offload.tasks.${name}.model names the tier "${tier}", which uses wireApi kiro: offload does not run on a Kiro tier`);

  const files = Array.isArray(request.files) ? request.files : [];
  if (files.some((f) => typeof f !== 'string' || f === '')) return refuse('files must be non-empty strings');
  const text = typeof request.text === 'string' ? request.text.trim() : '';
  if (!text) return refuse('text is required: the question, or the specification for generate');
  if (files.length === 0) return refuse(task.kind === 'generate' ? 'generate needs a template file in files' : `${task.kind} needs at least one file in files`);

  const base = env.OMC_PROVIDER_FILE_ROOT || process.cwd();
  let targetPath = null;
  if (task.kind === 'generate') {
    const target = typeof request.target === 'string' ? request.target : '';
    if (!target) return refuse('generate needs a target file');
    const checked = verifyTarget(target, base, { env });
    if (checked.refusal) return refuse(`target ${target}: ${checked.refusal}`);
    targetPath = checked.real;
  }

  const blocks = [];
  // The files of a built-in task share one budget; a user task has the limit of each file only.
  let budget = builtin ? BUILTIN_FILE_BYTES : Infinity;
  for (const raw of files) {
    const checked = verifyPath(raw, base, { env });
    if (checked.refusal) return refuse(`file ${raw}: ${checked.refusal}`);
    if (budget === 0) return refuse(`file ${raw}: the ${BUILTIN_FILE_BYTES} bytes of the files of "${name}" are used up`);
    const limit = Math.min(task.maxFileBytes, budget);
    let content;
    let read;
    try {
      const head = readHead(checked.real, limit);
      content = capBytes(head.buffer, limit, head.size);
      read = Math.min(head.size, limit);
    } catch (e) {
      return refuse(`file ${raw}: ${e.refusal || e.code || 'unreadable'}`);
    }
    budget -= read;
    const masked = maskFile(content, checked.real);
    if (task.kind === 'generate' && masked !== content) return refuse(`file ${raw}: suspected secret in the content`);
    content = masked;
    blocks.push(`--- FILE ${raw} ---\n${content}\n--- END FILE ${raw} ---`);
  }

  const prompt = [task.kind === 'generate' ? `TARGET: ${request.target}` : null, `REQUEST:\n${text}`, ...blocks]
    .filter(Boolean)
    .join('\n\n');
  const body = {
    max_tokens: MAX_TOKENS[task.kind],
    system: task.instructions ? `${SYSTEM[task.kind]}\n${task.instructions}` : SYSTEM[task.kind],
    messages: [{ role: 'user', content: prompt }],
  };
  if (task.temperature !== null) body.temperature = task.temperature;

  const fetchImpl = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  let message;
  try {
    message = await callModel(profile, tier, body, { env, fetchImpl });
  } catch (e) {
    return fail(e.message);
  }

  const answer = (message.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  const usage = { input: message.usage?.input_tokens ?? 0, output: message.usage?.output_tokens ?? 0 };
  const route = builtin || named ? { host: new URL(profile.baseUrl).host, model: profile.models[tier].id } : {};
  // The call is paid for once the provider has answered, so its ledger row is written before the answer is judged.
  try {
    appendLedger(profile, env, {
      task: name,
      kind: task.kind,
      tier,
      model: profile.models[tier].id,
      input_tokens: usage.input,
      output_tokens: usage.output,
    });
  } catch (e) {
    return fail(`ledger write failed: ${e.message}`, usage);
  }

  if (task.kind === 'generate') {
    if (message.stop_reason === 'max_tokens') return fail('the answer was cut at the token limit; nothing was written', usage);
    if (!COMPLETE_STOPS.has(message.stop_reason)) return fail(`the answer ended with stop reason ${message.stop_reason}; nothing was written`, usage);
    if (answer.trim() === '') return fail('the answer is empty; nothing was written', usage);
    try {
      writeAtomic(targetPath, answer);
    } catch (e) {
      return fail(`write failed: ${e.code || e.message}`, usage);
    }
    return { code: 0, answer: { ok: true, kind: task.kind, text: `wrote ${request.target} (${countLines(answer)} lines)`, usage, ...route } };
  }
  const shown = answer.length > task.maxResultChars
    ? `${answer.slice(0, task.maxResultChars)}\n[${answer.length - task.maxResultChars} chars cut]`
    : answer;
  return { code: 0, answer: { ok: true, kind: task.kind, text: shown, usage, ...route } };
}

async function main() {
  let request;
  try {
    request = JSON.parse(await readStdin());
  } catch {
    request = null;
  }
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: 'the request is not a JSON object' })}\n`);
    process.exitCode = 2;
    return;
  }
  const { code, answer } = await run(request);
  process.stdout.write(`${JSON.stringify(answer)}\n`);
  process.exitCode = code;
}

main().catch((e) => {
  process.stdout.write(`${JSON.stringify({ ok: false, error: `offload worker failed: ${e.message}` })}\n`);
  process.exitCode = 1;
});
