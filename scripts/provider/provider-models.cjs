#!/usr/bin/env node
'use strict';
// Model discovery for OpenAI-compatible endpoints. `discover` lists the model ids that a profile's base URL serves
// (GET {baseUrl}/models); `detect` looks for a local engine on its default address. A keyless profile (apiKey none) sends
// no credential. Each address gets 3 seconds. Errors go to stderr and never contain the key.
// Exit codes: 0 done, 1 no usable answer, 2 bad configuration or arguments.
//
//   provider-models.cjs discover --profile <name> [--file <profiles file>] [--json]
//   provider-models.cjs discover --profile <name> [--file <profiles file>] --clawrouter   (ClawRouter catalog, JSON)
//   provider-models.cjs detect [--json]

const { isKeyless, loadProfile, ProfileError } = require('./lib/profile.cjs');
const { readKey } = require('./lib/settings.cjs');
const clawrouter = require('./lib/clawrouter.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');

hardenWindowsExeSearch();

const PROBE_TIMEOUT_MS = 3000;
const CATALOG_TIMEOUT_MS = 10000;

// Engines on their default addresses. Ollama takes its address from OLLAMA_HOST, as Ollama itself does.
function defaultEngines(env = process.env) {
  const ollama = typeof env.OLLAMA_HOST === 'string' && env.OLLAMA_HOST.trim() !== '' ? env.OLLAMA_HOST.trim() : '127.0.0.1:11434';
  // As Ollama reads it: a value with a scheme is a URL (http defaults to 80, https to 443, other schemes to 11434); a bare host:port is http on 11434.
  const hasScheme = ollama.includes('://');
  let url;
  try {
    url = new URL(hasScheme ? ollama : `http://${ollama}`);
  } catch {
    throw new ProfileError('config', 'OLLAMA_HOST is not a host and port');
  }
  const https = url.protocol === 'https:';
  const fallbackPort = https ? 443 : hasScheme && url.protocol === 'http:' ? 80 : 11434;
  return [
    { engine: 'ollama', host: url.hostname === '0.0.0.0' ? '127.0.0.1' : url.hostname, port: url.port ? Number(url.port) : fallbackPort, ...(https ? { scheme: 'https' } : {}) },
    { engine: 'llama.cpp', host: '127.0.0.1', port: 8080 },
    { engine: 'llama.cpp', host: '127.0.0.1', port: 9931 },
    { engine: 'lm-studio', host: '127.0.0.1', port: 1234 },
  ];
}

// Ids from GET {baseUrl}/models. Throws an Error whose message names the address and the reason, never the key.
async function listModels(baseUrl, headers) {
  const url = `${baseUrl.replace(/\/+$/, '')}/models`;
  let response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`cannot reach ${url}: ${error?.cause?.code ?? error?.name ?? 'error'}`);
  }
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`${url} answered something other than JSON`);
  }
  if (!body || !Array.isArray(body.data)) throw new Error(`${url} has no data list of models`);
  return body.data.map((entry) => entry && entry.id).filter((id) => typeof id === 'string' && id !== '');
}

// Model ids of a profile. A keyed profile sends its key through the key helper; a keyless one sends nothing.
async function discover(env, { name, file }) {
  const profile = loadProfile(env, { name, file }).profile;
  const headers = {};
  if (!isKeyless(profile)) {
    const read = readKey(profile, env);
    if (read.error) throw new Error(read.error);
    headers.authorization = `Bearer ${read.key}`;
  }
  return listModels(profile.baseUrl, headers);
}

// Entries of the ClawRouter catalog (GET {origin}/v1/catalog) that a request can use: { id, wireApi, input }.
async function clawrouterCatalog(env, { name, file }) {
  const profile = loadProfile(env, { name, file }).profile;
  const headers = {};
  if (!isKeyless(profile)) {
    const read = readKey(profile, env);
    if (read.error) throw new Error(read.error);
    headers.authorization = `Bearer ${read.key}`;
  }
  const url = clawrouter.catalogUrl(profile.baseUrl);
  let response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`cannot reach ${url}: ${error?.cause?.code ?? error?.name ?? 'error'}`);
  }
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`${url} answered something other than JSON`);
  }
  return clawrouter.catalogModels(body);
}

// The engines that answer a model list, with the models each one serves. Addresses are probed at once.
async function detect(engines) {
  const found = await Promise.all(engines.map(async (entry) => {
    const baseUrl = `${entry.scheme ?? 'http'}://${entry.host}:${entry.port}/v1`;
    try {
      return { engine: entry.engine, baseUrl, models: await listModels(baseUrl, {}) };
    } catch {
      return null;
    }
  }));
  return found.filter(Boolean);
}

// Parses the arguments of one command: flags with a value, the boolean flags, and --json.
function parseArgs(argv, valued, flags = []) {
  const args = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      args.json = true;
    } else if (flags.includes(arg)) {
      args[arg.slice(2)] = true;
    } else if (valued.includes(arg) && typeof argv[i + 1] === 'string') {
      args[arg.slice(2)] = argv[++i];
    } else {
      throw new ProfileError('config', `unknown argument: ${arg}`);
    }
  }
  return args;
}

async function main(argv, env) {
  const [command, ...rest] = argv;
  try {
    if (command === 'discover') {
      const args = parseArgs(rest, ['--profile', '--file'], ['--clawrouter']);
      if (!args.profile) throw new ProfileError('config', 'discover needs --profile NAME');
      if (args.clawrouter) {
        const entries = await clawrouterCatalog(env, { name: args.profile, file: args.file });
        process.stdout.write(`${JSON.stringify(entries)}\n`);
        return 0;
      }
      const models = await discover(env, { name: args.profile, file: args.file });
      process.stdout.write(args.json ? `${JSON.stringify(models)}\n` : models.map((id) => `${id}\n`).join(''));
      return 0;
    }
    if (command === 'detect') {
      const args = parseArgs(rest, [], []);
      const found = await detect(defaultEngines(env));
      if (args.json) process.stdout.write(`${JSON.stringify(found)}\n`);
      else for (const entry of found) process.stdout.write(`${entry.engine} ${entry.baseUrl} models=${entry.models.length}\n`);
      return 0;
    }
    throw new ProfileError('config', 'usage: provider-models.cjs discover --profile NAME [--file FILE] [--json | --clawrouter] | detect [--json]');
  } catch (error) {
    if (error instanceof ProfileError) {
      process.stderr.write(`provider-models: ${error.message}\n`);
      return error.exit;
    }
    process.stderr.write(`provider-models: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { main, discover, detect, defaultEngines, listModels };
