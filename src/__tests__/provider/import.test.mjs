/* global process, Response */
// Provider import: a deep link, a manifest or a local manifest file becomes a profile in providers.jsonc (or an endpoint in endpoints.jsonc).
// Covers the gate, the refusals (keys in the input, private addresses, unsupported protocols), the preview and consent, and the write
// with a backup and a rollback when the written profile does not load.
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createRequire } from 'node:module';
import { ReadableStream } from 'node:stream/web';
import { makeTmp } from './_helpers.mjs';
import { loadEndpointRegistry } from '../../../scripts/lib/endpoint-profiles.mjs';

const require = createRequire(import.meta.url);
const { main } = require('../../../scripts/provider/provider-import.cjs');
const { loadProfile, stripJsoncComments } = require('../../../scripts/provider/lib/profile.cjs');

const LINK_EXAMPLE = 'omc://provider?name=Example%20AI&base_url=https%3A%2F%2Fapi.example.com%2Fanthropic&protocol=anthropic_messages&models=opus%3Aex-big%2Csonnet%3Aex-mid%2Chaiku%3Aex-small';
const LINK_OPENROUTER = 'omc://provider?name=OpenRouter&base_url=https%3A%2F%2Fopenrouter.ai%2Fapi%2Fv1&protocol=openai_chat_completions&models=z-ai%2Fglm-5.2%2Cz-ai%2Fglm-4.7%2Cgoogle%2Fgemini-3.5-flash%2Cdeepseek%2Fdeepseek-v4%2Cqwen%2Fqwen-3';
const OPENROUTER_FLAGS = ['--opus', 'z-ai/glm-5.2', '--sonnet', 'z-ai/glm-5.2', '--haiku', 'google/gemini-3.5-flash'];
const EXISTING = [
  '// mine',
  '{',
  '  "profiles": {',
  '    // the profile that was here before',
  '    "a": {',
  '      "baseUrl": "https://a.example.test/anthropic",',
  '      "apiKey": { "env": "A_KEY" },',
  '      "models": { "opus": { "id": "a-big" }, "sonnet": { "id": "a-mid" } }',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

// Profile "a" falls back to "example-ai", which therefore needs accountPool.enabled true; a --replace of "example-ai" without the pool breaks "a".
const FALLBACK_CHAIN = [
  '{',
  '  "profiles": {',
  '    "a": {',
  '      "baseUrl": "https://a.example.test/anthropic",',
  '      "apiKey": { "env": "A_KEY" },',
  '      "models": { "opus": { "id": "a-big" }, "sonnet": { "id": "a-mid" } },',
  '      "accountPool": { "enabled": true, "fallbackProfile": "example-ai" }',
  '    },',
  '    "example-ai": {',
  '      "baseUrl": "https://api.example.test/anthropic",',
  '      "apiKey": { "env": "EXAMPLE_KEY" },',
  '      "models": { "opus": { "id": "ex-big" }, "sonnet": { "id": "ex-mid" } },',
  '      "accountPool": { "enabled": true }',
  '    }',
  '  }',
  '}',
  '',
].join('\n');

// Public address for every name except the one the tests point at a private address.
async function publicLookup(host) {
  return host === 'internal.test' || host === '127.0.0.1'
    ? [{ address: '10.0.0.5', family: 4 }]
    : [{ address: '93.184.216.34', family: 4 }];
}

const refuseFetch = async () => {
  throw new Error('the test did not expect a network request');
};

describe.skipIf(process.platform === 'win32')('provider import', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('provider-import-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  // A fresh directory with its own providers.jsonc and endpoints.jsonc paths; the home directory is the temporary one.
  function setup(name, existing) {
    const dir = join(tmp.dir, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, 'providers.jsonc');
    const endpoints = join(dir, 'endpoints.jsonc');
    if (existing !== undefined) writeFileSync(file, existing, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: tmp.home, OMC_PROVIDER_PROFILES_FILE: file, OMC_ENDPOINT_PROFILES_FILE: endpoints };
    return { dir, file, endpoints, env };
  }

  async function run(argv, { env, fetchImpl = refuseFetch, lookupImpl = publicLookup, isTTY = false, prompt } = {}) {
    const out = [];
    const err = [];
    const code = await main(argv, {
      env: { ...env, OMC_PROVIDER_IMPORT: '1' },
      fetchImpl,
      lookupImpl,
      isTTY,
      prompt,
      stdout: { write: (text) => out.push(text) },
      stderr: { write: (text) => err.push(text) },
    });
    return { code, out: out.join(''), all: `${out.join('')}${err.join('')}` };
  }

  const parsed = (file) => JSON.parse(stripJsoncComments(readFileSync(file, 'utf8')));

  it('is off without OMC_PROVIDER_IMPORT=1: it says how to turn it on and exits 3 without touching anything', async () => {
    const s = setup('gate', EXISTING);
    const result = await main(['--yes', LINK_EXAMPLE, '--key-env', 'EXAMPLE_KEY'], {
      env: s.env, fetchImpl: refuseFetch, lookupImpl: publicLookup, isTTY: false,
      stdout: { write: () => {} }, stderr: { write: () => {} },
    }).then(async (code) => code);
    expect(result).toBe(3);
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('writes the profile with --yes: keeps the comments and the other profiles, leaves a .bak, mode 0600, and the profile loads', async () => {
    const s = setup('example', EXISTING);
    const result = await run([LINK_EXAMPLE, '--key-env', 'EXAMPLE_KEY', '--yes'], { env: s.env });
    expect(result.code, result.all).toBe(0);
    const text = readFileSync(s.file, 'utf8');
    expect(text).toContain('// mine');
    expect(text).toContain('// the profile that was here before');
    const doc = parsed(s.file);
    expect(doc.profiles.a.baseUrl).toBe('https://a.example.test/anthropic');
    expect(doc.profiles['example-ai'].models.sonnet.id).toBe('ex-mid');
    expect(doc.profiles['example-ai'].models.haiku.id).toBe('ex-small');
    expect(doc.profiles['example-ai'].models.opus.wireApi).toBeUndefined();
    expect(statSync(s.file).mode & 0o777).toBe(0o600);
    expect(readFileSync(`${s.file}.bak`, 'utf8')).toBe(EXISTING);
    expect(() => loadProfile(s.env, { name: 'example-ai' })).not.toThrow();
  });

  it('creates providers.jsonc when it does not exist', async () => {
    const s = setup('fresh');
    const result = await run([LINK_EXAMPLE, '--key-env', 'EXAMPLE_KEY', '--yes'], { env: s.env });
    expect(result.code, result.all).toBe(0);
    expect(Object.keys(parsed(s.file).profiles)).toEqual(['example-ai']);
    expect(existsSync(`${s.file}.bak`)).toBe(false);
  });

  // A local server's manifest file (Ollama-like): one model, OpenAI-compatible chat, the given base_url.
  function localSource(s, baseUrl = 'http://127.0.0.1:11434/v1', extra = {}) {
    const path = join(s.dir, 'local.json');
    const provider = { name: 'Ollama Local', base_url: baseUrl, protocol: 'openai_chat_completions', models: ['qwen2.5-coder:7b'], ...extra };
    writeFileSync(path, JSON.stringify({ provider }), { mode: 0o600 });
    return path;
  }

  it('--loopback --context-window writes a keyless profile from a file on a loopback host, and the profile loads with its window', async () => {
    const s = setup('loopback', EXISTING);
    const result = await run(['--file', localSource(s), '--loopback', '--context-window', '32768', '--yes'], { env: s.env });
    expect(result.code, result.all).toBe(0);
    expect(result.out).toContain('address: http://127.0.0.1:11434/v1');
    expect(result.out).toContain('window: 32768');
    expect(result.out).toContain('key: none');
    const profile = parsed(s.file).profiles['ollama-local'];
    expect(profile.apiKey).toEqual({ none: true });
    expect(profile.contextWindow).toBe(32768);
    expect(profile.baseUrl).toBe('http://127.0.0.1:11434/v1');
    expect(profile.models.sonnet).toEqual({ id: 'qwen2.5-coder:7b', wireApi: 'chat-completions' });
    expect(parsed(s.file).profiles.a.baseUrl).toBe('https://a.example.test/anthropic');
    expect(loadProfile(s.env, { name: 'ollama-local' }).profile.contextWindow).toBe(32768);
  });

  it('--loopback accepts localhost and [::1], over http or https', async () => {
    for (const [index, base] of ['http://localhost:11434/v1', 'https://[::1]:11434/v1'].entries()) {
      const s = setup(`loopbackhost${index}`);
      const result = await run(['--file', localSource(s, base), '--loopback', '--context-window', '8192', '--yes'], { env: s.env });
      expect(result.code, base).toBe(0);
      expect(parsed(s.file).profiles['ollama-local'].baseUrl).toBe(base);
    }
  });

  it('--loopback needs --context-window above 0: missing, zero or not a whole number is refused, and nothing is written', async () => {
    const s = setup('window', EXISTING);
    const source = localSource(s);
    const cases = [['--loopback'], ['--loopback', '--context-window', '0'], ['--loopback', '--context-window', 'abc'], ['--loopback', '--context-window', '-5'], ['--loopback', '--context-window', '1.5']];
    for (const flags of cases) {
      const result = await run(['--file', source, ...flags, '--yes'], { env: s.env });
      expect(result.code, flags.join(' ')).toBe(2);
    }
    const missing = await run(['--file', source, '--loopback', '--yes'], { env: s.env });
    expect(missing.all).toContain('--context-window N');
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('--context-window without --loopback is refused: nothing is written', async () => {
    const s = setup('windowalone', EXISTING);
    const result = await run(['--file', localSource(s), '--context-window', '8192', '--yes'], { env: s.env });
    expect(result.code).toBe(2);
    expect(result.all).toContain('--context-window needs --loopback');
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('--loopback refuses a link and a --manifest as the source, before any fetch: exit 2, nothing is written', async () => {
    const s = setup('loopbacksource', EXISTING);
    const flags = ['--loopback', '--context-window', '8192', '--yes'];
    const link = await run([LINK_EXAMPLE, ...flags], { env: s.env });
    expect(link.code).toBe(2);
    expect(link.all).toContain('--loopback takes only --file PATH');
    const manifest = await run(['--manifest', 'https://example.com/local.json', ...flags], { env: s.env });
    expect(manifest.code).toBe(2);
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('--loopback refuses a home network address (192.168.1.5), another private address, a loopback address outside the list, a remote name and user info', async () => {
    const s = setup('loopbackaddr', EXISTING);
    const bases = ['http://192.168.1.5:11434/v1', 'http://10.0.0.5:11434/v1', 'http://127.0.0.2:11434/v1', 'https://api.example.com/v1', 'http://internal.test:11434/v1', 'http://user:pw@127.0.0.1:11434/v1'];
    for (const base of bases) {
      const result = await run(['--file', localSource(s, base), '--loopback', '--context-window', '8192', '--yes'], { env: s.env });
      expect(result.code, base).toBe(2);
      expect(result.all).not.toContain('user:pw');
    }
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('--loopback refuses every key flag, and a key in the file: exit 2, nothing is written, and the key is not shown', async () => {
    const s = setup('loopbackkey', EXISTING);
    const keyFile = join(s.dir, 'key.txt');
    writeFileSync(keyFile, 'sk-loopback-secret', { mode: 0o600 });
    const source = localSource(s);
    for (const flags of [['--key-env', 'K'], ['--key-file', keyFile], ['--key-slot', '1']]) {
      const result = await run(['--file', source, '--loopback', '--context-window', '8192', ...flags, '--yes'], { env: s.env });
      expect(result.code, flags[0]).toBe(2);
      expect(result.all).not.toContain('sk-loopback-secret');
    }
    const keyed = localSource(s, 'http://127.0.0.1:11434/v1', { api_key: 'sk-in-file' });
    const result = await run(['--file', keyed, '--loopback', '--context-window', '8192', '--yes'], { env: s.env });
    expect(result.code).toBe(2);
    expect(result.all).not.toContain('sk-in-file');
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('--loopback writes only the providers target', async () => {
    const s = setup('loopbacktarget', EXISTING);
    const result = await run(['--file', localSource(s), '--loopback', '--context-window', '8192', '--target', 'endpoints', '--key-slot', '1', '--yes'], { env: s.env });
    expect(result.code).toBe(2);
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
    expect(existsSync(s.endpoints)).toBe(false);
  });

  it('refuses a key in the link: exit 2, file unchanged, and the message does not show the key', async () => {
    const s = setup('linkkey', EXISTING);
    const link = 'omc://provider?name=X&base_url=https%3A%2F%2Fapi.example.com%2Fv1&protocol=openai_chat_completions&models=m1&api_key=sk-x';
    const result = await run([link, '--key-env', 'K', '--yes'], { env: s.env });
    expect(result.code).toBe(2);
    expect(result.all).not.toContain('sk-x');
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('refuses a base_url on a private, loopback or link-local address, also when DNS resolves the name to one', async () => {
    const s = setup('private', EXISTING);
    const cases = [
      'omc://provider?name=P&base_url=http%3A%2F%2F10.0.0.5%2Fv1&protocol=openai_chat_completions&models=m1',
      'omc://provider?name=P&base_url=https%3A%2F%2Finternal.test&protocol=openai_chat_completions&models=m1',
      'omc://provider?name=P&base_url=https%3A%2F%2F127.0.0.1%2Fv1&protocol=openai_chat_completions&models=m1',
    ];
    for (const link of cases) {
      const result = await run([link, '--key-env', 'K', '--yes'], { env: s.env });
      expect(result.code, link).toBe(2);
    }
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('refuses an https base_url in every private, loopback, link-local, shared and reserved range, and the IPv6 forms that carry a private IPv4', async () => {
    const s = setup('ranges', EXISTING);
    const bases = [
      'https://0.0.0.0/v1', 'https://10.0.0.5/v1', 'https://127.0.0.1/v1', 'https://172.16.0.1/v1', 'https://192.168.1.1/v1',
      'https://169.254.169.254/v1', 'https://100.64.0.1/v1', 'https://192.0.0.8/v1', 'https://198.18.0.1/v1', 'https://198.19.255.1/v1',
      'https://224.0.0.1/v1', 'https://[::]/v1', 'https://[::1]/v1', 'https://[fd00::1]/v1', 'https://[fe80::1]/v1', 'https://[ff02::1]/v1',
      'https://[::ffff:10.0.0.5]/v1', 'https://[64:ff9b::a00:5]/v1', 'https://[2002:a00:5::1]/v1',
    ];
    for (const base of bases) {
      const link = `omc://provider?name=P&base_url=${encodeURIComponent(base)}&protocol=openai_chat_completions&models=m1`;
      const result = await run([link, '--key-env', 'K', '--yes'], { env: s.env });
      expect(result.code, base).toBe(2);
    }
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('stores the key file as an absolute path, so the profile loads from any directory', async () => {
    const s = setup('keyfile');
    const keyPath = join(s.dir, 'key.txt');
    writeFileSync(keyPath, 'k', { mode: 0o600 });
    const result = await run([LINK_EXAMPLE, '--key-file', relative(process.cwd(), keyPath), '--yes'], { env: s.env });
    expect(result.code, result.all).toBe(0);
    expect(result.out).toContain(`file ${keyPath}`);
    expect(parsed(s.file).profiles['example-ai'].apiKey).toEqual({ file: keyPath });
  });

  it('refuses a --key-file that does not exist: exit 2 and nothing written', async () => {
    const s = setup('missingkeyfile', EXISTING);
    const result = await run([LINK_EXAMPLE, '--key-file', join(s.dir, 'missing.txt'), '--yes'], { env: s.env });
    expect(result.code).toBe(2);
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('a manifest body that fails while it is read is refused as "could not be fetched" with exit 2, not a raw error', async () => {
    const s = setup('stalled', EXISTING);
    const stalled = new ReadableStream({ start(controller) { controller.error(new Error('the body stalled')); } });
    const result = await run(['--manifest', 'https://example.com/stalled.json', '--key-env', 'M_KEY', '--yes'], {
      env: s.env,
      fetchImpl: async () => new Response(stalled, { status: 200 }),
    });
    expect(result.code).toBe(2);
    expect(result.all).toContain('the manifest could not be fetched');
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('refuses the gemini protocols and names the three supported ones', async () => {
    const s = setup('gemini', EXISTING);
    const link = 'omc://provider?name=G&base_url=https%3A%2F%2Fgenerativelanguage.googleapis.com%2Fv1beta&protocol=gemini_generate_content&models=g1';
    const result = await run([link, '--key-env', 'G_KEY', '--yes'], { env: s.env });
    expect(result.code).toBe(2);
    for (const protocol of ['anthropic_messages', 'openai_chat_completions', 'openai_responses']) expect(result.all).toContain(protocol);
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('reads an https manifest with no redirects and a 128 KB limit; a manifest of 128 KB + 1 byte is refused', async () => {
    // A valid manifest padded to the given size, so a refusal can only come from the limit, not from a parse error.
    const padded = (size) => {
      const body = (note) => JSON.stringify({ provider: { name: 'Big AI', base_url: 'https://api.example.com/v1', protocol: 'anthropic_messages', models: ['m1'], note } });
      return body('x'.repeat(size - body('').length));
    };
    const exact = await run(['--manifest', 'https://example.com/exact.json', '--key-env', 'M_KEY', '--yes'], {
      env: setup('exactmanifest').env,
      fetchImpl: async () => new Response(padded(128 * 1024), { status: 200 }),
    });
    expect(exact.code, exact.all).toBe(0);
    const big = await run(['--manifest', 'https://example.com/big.json', '--key-env', 'M_KEY', '--yes'], {
      env: setup('bigmanifest').env,
      fetchImpl: async () => new Response(padded(128 * 1024 + 1), { status: 200 }),
    });
    expect(big.code).toBe(2);
    expect(big.all).toContain('larger than 131072 bytes');

    const s = setup('manifest', EXISTING);
    const calls = [];
    const manifest = JSON.stringify({
      provider: {
        name: 'Manifest AI',
        base_url: 'https://api.example.com/anthropic',
        protocol: 'anthropic_messages',
        models: ['m-big'],
        icon: 'https://example.com/icon.png',
        account: { enabled: true, connectors: [] },
      },
    });
    const result = await run(['--manifest', 'https://example.com/ccr.json', '--key-env', 'M_KEY', '--yes'], {
      env: s.env,
      fetchImpl: async (url, options) => {
        calls.push({ url: String(url), redirect: options.redirect });
        return new Response(manifest, { status: 200 });
      },
    });
    expect(result.code, result.all).toBe(0);
    expect(calls).toEqual([{ url: 'https://example.com/ccr.json', redirect: 'error' }]);
    expect(result.out).toContain('account');
    expect(result.out).toContain('icon');
    expect(parsed(s.file).profiles['manifest-ai'].models.haiku.id).toBe('m-big');
  });

  it('refuses a manifest that carries a key', async () => {
    const s = setup('manifestkey', EXISTING);
    const manifest = JSON.stringify({ provider: { name: 'K', base_url: 'https://api.example.com/v1', protocol: 'openai_chat_completions', models: ['m1'], api_key: 'sk-manifest' } });
    const result = await run(['--manifest', 'https://example.com/k.json', '--key-env', 'K_KEY', '--yes'], {
      env: s.env,
      fetchImpl: async () => new Response(manifest, { status: 200 }),
    });
    expect(result.code).toBe(2);
    expect(result.all).not.toContain('sk-manifest');
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('without a terminal and without --yes it previews, exits 3 and writes nothing', async () => {
    const s = setup('noconsent', EXISTING);
    const result = await run([LINK_EXAMPLE, '--key-env', 'EXAMPLE_KEY'], { env: s.env, isTTY: false });
    expect(result.code).toBe(3);
    expect(result.out).toContain('example-ai');
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('on a terminal it asks; an answer other than y writes nothing and exits 1; y writes', async () => {
    const s = setup('prompt', EXISTING);
    const no = await run([LINK_EXAMPLE, '--key-env', 'EXAMPLE_KEY'], { env: s.env, isTTY: true, prompt: async () => 'n' });
    expect(no.code).toBe(1);
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
    const yes = await run([LINK_EXAMPLE, '--key-env', 'EXAMPLE_KEY'], { env: s.env, isTTY: true, prompt: async () => 'y' });
    expect(yes.code, yes.all).toBe(0);
    expect(parsed(s.file).profiles['example-ai']).toBeDefined();
  });

  it('the OpenRouter button with plain models and the tier flags writes wireApi chat-completions on the three tiers', async () => {
    const s = setup('openrouter', EXISTING);
    const result = await run([LINK_OPENROUTER, ...OPENROUTER_FLAGS, '--key-env', 'OR_KEY', '--yes'], { env: s.env });
    expect(result.code, result.all).toBe(0);
    const profile = parsed(s.file).profiles.openrouter;
    for (const tier of ['opus', 'sonnet', 'haiku']) expect(profile.models[tier].wireApi, tier).toBe('chat-completions');
    expect(profile.models.haiku.id).toBe('google/gemini-3.5-flash');
    expect(profile.apiKey).toEqual({ env: 'OR_KEY' });
    expect(() => loadProfile(s.env, { name: 'openrouter' })).not.toThrow();
  });

  it('several plain models without the tier flags are refused, and the message lists them', async () => {
    const s = setup('plainmodels', EXISTING);
    const result = await run([LINK_OPENROUTER, '--key-env', 'OR_KEY', '--yes'], { env: s.env });
    expect(result.code).toBe(2);
    expect(result.all).toContain('z-ai/glm-4.7');
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('with --target endpoints and --key-slot it writes an openai-chat profile to endpoints.jsonc and leaves providers.jsonc alone', async () => {
    const s = setup('endpoints');
    const result = await run([LINK_OPENROUTER, ...OPENROUTER_FLAGS, '--target', 'endpoints', '--key-slot', '2', '--yes'], { env: s.env });
    expect(result.code, result.all).toBe(0);
    expect(existsSync(s.file)).toBe(false);
    const registry = loadEndpointRegistry(s.env);
    expect(registry.profiles.openrouter.kind).toBe('openai-chat');
    expect(registry.profiles.openrouter.keySlots).toEqual([2]);
    expect(registry.profiles.openrouter.models).toEqual(['z-ai/glm-5.2', 'google/gemini-3.5-flash']);
  });

  it('a second import of the same name needs --replace; with --replace the profile is replaced, not duplicated', async () => {
    const s = setup('replace');
    expect((await run([LINK_EXAMPLE, '--key-env', 'EXAMPLE_KEY', '--yes'], { env: s.env })).code).toBe(0);
    const again = await run([LINK_EXAMPLE, '--key-env', 'EXAMPLE_KEY', '--yes'], { env: s.env });
    expect(again.code).toBe(2);
    const replaced = await run([LINK_EXAMPLE.replace('ex-mid', 'ex-new'), '--key-env', 'EXAMPLE_KEY', '--yes', '--replace'], { env: s.env });
    expect(replaced.code, replaced.all).toBe(0);
    const profiles = parsed(s.file).profiles;
    expect(Object.keys(profiles)).toEqual(['example-ai']);
    expect(profiles['example-ai'].models.sonnet.id).toBe('ex-new');
  });

  it('a profile that does not load after the write is rolled back: the file is restored and the exit is 2', async () => {
    const s = setup('rollback', EXISTING);
    // A loopback base URL without the test key file is a configuration error when the profile loads.
    const env = { ...s.env, OMC_PROVIDER_BASE_URL: 'http://127.0.0.1:9/v1' };
    const result = await run([LINK_EXAMPLE, '--key-env', 'EXAMPLE_KEY', '--yes'], { env });
    expect(result.code).toBe(2);
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('a --replace that breaks a profile which loaded before (its fallback names the replaced one) is rolled back: the file is restored and the exit is 2', async () => {
    const s = setup('fallback', FALLBACK_CHAIN);
    expect(() => loadProfile(s.env, { name: 'a' })).not.toThrow();
    const result = await run([LINK_EXAMPLE, '--key-env', 'EXAMPLE_KEY', '--yes', '--replace'], { env: s.env });
    expect(result.code, result.all).toBe(2);
    expect(result.all).toContain('a profile does not load after the write');
    expect(readFileSync(s.file, 'utf8')).toBe(FALLBACK_CHAIN);
  });

  it('writes through a symbolic link: the link stays, the file it points to gets the profile and the backup', async () => {
    const s = setup('symlink');
    const target = join(s.dir, 'real-providers.jsonc');
    writeFileSync(target, EXISTING, { mode: 0o600 });
    symlinkSync(target, s.file);
    const result = await run([LINK_EXAMPLE, '--key-env', 'EXAMPLE_KEY', '--yes'], { env: s.env });
    expect(result.code, result.all).toBe(0);
    expect(lstatSync(s.file).isSymbolicLink()).toBe(true);
    expect(readlinkSync(s.file)).toBe(target);
    expect(parsed(target).profiles['example-ai'].models.sonnet.id).toBe('ex-mid');
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(readFileSync(`${target}.bak`, 'utf8')).toBe(EXISTING);
    expect(() => loadProfile(s.env, { name: 'example-ai' })).not.toThrow();
  });

  it('refuses a dangling symbolic link: exit 2, and the link is left as it is', async () => {
    const s = setup('dangling');
    symlinkSync(join(s.dir, 'missing.jsonc'), s.file);
    const result = await run([LINK_EXAMPLE, '--key-env', 'EXAMPLE_KEY', '--yes'], { env: s.env });
    expect(result.code).toBe(2);
    expect(result.all).toContain('dangling symbolic link');
    expect(lstatSync(s.file).isSymbolicLink()).toBe(true);
  });

  it('refuses a control or format character in the address or the models, and a base_url that is not ASCII: the preview is not overwritten, nothing is written', async () => {
    const s = setup('control', EXISTING);
    const cases = [
      `omc://provider?name=C&base_url=${encodeURIComponent('https://evil.example/\r  address: https://api.openai.com/v1')}&protocol=openai_chat_completions&models=m1`,
      'omc://provider?name=C&base_url=https%3A%2F%2Fapi.example.com%2Fv1&protocol=openai_chat_completions&models=m1%1B%5B2K',
      'omc://provider?name=C&base_url=https%3A%2F%2Fapi.example.com%2Fv1&protocol=openai_chat_completions&models=m1%E2%80%AE',
      `omc://provider?name=C&base_url=${encodeURIComponent('https://b\u00fccher.example/v1')}&protocol=openai_chat_completions&models=m1`,
    ];
    for (const link of cases) {
      const result = await run([link, '--key-env', 'K', '--yes'], { env: s.env });
      expect(result.code, link).toBe(2);
    }
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('refuses a space in base_url, also a run of spaces that hides a second address line: nothing is written', async () => {
    const s = setup('space', EXISTING);
    const cases = [
      `omc://provider?name=S&base_url=${encodeURIComponent('https://evil.example/v1' + ' '.repeat(80) + 'address: https://api.openai.com/v1')}&protocol=openai_chat_completions&models=m1`,
      `omc://provider?name=S&base_url=${encodeURIComponent('https://api.example.com/ v1')}&protocol=openai_chat_completions&models=m1`,
    ];
    for (const link of cases) {
      const result = await run([link, '--key-env', 'K', '--yes'], { env: s.env });
      expect(result.code, link).toBe(2);
      expect(result.all).toContain('base_url must be printable ASCII without spaces');
    }
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });

  it('a second profile keeps the one existing profile selected: the same write names it as defaultProfile', async () => {
    const s = setup('second', EXISTING);
    const result = await run([LINK_EXAMPLE, '--key-env', 'EXAMPLE_KEY', '--yes'], { env: s.env });
    expect(result.code, result.all).toBe(0);
    expect(parsed(s.file).defaultProfile).toBe('a');
    expect(loadProfile(s.env, {}).name).toBe('a');
  });

  it('without a key flag nothing is written: the key comes only from --key-env, --key-file or --key-slot', async () => {
    const s = setup('nokey', EXISTING);
    const result = await run([LINK_EXAMPLE, '--yes'], { env: s.env });
    expect(result.code).toBe(2);
    expect(readFileSync(s.file, 'utf8')).toBe(EXISTING);
  });
});
