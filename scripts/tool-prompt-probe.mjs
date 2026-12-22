#!/usr/bin/env node
/* global console, process, URL */
/**
 * Probes how much of a tool prompt an agent can rebuild from the tool name and its JSON schema.
 *
 * Method from the tool-prompt-optimization skill of oh-my-pi (MIT, Stencil Labs, Inc.).
 * Read-only: prints one JSON report and never edits a prompt or a schema.
 *
 * Usage, from the repository root:
 *   node scripts/tool-prompt-probe.mjs --tool <name> [--show] [--provider <a,b>] [--samples <N>]
 *   node scripts/tool-prompt-probe.mjs --schema <file|json> --template <file|text> --name <tool> [same options]
 *
 * --tool reads the live schema and prompt from dist/ (run `npm run build` first).
 * --template is the real prompt. The probe keeps its section tags and blanks its prose.
 * --show prints the schema and the outline and calls no model.
 * Providers are claude, codex and gemini (default claude). Each sample calls the provider CLI directly, with the prompt on
 * stdin. Only stdout is the answer; stderr is never scored.
 * Isolation, as far as the CLIs allow it here: claude runs with no tools, no MCP servers and no settings sources. codex and
 * gemini have no flag in this repository that turns off their MCP servers or user configuration, so they run in read-only
 * mode only and keep those. Hooks, env and apiKeyHelper from the skipped settings files do not load, so a claude sample needs /login or a key in the environment. Managed settings still load.
 * Each sample runs in a fresh empty git repository (codex exec refuses to run outside one), removed after the answer is read.
 * The samples of one provider run concurrently; one stderr line reports each finished sample.
 * A real line is recovered when some answer line has token Jaccard >= 0.6 with it.
 * A line is stable when at least ceil(2N/3) of N samples recover it.
 * SIGINT and SIGTERM stop the running provider CLIs with their children, and remove the sandboxes.
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const execFileAsync = promisify(execFile);
const JACCARD_THRESHOLD = 0.6;
const DEFAULT_SAMPLES = 3;
const MAX_SAMPLES = 10;
const SAMPLE_TIMEOUT_MS = 600_000;
const TAG_LINE = /^<\/?[A-Za-z][\w-]*>$/;
const VALUE_FLAGS = new Map([
  ['--tool', 'tool'],
  ['--schema', 'schema'],
  ['--template', 'template'],
  ['--name', 'name'],
  ['--provider', 'provider'],
  ['--samples', 'samples'],
]);

// The arguments of each provider CLI, with the prompt on stdin. claude takes the flags the repository's advisor uses for its
// own calls (scripts/provider/provider-advisor.cjs). codex and gemini have no such flags in the repository, so only read-only mode.
const PROVIDER_ARGS = {
  claude: ['-p', '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--permission-mode', 'plan', '--no-session-persistence', '--disable-slash-commands'],
  codex: ['exec', '--sandbox', 'read-only', '-'],
  gemini: ['--approval-mode', 'plan'],
};

class ProbeError extends Error {}

// Session markers of the Claude Code session that started the probe; the provider CLIs must not inherit them.
const SESSION_ENV = ['CLAUDECODE', 'CLAUDE_SESSION_ID', 'CLAUDECODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'RUST_LOG', 'RUST_BACKTRACE', 'RUST_LIB_BACKTRACE'];

function providerEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !SESSION_ENV.includes(name)));
}

// Sandboxes and provider CLIs that are running now, so an interrupt can stop them.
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

// --template is a prompt file or the prompt itself. A single word that looks like a path (a separator or a file extension)
// and names no file is a mistyped path: the probe reports it instead of sampling the path text as the prompt.
function readTemplate(value) {
  if (existsSync(value) && statSync(value).isFile()) return readFileSync(value, 'utf8');
  const looksLikePath = !/\s/.test(value) && (/[\\/]/.test(value) || /\.[A-Za-z0-9]{1,8}$/.test(value));
  if (looksLikePath) throw new ProbeError(`--template names no file: ${value}`);
  return value;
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
  return { name: opts.name, schema, real: readTemplate(opts.template) };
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

// Runs one provider CLI in its own process group, so a timeout or an interrupt also stops the CLI's children.
// The prompt goes to stdin. Resolves with stdout of a successful run; rejects with the start of stderr of a failed one.
function runProvider(provider, prompt, cwd) {
  return new Promise((resolvePromise, rejectPromise) => {
    const posix = process.platform !== 'win32';
    const child = spawn(provider, PROVIDER_ARGS[provider], {
      cwd,
      env: providerEnv(),
      detached: posix,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    liveChildren.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    // A CLI that exits before it reads its prompt closes stdin; its exit status reports that, so the write error is ignored.
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    const timer = setTimeout(() => killTree(child, 'SIGTERM'), SAMPLE_TIMEOUT_MS);
    const finish = () => {
      clearTimeout(timer);
      liveChildren.delete(child);
    };
    child.on('error', (error) => {
      finish();
      rejectPromise(new ProbeError(`${provider} failed to start: ${error.code ?? error.message}`));
    });
    child.on('close', (code, signal) => {
      finish();
      if (code === 0) {
        resolvePromise(stdout);
        return;
      }
      const head = (text) => text.trim().slice(0, 300);
      const detail = [head(stderr), head(stdout) && `stdout: ${head(stdout)}`].filter(Boolean).join('; ') || String(signal ?? code ?? 'failed');
      rejectPromise(new ProbeError(`${provider} failed: ${detail}`));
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

// Each sample runs in a fresh empty git repository, so the CLI started in the working directory finds no repository files.
// codex exec refuses to run outside a git repository, so the sandbox is one. The sandbox is removed after the answer is read.
async function askOnce(provider, prompt) {
  const sandbox = mkdtempSync(join(tmpdir(), 'tool-prompt-probe-'));
  liveSandboxes.add(sandbox);
  try {
    await execFileAsync('git', ['init', '-q'], { cwd: sandbox });
    const answer = (await runProvider(provider, prompt, sandbox)).trim();
    if (answer === '') throw new ProbeError(`${provider} returned an empty answer`);
    return answer;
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
async function sampleProvider(provider, prompt, samples) {
  let finished = 0;
  const outcomes = await Promise.all(
    Array.from({ length: samples }, async () => {
      let outcome;
      try {
        outcome = { answer: answerLines(await askOnce(provider, prompt)) };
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
  // The provider CLIs are called without a shell, and on Windows they are .cmd shims that need one.
  if (process.platform === 'win32') {
    throw new ProbeError('tool-prompt-probe does not run on Windows: it calls the provider CLIs without a shell, and they are .cmd shims there. Run it on macOS or Linux.');
  }
  const samples = parseSamples(opts.samples);
  const providers = (opts.provider ?? 'claude').split(',').map((name) => name.trim()).filter(Boolean);
  if (providers.length === 0) throw new ProbeError('--provider needs at least one name');
  for (const provider of providers) {
    if (!Object.hasOwn(PROVIDER_ARGS, provider)) {
      throw new ProbeError(`--provider names no supported CLI: ${provider} (claude, codex, gemini)`);
    }
  }
  const prompt = buildPrompt(target.name, target.schema, outline);
  const lines = realLines(target.real);
  const threshold = Math.ceil((2 * samples) / 3);

  const panel = [];
  for (const provider of providers) {
    const { answers, errors } = await sampleProvider(provider, prompt, samples);
    const scored = lines.map((line) => {
      const hits = answers.filter((answer) => answer.some((tokens) => jaccard(line.tokens, tokens) >= JACCARD_THRESHOLD)).length;
      return { text: line.text, hits, recovered: hits > 0, stable: hits >= threshold };
    });
    panel.push({ provider, samples, errors, lines: scored });
  }
  return { name: target.name, threshold, panel };
}

// An interrupt stops the running provider CLIs with their children and removes the sandboxes, then exits.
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
