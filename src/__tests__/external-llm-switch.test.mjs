/* global Response */
// security.disableExternalLLM as the scripts read it (scripts/lib/external-llm.mjs): the endpoint pool of the background model,
// the auto memory pipeline run as a process, and the local Jev server run as a process. A remote address is a fake that counts
// its requests (a fetch stub, or a preload for the child process); an address on this machine is a real loopback server.
import { execFile, spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import process from 'node:process';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { backgroundRefusal, completeInBackground } from '../../scripts/lib/background-model.mjs';
import { externalLlmDisabled } from '../../scripts/lib/external-llm.mjs';
import { createMemoryEgress } from '../../scripts/lib/memory-egress.mjs';

const AUTO_MEMORY = fileURLToPath(new URL('../../scripts/auto-memory.mjs', import.meta.url));
const JEV_SERVER = fileURLToPath(new URL('../../scripts/jev-local-server.mjs', import.meta.url));
const HOUR = 60 * 60 * 1000;

const boxes = [];
afterAll(() => {
  for (const root of boxes) rmSync(root, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// A sandbox with its own user config directory, an empty project directory and the working directory set to the empty one.
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'external-llm-switch-'));
  boxes.push(root);
  const box = {
    root,
    xdg: join(root, 'xdg'),
    home: join(root, 'home'),
    cfg: join(root, 'claude'),
    project: join(root, 'project'),
    empty: join(root, 'empty'),
    hold: join(root, 'state', 'endpoint-hold.json'),
    profiles: join(root, 'endpoints.jsonc'),
  };
  for (const dir of [box.xdg, box.home, box.project, box.empty]) mkdirSync(dir, { recursive: true });
  vi.spyOn(process, 'cwd').mockReturnValue(box.empty);
  return box;
}

function userConfig(box, text) {
  mkdirSync(join(box.xdg, 'claude-omc'), { recursive: true });
  writeFileSync(join(box.xdg, 'claude-omc', 'config.jsonc'), text);
}

function projectConfig(dir, text) {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'omc.jsonc'), text);
}

function profilesFile(box, profile) {
  writeFileSync(box.profiles, JSON.stringify({ primary: 'main', profiles: { main: profile } }));
  return box.profiles;
}

// The egress object of a sandbox: its directories are `cwd` (the project by default) and `extraDirs`; the user config is the sandbox's.
function egressOf(box, { cwd = box.project, extraDirs = [] } = {}) {
  return createMemoryEgress({ cwd, gitTop: null, anchor: cwd, root: cwd, memoryRoot: null, locationUnknown: false, extraDirs, env: { XDG_CONFIG_HOME: box.xdg } });
}

const DISABLED = '{\n  // no external models\n  "security": { "disableExternalLLM": true, },\n}\n';
const messages = [{ role: 'system', content: 'Summarize.' }, { role: 'user', content: 'transcript: plain' }];
const endpointEnv = (box, extra = {}) => ({
  PATH: process.env.PATH,
  XDG_CONFIG_HOME: box.xdg,
  OMC_BACKGROUND_BACKEND: 'endpoint',
  OMC_ENDPOINT_KEY_1: 'k1-secret',
  OMC_ENDPOINT_PROFILES_FILE: box.profiles,
  ...extra,
});

function okResponse(content) {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
}

// A loopback endpoint that answers every request and records it.
function loopbackEndpoint() {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      hits.push(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'endpoint says hi' } }] }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, hits, close: () => new Promise((done) => srv.close(done)) })));
}

describe('externalLlmDisabled', () => {
  it('is off when nothing sets it', () => {
    const box = sandbox();
    expect(externalLlmDisabled(undefined, { XDG_CONFIG_HOME: box.xdg })).toBe(false);
  });

  it('is on for OMC_SECURITY=strict', () => {
    const box = sandbox();
    expect(externalLlmDisabled(undefined, { XDG_CONFIG_HOME: box.xdg, OMC_SECURITY: 'strict' })).toBe(true);
  });

  it('is on when the user config sets it, comments and trailing commas read raw', () => {
    const box = sandbox();
    userConfig(box, DISABLED);
    expect(externalLlmDisabled(undefined, { XDG_CONFIG_HOME: box.xdg })).toBe(true);
  });

  it('is on when the project config of CLAUDE_PROJECT_DIR sets it, and when the cwd argument holds one', () => {
    const box = sandbox();
    projectConfig(box.project, '{"security":{"disableExternalLLM":true}}');
    expect(externalLlmDisabled(undefined, { XDG_CONFIG_HOME: box.xdg, CLAUDE_PROJECT_DIR: box.project })).toBe(true);
    expect(externalLlmDisabled(box.project, { XDG_CONFIG_HOME: box.xdg })).toBe(true);
  });

  it('stays off for a value of false and for a config file that does not parse', () => {
    const box = sandbox();
    userConfig(box, '{"security":{"disableExternalLLM":false}}');
    projectConfig(box.project, '{"security":');
    expect(externalLlmDisabled(box.project, { XDG_CONFIG_HOME: box.xdg, CLAUDE_PROJECT_DIR: box.project })).toBe(false);
  });
});

describe('the endpoint pool of the background model', () => {
  it('refuses a remote profile with the key name, even with remoteOk, and sends no request', async () => {
    const box = sandbox();
    userConfig(box, DISABLED);
    const fetchStub = vi.fn(async () => okResponse('remote says hi'));
    vi.stubGlobal('fetch', fetchStub);
    profilesFile(box, { baseUrl: 'https://api.example.test/v1', model: 'm', keySlots: [1], remoteOk: true });
    const env = endpointEnv(box);
    const error = await completeInBackground({ purpose: 'test', messages, env, holdFile: box.hold, egress: egressOf(box) }).catch((caught) => caught);
    expect(error).toMatchObject({ kind: 'refused' });
    expect(error.message).toContain('security.disableExternalLLM');
    expect(fetchStub).not.toHaveBeenCalled();
    expect(backgroundRefusal(env, egressOf(box))).toContain('security.disableExternalLLM');
  });

  it('reads the switch of the egress directory when the working directory does not hold it, and refuses the remote profile', async () => {
    const box = sandbox();
    projectConfig(box.project, '{"security":{"disableExternalLLM":true}}');
    const fetchStub = vi.fn(async () => okResponse('remote says hi'));
    vi.stubGlobal('fetch', fetchStub);
    profilesFile(box, { baseUrl: 'https://api.example.test/v1', model: 'm', keySlots: [1], remoteOk: true });
    const env = endpointEnv(box);
    expect(backgroundRefusal(env, egressOf(box, { cwd: box.empty }))).toBeUndefined();
    expect(backgroundRefusal(env, egressOf(box))).toContain('security.disableExternalLLM');
    const error = await completeInBackground({ purpose: 'test', messages, env, holdFile: box.hold, egress: egressOf(box) }).catch((caught) => caught);
    expect(error).toMatchObject({ kind: 'refused' });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('still answers a profile on this machine', async () => {
    const box = sandbox();
    userConfig(box, DISABLED);
    const srv = await loopbackEndpoint();
    try {
      profilesFile(box, { baseUrl: `http://127.0.0.1:${srv.port}/v1`, model: 'm', keySlots: [1] });
      const env = endpointEnv(box);
      const answer = await completeInBackground({ purpose: 'test', messages, env, holdFile: box.hold, egress: egressOf(box) });
      expect(answer.text).toBe('endpoint says hi');
      expect(srv.hits).toHaveLength(1);
      expect(backgroundRefusal(env, egressOf(box))).toBeUndefined();
    } finally {
      await srv.close();
    }
  });

  it('without an egress object the endpoint pool is refused, so no switch is read and no request leaves', async () => {
    const box = sandbox();
    userConfig(box, DISABLED);
    const fetchStub = vi.fn(async () => okResponse('remote says hi'));
    vi.stubGlobal('fetch', fetchStub);
    profilesFile(box, { baseUrl: 'https://api.example.test/v1', model: 'm', keySlots: [1], remoteOk: true });
    const env = endpointEnv(box);
    expect(backgroundRefusal(env)).toContain('egress is required');
    const error = await completeInBackground({ purpose: 'test', messages, env, holdFile: box.hold }).catch((caught) => caught);
    expect(error).toMatchObject({ kind: 'fatal' });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('without the switch a remote profile with remoteOk is called as before', async () => {
    const box = sandbox();
    const fetchStub = vi.fn(async () => okResponse('remote says hi'));
    vi.stubGlobal('fetch', fetchStub);
    profilesFile(box, { baseUrl: 'https://api.example.test/v1', model: 'm', keySlots: [1], remoteOk: true });
    const answer = await completeInBackground({ purpose: 'test', messages, env: endpointEnv(box), holdFile: box.hold, egress: egressOf(box) });
    expect(answer.text).toBe('remote says hi');
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });
});

// Runs the real auto memory script on a project with one old session. The remote profile is a fake: a preload counts the URLs
// it is asked for and answers them, so no request leaves the test.
async function runAutoMemory(box, env) {
  const claudeProjects = join(box.cfg, 'projects', realpathSync(box.project).replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(claudeProjects, { recursive: true });
  const transcript = join(claudeProjects, 'old.jsonl');
  const stamp = new Date().toISOString();
  writeFileSync(transcript, [
    JSON.stringify({ type: 'user', timestamp: stamp, cwd: realpathSync(box.project), message: { role: 'user', content: 'Fix the build.' } }),
    JSON.stringify({ type: 'assistant', timestamp: stamp, cwd: realpathSync(box.project), message: { role: 'assistant', content: [{ type: 'text', text: 'Done: the build uses tabs.' }] } }),
  ].join('\n') + '\n');
  const at = new Date(Date.now() - 20 * HOUR);
  utimesSync(transcript, at, at);
  const preload = join(box.root, 'fake-remote.mjs');
  writeFileSync(preload, `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url) => {
  appendFileSync(process.env.FETCH_LOG, \`\${url}\\n\`);
  return new Response(JSON.stringify({ choices: [{ message: { content: 'remote answer' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
};
`);
  const childEnv = {
    PATH: process.env.PATH,
    HOME: box.home,
    CLAUDE_CONFIG_DIR: box.cfg,
    XDG_CONFIG_HOME: box.xdg,
    OMC_AUTO_MEMORY: '1',
    OMC_BACKGROUND_BACKEND: 'endpoint',
    OMC_ENDPOINT_KEY_1: 'k1-secret',
    OMC_ENDPOINT_PROFILES_FILE: box.profiles,
    FETCH_LOG: join(box.root, 'fetch.log'),
    NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
    ...env,
  };
  return new Promise((resolve) => {
    execFile(process.execPath, [AUTO_MEMORY, '--rebuild', '--project', box.project], { cwd: box.empty, env: childEnv, encoding: 'utf8', timeout: 60000 }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr, fetchLog: childEnv.FETCH_LOG });
    });
  });
}

describe('auto memory run as a process', () => {
  it('with the switch sends no request to a remote profile and says why', async () => {
    const box = sandbox();
    userConfig(box, DISABLED);
    profilesFile(box, { baseUrl: 'https://api.example.test/v1', model: 'm', keySlots: [1], remoteOk: true });
    const result = await runAutoMemory(box);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('security.disableExternalLLM');
    expect(existsSync(result.fetchLog)).toBe(false);
  }, 90000);

  it('with the switch in the project config of --project sends no request, run from another working directory', async () => {
    const box = sandbox();
    projectConfig(box.project, '{"security":{"disableExternalLLM":true}}');
    profilesFile(box, { baseUrl: 'https://api.example.test/v1', model: 'm', keySlots: [1], remoteOk: true });
    const result = await runAutoMemory(box);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('security.disableExternalLLM');
    expect(existsSync(result.fetchLog)).toBe(false);
  }, 90000);

  it('without the switch the same remote profile is asked', async () => {
    const box = sandbox();
    profilesFile(box, { baseUrl: 'https://api.example.test/v1', model: 'm', keySlots: [1], remoteOk: true });
    const result = await runAutoMemory(box);
    expect(readFileSync(result.fetchLog, 'utf8')).toContain('https://api.example.test/v1');
  }, 90000);
});

// The local Jev server as a process: it exits at start with a remote engine and the switch on; it listens otherwise.
function freePort() {
  return new Promise((resolve) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function startJevServer(env, port) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [JEV_SERVER, '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.includes('listening')) resolve({ listening: true, child });
    });
    child.on('exit', (code) => resolve({ listening: false, code, child }));
  });
}

describe('local Jev server run as a process', () => {
  it('does not start with a remote engine while the switch is on', async () => {
    const box = sandbox();
    userConfig(box, DISABLED);
    const result = spawnSync(process.execPath, [JEV_SERVER, '--port', String(await freePort())], {
      env: { PATH: process.env.PATH, XDG_CONFIG_HOME: box.xdg, OMC_JEV_LOCAL_BACKEND: 'https://engine.example.test/v1' },
      encoding: 'utf8',
      timeout: 15000,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('listening');
    expect(result.stderr).toContain('security.disableExternalLLM');
  });

  it('starts with an engine on this machine while the switch is on', async () => {
    const box = sandbox();
    userConfig(box, DISABLED);
    const started = await startJevServer({ PATH: process.env.PATH, XDG_CONFIG_HOME: box.xdg, OMC_JEV_LOCAL_BACKEND: 'http://127.0.0.1:9/v1' }, await freePort());
    try {
      expect(started.listening).toBe(true);
    } finally {
      started.child.kill();
    }
  });

  it('starts with a remote engine when the switch is off', async () => {
    const box = sandbox();
    const started = await startJevServer({ PATH: process.env.PATH, XDG_CONFIG_HOME: box.xdg, OMC_JEV_LOCAL_BACKEND: 'https://engine.example.test/v1' }, await freePort());
    try {
      expect(started.listening).toBe(true);
    } finally {
      started.child.kill();
    }
  });
});
