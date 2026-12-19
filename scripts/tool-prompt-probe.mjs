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
 * `ask` prints the path of an artifact, not the answer; the answer is the "## Raw output" block in that file.
 * A real line is recovered when some answer line has token Jaccard >= 0.6 with it.
 * A line is stable when at least ceil(2N/3) of N samples recover it.
 */

import { execFile } from 'node:child_process';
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
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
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

// Each sample runs in a fresh empty git repository, so the sampled agent cannot read the repository the schema
// came from. codex exec refuses to run outside a git repository, so the sandbox is one. It is removed after the
// answer is read.
async function askOnce(askBin, provider, prompt) {
  const sandbox = mkdtempSync(join(tmpdir(), 'tool-prompt-probe-'));
  try {
    await execFileAsync('git', ['init', '-q'], { cwd: sandbox });
    let stdout;
    try {
      ({ stdout } = await execFileAsync(
        askBin,
        ['ask', provider, '--read-only', '--prompt', prompt],
        { cwd: sandbox, maxBuffer: MAX_BUFFER_BYTES, timeout: ASK_TIMEOUT_MS },
      ));
    } catch (error) {
      const detail = String(error.stderr ?? '').trim().slice(0, 300) || String(error.code ?? error.signal ?? 'failed');
      throw new ProbeError(`ask ${provider} failed: ${detail}`);
    }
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

async function probe(opts, target, outline) {
  const samples = parseSamples(opts.samples);
  const providers = (opts.provider ?? 'claude').split(',').map((name) => name.trim()).filter(Boolean);
  if (providers.length === 0) throw new ProbeError('--provider needs at least one name');
  const askBin = opts.askBin ?? 'omc';
  const prompt = buildPrompt(target.name, target.schema, outline);
  const lines = realLines(target.real);
  const threshold = Math.ceil((2 * samples) / 3);

  const panel = [];
  for (const provider of providers) {
    const errors = [];
    const answers = [];
    for (let i = 0; i < samples; i += 1) {
      try {
        answers.push(answerLines(await askOnce(askBin, provider, prompt)));
      } catch (error) {
        errors.push(error.message);
      }
    }
    const scored = lines.map((line) => {
      const hits = answers.filter((answer) => answer.some((tokens) => jaccard(line.tokens, tokens) >= JACCARD_THRESHOLD)).length;
      return { text: line.text, hits, recovered: hits > 0, stable: hits >= threshold };
    });
    panel.push({ provider, samples, errors, lines: scored });
  }
  return { name: target.name, threshold, panel };
}

async function main(argv) {
  const opts = parseArgs(argv);
  const target = await loadTarget(opts);
  const outline = outlineOf(target.real);
  if (opts.show) {
    process.stdout.write(`${JSON.stringify({ name: target.name, schema: target.schema, outline }, null, 2)}\n`);
    return 0;
  }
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
