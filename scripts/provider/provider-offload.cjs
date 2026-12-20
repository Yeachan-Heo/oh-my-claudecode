#!/usr/bin/env node
'use strict';
// Offload worker: runs one task of the profile's offload.tasks table on a model tier of the profile, so that the files a task
// reads do not enter the context of the agent. The request is one JSON object on stdin: {task, text, files, target}.
// The answer is one JSON line on stdout: {ok:true, kind, text, usage:{input, output}} or {ok:false, error}.
// Exit codes: 0 answered; 2 refused before any provider call (bad request, unknown task, a tier the profile does not define,
// a path that is refused); 1 the provider call, the ledger or the write failed.
// Kinds: summarize (files and a question), digest (a file with command output and a question; names, numbers, paths and
// error lines are kept as written), generate (a template file, a specification, and a target file that is written atomically).
// Paths follow the advisor input checks (verifyPath): real path under the project root, no .git, .claude or .omc component,
// no key files. A target is checked the same way, and its directory must resolve under the project root.
// Each call is one line in <stateDir>/offload/ledger.jsonl (cost, no text). The worker has its own limit of 120 s per call.
// Calls go through callModel (lib/model-call.cjs): the wire format of the tier, the key of the profile, no gateway.
// The idea (a tool reads the files and the cost of the worker is explicit) follows rtk docs/guide/pipelines/tasks.md (Apache-2.0).
const { randomBytes } = require('node:crypto');
const { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } = require('node:fs');
const { basename, dirname, isAbsolute, relative, resolve, sep } = require('node:path');
const { loadProfile, statePath } = require('./lib/profile.cjs');
const { callModel } = require('./lib/model-call.cjs');
const { FORBIDDEN_COMPONENTS, KEY_NAME_PATTERN, credentialPatterns, verifyPath } = require('./lib/advisor-input.cjs');

const CALL_TIMEOUT_MS = 120000;
const MAX_TOKENS = { summarize: 1024, digest: 1024, generate: 8192 };
const SYSTEM = {
  summarize: 'Answer the question using only the files given. Be brief.',
  digest: 'Keep names, numbers, paths and error lines exactly as written. Drop repeated lines. Add no commentary.',
  generate: 'Write only the complete content of the target file, following the template. No commentary and no code fences.',
};

const refuse = (error) => ({ code: 2, answer: { ok: false, error } });
const fail = (error) => ({ code: 1, answer: { ok: false, error } });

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

// The target of generate: a path inside the project root, outside the forbidden components, with a directory that resolves
// under the real project root. The file itself may not exist yet.
function checkTarget(target, base, env) {
  if (credentialPatterns(env).some((re) => re.test(target))) return { refusal: 'credential pattern (login of the host, session settings, provider key and profile files)' };
  const root = resolve(base);
  const abs = resolve(root, target);
  const rel = relative(root, abs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return { refusal: `outside the project root (${root})` };
  if (rel.split(sep).some((part) => FORBIDDEN_COMPONENTS.has(part))) return { refusal: 'component .git, .claude or .omc (shared repository state and session configuration)' };
  if (KEY_NAME_PATTERN.test(basename(rel))) return { refusal: 'key file name (.env*, *.pem, id_rsa*)' };
  let realRoot;
  let parent;
  try {
    realRoot = realpathSync(root);
    parent = realpathSync(dirname(abs));
  } catch {
    return { refusal: 'the directory of the target does not exist or cannot be resolved' };
  }
  if (parent !== realRoot && !parent.startsWith(`${realRoot}${sep}`)) return { refusal: 'the directory of the target leads outside the project root (symlink)' };
  return { path: abs };
}

// The temporary name is random and the file is created exclusively, so a link planted at a guessable name is never followed.
function writeAtomic(path, content) {
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o644, flag: 'wx' });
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
  let profile;
  try {
    profile = loadProfile(env).profile;
  } catch (e) {
    return refuse(e.message);
  }

  const name = typeof request.task === 'string' ? request.task : '';
  if (!Object.hasOwn(profile.offload.tasks, name)) return refuse(`offload task "${name}" is not defined in offload.tasks of the profile`);
  const task = profile.offload.tasks[name];
  if (!profile.models[task.model]) return refuse(`offload.tasks.${name}.model names the tier "${task.model}", which the profile does not define`);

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
    const checked = checkTarget(target, base, env);
    if (checked.refusal) return refuse(`target ${target}: ${checked.refusal}`);
    targetPath = checked.path;
  }

  const blocks = [];
  for (const raw of files) {
    const checked = verifyPath(raw, base, { env });
    if (checked.refusal) return refuse(`file ${raw}: ${checked.refusal}`);
    let content;
    try {
      const head = readHead(checked.real, task.maxFileBytes);
      content = capBytes(head.buffer, task.maxFileBytes, head.size);
    } catch (e) {
      return refuse(`file ${raw}: ${e.refusal || e.code || 'unreadable'}`);
    }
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
    message = await callModel(profile, task.model, body, { env, fetchImpl });
  } catch (e) {
    return fail(e.message);
  }

  const answer = (message.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  const usage = { input: message.usage?.input_tokens ?? 0, output: message.usage?.output_tokens ?? 0 };
  if (task.kind === 'generate' && message.stop_reason === 'max_tokens') return fail('the answer was cut at the token limit; nothing was written');

  try {
    appendLedger(profile, env, {
      task: name,
      kind: task.kind,
      tier: task.model,
      model: profile.models[task.model].id,
      input_tokens: usage.input,
      output_tokens: usage.output,
    });
  } catch (e) {
    return fail(`ledger write failed: ${e.message}`);
  }

  if (task.kind === 'generate') {
    try {
      writeAtomic(targetPath, answer);
    } catch (e) {
      return fail(`write failed: ${e.code || e.message}`);
    }
    return { code: 0, answer: { ok: true, kind: task.kind, text: `wrote ${request.target} (${countLines(answer)} lines)`, usage } };
  }
  const shown = answer.length > task.maxResultChars
    ? `${answer.slice(0, task.maxResultChars)}\n[${answer.length - task.maxResultChars} chars cut]`
    : answer;
  return { code: 0, answer: { ok: true, kind: task.kind, text: shown, usage } };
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
