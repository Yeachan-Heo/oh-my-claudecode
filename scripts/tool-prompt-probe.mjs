#!/usr/bin/env node
/* global console, process, URL */
/**
 * Probes how much of a tool prompt an agent can rebuild from the tool name and its JSON schema.
 *
 * Method from the tool-prompt-optimization skill of oh-my-pi (MIT, Stencil Labs, Inc.).
 * Read-only: prints one JSON report and never edits a prompt or a schema.
 *
 * Usage, from the repository root:
 *   node scripts/tool-prompt-probe.mjs --tool <name> [--show] [--provider <a,b>] [--samples <N>] [--ask-bin <path>]
 *   node scripts/tool-prompt-probe.mjs --schema <file|json> --template <file|text> --name <tool> [same options]
 *
 * --tool reads the live schema and prompt from dist/ (run `npm run build` first).
 * --template is the real prompt. The probe keeps its section tags and blanks its prose.
 * --show prints the schema and the outline and calls no model.
 * Each sample runs `<ask-bin> ask <provider> --read-only --prompt <prompt>`; the default ask-bin is `omc`.
 * The samples of one provider run concurrently; one stderr line reports each finished sample.
 * `ask` prints the path of an artifact, not the answer; the answer is the "## Raw output" block in that file.
 * A real line is recovered when some answer line has token Jaccard >= 0.6 with it.
 * A line is stable when at least ceil(2N/3) of N samples recover it.
 * SIGINT and SIGTERM stop the running omc processes, with their advisor children, and remove the sandboxes.
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const execFileAsync = promisify(execFile);
const JACCARD_THRESHOLD = 0.6;
const DEFAULT_SAMPLES = 3;
const MAX_SAMPLES = 10;
const ASK_TIMEOUT_MS = 600_000;
const TAG_LINE = /^<\/?[A-Za-z][\w-]*>$/;
const VALUE_FLAGS = new Map([
  ['--tool', 'tool'],
  ['--schema', 'schema'],
  ['--template', 'template'],
  ['--name', 'name'],
  ['--provider', 'provider'],
  ['--samples', 'samples'],
  ['--ask-bin', 'askBin'],
]);

class ProbeError extends Error {}

// Sandboxes and omc children that are running now, so an interrupt can stop them.
const liveSandboxes = new Set();
const liveChildren = new Set();

function parseArgs(argv) {
  const opts = { show: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--show') {
      opts.show = true;
      continue;
    }
    const key = VALUE_FLAGS.get(arg);
    if (key === undefined) throw new ProbeError(`unknown argument: ${arg}`);
    const value = argv[i + 1];
    if (value === undefined) throw new ProbeError(`missing value for ${arg}`);
    opts[key] = value;
    i += 1;
  }
  return opts;
}

// A path that exists is read; anything else is taken as the literal text.
function readArgText(value) {
  return existsSync(value) && statSync(value).isFile() ? readFileSync(value, 'utf8') : value;
}

async function loadBuiltinTool(name) {
  const registryUrl = new URL('../dist/mcp/tool-registry.js', import.meta.url);
  if (!existsSync(registryUrl)) throw new ProbeError('dist/ is missing; run npm run build first');
  const { buildListToolsResponse } = await import(registryUrl.href);
  const tool = buildListToolsResponse().tools.find((entry) => entry.name === name);
  if (tool === undefined) throw new ProbeError(`Unknown tool: ${name}`);
  return { name, schema: tool.inputSchema, real: tool.description };
}

async function loadTarget(opts) {
  if (opts.tool !== undefined) {
    if (opts.schema !== undefined || opts.template !== undefined || opts.name !== undefined) {
      throw new ProbeError('--tool cannot be combined with --schema, --template or --name');
    }
    return loadBuiltinTool(opts.tool);
  }
  if (opts.schema === undefined) throw new ProbeError('--schema is required without --tool');
  if (opts.template === undefined) throw new ProbeError('--template is required without --tool');
  if (opts.name === undefined) throw new ProbeError('--name is required with --schema');
  let schema;
  try {
    schema = JSON.parse(readArgText(opts.schema));
  } catch {
    throw new ProbeError('--schema is not valid JSON');
  }
  return { name: opts.name, schema, real: readArgText(opts.template) };
}

// Keeps section tags; each block of prose becomes one "..." line, so the model must write the prose.
function outlineOf(text) {
  const out = [];
  let inProse = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '') {
      out.push('');
      inProse = false;
    } else if (TAG_LINE.test(line)) {
      out.push(line);
      inProse = false;
    } else if (!inProse) {
      out.push('...');
      inProse = true;
    }
  }
  return out.join('\n');
}

function tokensOf(text) {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

// Scored lines of the real prompt: prose lines with at least one token.
function realLines(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !TAG_LINE.test(line))
    .map((line) => ({ text: line, tokens: tokensOf(line) }))
    .filter((line) => line.tokens.size > 0);
}

function answerLines(answer) {
  return answer
    .split('\n')
    .map((line) => tokensOf(line.trim()))
    .filter((tokens) => tokens.size > 0);
}

function jaccard(a, b) {
  let shared = 0;
  for (const token of a) {
    if (b.has(token)) shared += 1;
  }
  return shared / (a.size + b.size - shared);
}

function buildPrompt(name, schema, outline) {
  return [
    `Write the prompt that an AI agent reads to learn the tool "${name}".`,
    'The schema is exact. The outline keeps the section tags; each block of prose is "...".',
    'Replace every "..." with the prompt text. Output only the completed prompt.',
    '',
    '<schema>',
    JSON.stringify(schema, null, 2),
    '</schema>',
    '',
    '<outline>',
    outline,
    '</outline>',
  ].join('\n');
}

// The advisor artifact (scripts/run-provider-advisor.js writeArtifact) holds the answer in a fenced block
// under "## Raw output"; the block ends before "## Concise summary".
const RAW_OUTPUT_OPEN = '\n## Raw output\n\n```text\n';
const RAW_OUTPUT_CLOSE = '\n```\n\n## Concise summary\n';
const EMPTY_RAW_OUTPUT = '(no output)';

// Runs omc in its own process group, so a timeout or an interrupt also stops the advisor and the provider CLI it starts.
// Resolves with the stdout of a successful run; rejects with the stderr of a failed one.
function runAsk(askBin, args, options) {
  return new Promise((resolvePromise, rejectPromise) => {
    const posix = process.platform !== 'win32';
    const child = spawn(askBin, args, { cwd: options.cwd, env: options.env, detached: posix, stdio: ['ignore', 'pipe', 'pipe'] });
    liveChildren.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => killTree(child, 'SIGTERM'), ASK_TIMEOUT_MS);
    const finish = () => {
      clearTimeout(timer);
      liveChildren.delete(child);
    };
    child.on('error', (error) => {
      finish();
      rejectPromise(new ProbeError(`ask ${options.provider} failed: ${error.code ?? error.message}`));
    });
    child.on('close', (code, signal) => {
      finish();
      if (code === 0) {
        resolvePromise(stdout);
        return;
      }
      const detail = stderr.trim().slice(0, 300) || String(signal ?? code ?? 'failed');
      rejectPromise(new ProbeError(`ask ${options.provider} failed: ${detail}`));
    });
  });
}

function killTree(child, signal) {
  try {
    if (process.platform === 'win32') {
      child.kill(signal);
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {
    // The group has already exited.
  }
}

// Each sample runs in a fresh empty git repository, so the sampled agent cannot read the repository the schema
// came from. codex exec refuses to run outside a git repository, so the sandbox is one. The advisor artifact goes to a
// state root inside the sandbox (OMC_STATE_DIR), so nothing is left in the user's state root. The sandbox is removed
// after the answer is read.
async function askOnce(askBin, provider, prompt) {
  const sandbox = mkdtempSync(join(tmpdir(), 'tool-prompt-probe-'));
  liveSandboxes.add(sandbox);
  try {
    await execFileAsync('git', ['init', '-q'], { cwd: sandbox });
    const stdout = await runAsk(askBin, ['ask', provider, '--read-only', '--prompt', prompt], {
      cwd: sandbox,
      env: { ...process.env, OMC_STATE_DIR: join(sandbox, 'state') },
      provider,
    });
    const artifactPath = String(stdout).trim().split('\n').pop().trim();
    if (artifactPath === '') throw new ProbeError(`ask ${provider} printed no artifact path`);
    let artifact;
    try {
      artifact = readFileSync(resolve(sandbox, artifactPath), 'utf8');
    } catch {
      throw new ProbeError(`ask ${provider} printed a path that cannot be read: ${artifactPath}`);
    }
    const open = artifact.indexOf(RAW_OUTPUT_OPEN);
    const close = open === -1 ? -1 : artifact.indexOf(RAW_OUTPUT_CLOSE, open);
    if (close === -1) throw new ProbeError(`ask ${provider} artifact has no Raw output block: ${artifactPath}`);
    const text = artifact.slice(open + RAW_OUTPUT_OPEN.length, close).trim();
    if (text === '' || text === EMPTY_RAW_OUTPUT) throw new ProbeError(`ask ${provider} returned an empty answer`);
    return text;
  } finally {
    liveSandboxes.delete(sandbox);
    rmSync(sandbox, { recursive: true, force: true });
  }
}

function parseSamples(value) {
  if (value === undefined) return DEFAULT_SAMPLES;
  const samples = Number(value);
  if (!Number.isInteger(samples) || samples < 1 || samples > MAX_SAMPLES) {
    throw new ProbeError(`--samples must be an integer from 1 to ${MAX_SAMPLES}`);
  }
  return samples;
}

// The samples of one provider run at the same time; a progress line on stderr counts each finished sample.
async function sampleProvider(askBin, provider, prompt, samples) {
  let finished = 0;
  const outcomes = await Promise.all(
    Array.from({ length: samples }, async () => {
      let outcome;
      try {
        outcome = { answer: answerLines(await askOnce(askBin, provider, prompt)) };
      } catch (error) {
        outcome = { error: error.message };
      }
      finished += 1;
      process.stderr.write(`tool-prompt-probe: ${provider} sample ${finished}/${samples} done\n`);
      return outcome;
    }),
  );
  return {
    answers: outcomes.flatMap((outcome) => (outcome.answer ? [outcome.answer] : [])),
    errors: outcomes.flatMap((outcome) => (outcome.error ? [outcome.error] : [])),
  };
}

async function probe(opts, target, outline) {
  // omc is a .cmd shim on Windows, and the probe calls it without a shell, so every sample would fail with ENOENT.
  if (process.platform === 'win32') {
    throw new ProbeError('tool-prompt-probe does not run on Windows: it calls omc without a shell, and omc is a .cmd shim there. Run it on macOS or Linux.');
  }
  const samples = parseSamples(opts.samples);
  const providers = (opts.provider ?? 'claude').split(',').map((name) => name.trim()).filter(Boolean);
  if (providers.length === 0) throw new ProbeError('--provider needs at least one name');
  const askBin = opts.askBin ?? 'omc';
  const prompt = buildPrompt(target.name, target.schema, outline);
  const lines = realLines(target.real);
  const threshold = Math.ceil((2 * samples) / 3);

  const panel = [];
  for (const provider of providers) {
    const { answers, errors } = await sampleProvider(askBin, provider, prompt, samples);
    const scored = lines.map((line) => {
      const hits = answers.filter((answer) => answer.some((tokens) => jaccard(line.tokens, tokens) >= JACCARD_THRESHOLD)).length;
      return { text: line.text, hits, recovered: hits > 0, stable: hits >= threshold };
    });
    panel.push({ provider, samples, errors, lines: scored });
  }
  return { name: target.name, threshold, panel };
}

// An interrupt stops the running omc processes with their advisors and removes the sandboxes, then exits.
function stopOnSignal(signal) {
  process.once(signal, () => {
    for (const child of liveChildren) killTree(child, 'SIGTERM');
    for (const sandbox of liveSandboxes) rmSync(sandbox, { recursive: true, force: true });
    process.exit(signal === 'SIGINT' ? 130 : 143);
  });
}

async function main(argv) {
  const opts = parseArgs(argv);
  const target = await loadTarget(opts);
  const outline = outlineOf(target.real);
  if (opts.show) {
    process.stdout.write(`${JSON.stringify({ name: target.name, schema: target.schema, outline }, null, 2)}\n`);
    return 0;
  }
  stopOnSignal('SIGINT');
  stopOnSignal('SIGTERM');
  const report = await probe(opts, target, outline);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.panel.some((entry) => entry.errors.length > 0) ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(`tool-prompt-probe: ${error.message}`);
    process.exitCode = 1;
  },
);
