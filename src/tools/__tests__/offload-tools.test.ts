/**
 * offload_task: registration (only in the offload group of OMC_ENABLE_TOOLS), its input schema, and the handler run against a
 * fake provider on 127.0.0.1 through the offload worker script. The project is this repository.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAllTools, buildListToolsResponse } from '../../mcp/tool-registry.js';

const KEY = 'FAKE-KEY-OFFLOAD-TOOL-0123456789';
const SLOW = 60000;

let tmp: string;
let server: Server;
const seen: Array<{ body: string; authorization: string | undefined }> = [];
let savedProfiles: string | undefined;

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      seen.push({ body, authorization: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_tool',
          type: 'message',
          role: 'assistant',
          model: 'fixture',
          content: [{ type: 'text', text: 'SUMMARY-TEXT' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 11, output_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const { port } = server.address() as AddressInfo;

  tmp = mkdtempSync(join(tmpdir(), 'offload-tools-'));
  mkdirSync(join(tmp, 'home'), { recursive: true });
  const keyFile = join(tmp, 'fake.key');
  writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  const profileFile = join(tmp, 'providers.jsonc');
  const doc = {
    defaultProfile: 'acme',
    profiles: {
      acme: {
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: { file: keyFile },
        stateDir: join(tmp, 'state'),
        models: {
          opus: { id: 'big-model' },
          sonnet: { id: 'mid-model' },
          haiku: { id: 'small-model' },
        },
        offload: {
          tasks: {
            sum: { kind: 'summarize', model: 'haiku' },
            gen: { kind: 'generate', model: 'sonnet' },
          },
        },
      },
    },
  };
  writeFileSync(profileFile, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  savedProfiles = process.env.OMC_PROVIDER_PROFILES_FILE;
  process.env.OMC_PROVIDER_PROFILES_FILE = profileFile;
});

afterAll(async () => {
  if (savedProfiles === undefined) delete process.env.OMC_PROVIDER_PROFILES_FILE;
  else process.env.OMC_PROVIDER_PROFILES_FILE = savedProfiles;
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(tmp, { recursive: true, force: true });
});

function offloadTool() {
  const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'offload' }).find((t) => t.name === 'offload_task');
  if (!tool) throw new Error('offload_task is not registered with OMC_ENABLE_TOOLS=offload');
  return tool;
}

describe('offload_task registration', () => {
  it('is absent from the default tool list', () => {
    const names = buildListToolsResponse('', buildAllTools({})).tools.map((t) => t.name);
    expect(names).not.toContain('offload_task');
  });

  it('is registered under the offload category when the group is enabled', () => {
    expect(offloadTool().category).toBe('offload');
  });

  it('names the two built-in tasks in the description', () => {
    const entry = buildListToolsResponse('', buildAllTools({ OMC_ENABLE_TOOLS: 'offload' })).tools.find(
      (t) => t.name === 'offload_task',
    );
    expect(entry?.description).toContain('"summary"');
    expect(entry?.description).toContain('"log-digest"');
  });

  it('is hidden when OMC_DISABLE_TOOLS names the offload group', () => {
    const names = buildListToolsResponse('offload', buildAllTools({ OMC_ENABLE_TOOLS: 'offload' })).tools.map((t) => t.name);
    expect(names).not.toContain('offload_task');
  });

  it('exposes task, text, files and target, with task required', () => {
    const entry = buildListToolsResponse('', buildAllTools({ OMC_ENABLE_TOOLS: 'offload' })).tools.find(
      (t) => t.name === 'offload_task',
    );
    expect(entry).toBeDefined();
    expect(Object.keys(entry?.inputSchema.properties ?? {}).sort()).toEqual(['files', 'target', 'task', 'text']);
    expect(entry?.inputSchema.required).toEqual(['task']);
  });
});

describe('offload_task handler', () => {
  it('summarizes a project file on the profile model, frames the answer and puts the cost line last', async () => {
    const before = seen.length;
    const result = await offloadTool().handler({ task: 'sum', text: 'What is the package name?', files: ['package.json'] });
    expect(result.isError).toBeFalsy();
    const text = result.content[0].text;
    expect(text).toContain('SUMMARY-TEXT');
    expect(text).toContain('UNTRUSTED CLI RESPONSE (offload_task:sum)');
    expect(text).not.toContain('sent to:');
    const lines = text.trimEnd().split('\n');
    expect(lines[lines.length - 1]).toBe('worker: in 11 / out 2 tokens');
    expect(seen).toHaveLength(before + 1);
    const sent = seen[seen.length - 1];
    expect(sent.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(sent.body).model).toBe('small-model');
    expect(JSON.parse(sent.body).messages[0].content).toContain('--- FILE package.json ---');
    const ledger = readFileSync(join(tmp, 'state', 'offload', 'ledger.jsonl'), 'utf8').trim().split('\n');
    expect(JSON.parse(ledger[ledger.length - 1])).toMatchObject({ task: 'sum', tier: 'haiku', input_tokens: 11, output_tokens: 2 });
  }, SLOW);

  it('generate writes the answer under the file root and returns the path and the line count', async () => {
    const root = join(tmp, 'generate-root');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'tpl.txt'), 'TEMPLATE\n');
    const savedRoot = process.env.OMC_PROVIDER_FILE_ROOT;
    process.env.OMC_PROVIDER_FILE_ROOT = root;
    try {
      const before = seen.length;
      const result = await offloadTool().handler({ task: 'gen', text: 'a one-line file', files: ['tpl.txt'], target: 'generated.txt' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('wrote generated.txt (1 lines)');
      expect(readFileSync(join(root, 'generated.txt'), 'utf8')).toBe('SUMMARY-TEXT');
      expect(seen).toHaveLength(before + 1);
      expect(JSON.parse(seen[seen.length - 1].body).model).toBe('mid-model');
    } finally {
      if (savedRoot === undefined) delete process.env.OMC_PROVIDER_FILE_ROOT;
      else process.env.OMC_PROVIDER_FILE_ROOT = savedRoot;
    }
  }, SLOW);

  it('a built-in task prints the sent-to line right before the cost line', async () => {
    const result = await offloadTool().handler({ task: 'summary', text: 'What is the package name?', files: ['package.json'] });
    expect(result.isError).toBeFalsy();
    const lines = result.content[0].text.trimEnd().split('\n');
    expect(lines[lines.length - 2]).toBe(`sent to: 127.0.0.1:${(server.address() as AddressInfo).port} (small-model)`);
    expect(lines[lines.length - 1]).toBe('worker: in 11 / out 2 tokens');
    expect(result.content[0].text).not.toContain(KEY);
  }, SLOW);

  it('refuses a file outside the project as an error result, with no provider call', async () => {
    const before = seen.length;
    const result = await offloadTool().handler({ task: 'sum', text: 'q', files: ['/etc/hostname'] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('outside the worktree');
    expect(seen).toHaveLength(before);
  }, SLOW);

  it('reports an unknown task as an error result', async () => {
    const result = await offloadTool().handler({ task: 'nope', text: 'q', files: ['package.json'] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('nope');
  }, SLOW);
});
