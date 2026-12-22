import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ocPathTool } from '../oc-path-tools.js';
import { buildAllTools } from '../../mcp/tool-registry.js';
import { clearSecurityConfigCache } from '../../lib/security-config.js';
import { parse as parseYaml } from 'yaml';

const CONFIG_JSONC = `{ // komentarz
  "plugins": {
    "github": {
      "enabled": false,
    },
  },
}
`;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

type Result = { content: Array<{ text: string }>; isError?: boolean };

function textOf(result: Result): string {
  return result.content.map((c) => c.text).join('\n');
}

function call(args: Record<string, unknown>): Promise<Result> {
  return ocPathTool.handler(args) as Promise<Result>;
}

describe('oc_path tool', () => {
  let root: string;
  let savedCwd: string;
  const originalSecurity = process.env.OMC_SECURITY;

  beforeEach(() => {
    savedCwd = process.cwd();
    root = mkdtempSync(join(tmpdir(), 'oc-path-tool-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    process.chdir(root);
    delete process.env.OMC_SECURITY;
    clearSecurityConfigCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(savedCwd);
    if (originalSecurity === undefined) delete process.env.OMC_SECURITY;
    else process.env.OMC_SECURITY = originalSecurity;
    clearSecurityConfigCache();
    rmSync(root, { recursive: true, force: true });
  });

  it('set changes only the value and keeps comments and trailing commas', async () => {
    writeFileSync(join(root, 'config.jsonc'), CONFIG_JSONC);
    const result = await call({ action: 'set', address: 'oc://config.jsonc/plugins/github/enabled', value: 'true' });
    expect(result.isError).toBeUndefined();
    expect(readFileSync(join(root, 'config.jsonc'), 'utf8')).toBe(
      CONFIG_JSONC.replace('"enabled": false', '"enabled": true'),
    );
    const resolved = await call({ action: 'resolve', address: 'oc://config.jsonc/plugins/github/enabled' });
    expect(textOf(resolved)).toBe('true');
  });

  it('set with dryRun returns a unified diff and leaves the file unchanged', async () => {
    writeFileSync(join(root, 'config.jsonc'), CONFIG_JSONC);
    const before = sha256(CONFIG_JSONC);
    const result = await call({
      action: 'set',
      address: 'oc://config.jsonc/plugins/github/enabled',
      value: 'true',
      dryRun: true,
    });
    expect(result.isError).toBeUndefined();
    const diff = textOf(result);
    expect(diff).toContain('-      "enabled": false,');
    expect(diff).toContain('+      "enabled": true,');
    expect(sha256(readFileSync(join(root, 'config.jsonc'), 'utf8'))).toBe(before);
  });

  it('rejects a non-boolean dryRun and leaves the file unchanged', async () => {
    writeFileSync(join(root, 'cfg.json'), '{"a":1}\n');
    const result = await call({ action: 'set', address: 'oc://cfg.json/a', value: '2', dryRun: 'true' });
    expect(result.isError).toBe(true);
    expect(readFileSync(join(root, 'cfg.json'), 'utf8')).toBe('{"a":1}\n');
  });

  it('refuses a wildcard in set and leaves the file unchanged', async () => {
    writeFileSync(join(root, 'config.jsonc'), CONFIG_JSONC);
    const result = await call({ action: 'set', address: 'oc://config.jsonc/plugins/*/enabled', value: 'true' });
    expect(result.isError).toBe(true);
    expect(readFileSync(join(root, 'config.jsonc'), 'utf8')).toBe(CONFIG_JSONC);
  });

  it('refuses a value that carries the masking marker and leaves the file unchanged', async () => {
    writeFileSync(join(root, 'config.jsonc'), '{ "token": "old" }\n');
    const result = await call({ action: 'set', address: 'oc://config.jsonc/token', value: 'sk-***' });
    expect(result.isError).toBe(true);
    expect(readFileSync(join(root, 'config.jsonc'), 'utf8')).toBe('{ "token": "old" }\n');
  });

  it('resolve shows a stored masking marker as [REDACTED]', async () => {
    writeFileSync(join(root, 'config.jsonc'), '{ "token": "sk-***" }\n');
    const result = await call({ action: 'resolve', address: 'oc://config.jsonc/token' });
    expect(textOf(result)).toBe('sk-[REDACTED]');
  });

  it('refuses to insert a key that carries the masking marker', async () => {
    writeFileSync(join(root, 'config.jsonc'), '{ "plugins": {} }\n');
    const result = await call({ action: 'set', address: 'oc://config.jsonc/plugins/+sk-***', value: 'true' });
    expect(result.isError).toBe(true);
    expect(readFileSync(join(root, 'config.jsonc'), 'utf8')).toBe('{ "plugins": {} }\n');
  });

  it('find lists every match of a wildcard with its line', async () => {
    writeFileSync(
      join(root, 'config.jsonc'),
      '{\n  "plugins": {\n    "a": { "enabled": true },\n    "b": { "enabled": false },\n    "c": {}\n  }\n}\n',
    );
    const result = await call({ action: 'find', address: 'oc://config.jsonc/plugins/*/enabled' });
    const lines = textOf(result).split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^line \d+: oc:\/\/config\.jsonc\/plugins\/a\/enabled$/);
    expect(lines[1]).toMatch(/^line \d+: oc:\/\/config\.jsonc\/plugins\/b\/enabled$/);
  });

  it('find caps its output at 4000 bytes and counts the omitted matches', async () => {
    const entries = Array.from({ length: 400 }, (_, i) => `"k${i}": { "enabled": true }`);
    writeFileSync(join(root, 'big.json'), `{ "items": { ${entries.join(', ')} } }\n`);
    const result = await call({ action: 'find', address: 'oc://big.json/items/*/enabled' });
    const text = textOf(result);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(4000);
    expect(text).toMatch(/\d+ more matches omitted \(400 in big\.json\)/);
  });

  it('resolve caps a long value at 16000 bytes and says how many bytes were left out', async () => {
    writeFileSync(join(root, 'long.json'), JSON.stringify({ text: 'x'.repeat(40000) }));
    const text = textOf(await call({ action: 'resolve', address: 'oc://long.json/text' }));
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(16100);
    expect(text).toMatch(/\n\.\.\. \d+ more bytes omitted$/);
  });

  it('set with dryRun caps a long one-line diff at 16000 bytes and still leaves the file unchanged', async () => {
    const original = `${JSON.stringify({ a: 'x'.repeat(20000) })}\n`;
    writeFileSync(join(root, 'long-value.json'), original);
    const result = await call({
      action: 'set',
      address: 'oc://long-value.json/a',
      value: 'y'.repeat(20000),
      dryRun: true,
    });
    const text = textOf(result);
    expect(result.isError).toBeUndefined();
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(16100);
    expect(text).toMatch(/\n\.\.\. \d+ more bytes omitted$/);
    expect(readFileSync(join(root, 'long-value.json'), 'utf8')).toBe(original);
  });

  it('validate reports an invalid file as an error and leaves it unchanged', async () => {
    writeFileSync(join(root, 'bad.json'), '{ "a": 1,, }\n');
    const result = await call({ action: 'validate', address: 'oc://bad.json' });
    expect(result.isError).toBe(true);
    expect(readFileSync(join(root, 'bad.json'), 'utf8')).toBe('{ "a": 1,, }\n');
  });

  it('refuses a file kind it does not handle', async () => {
    writeFileSync(join(root, 'notes.txt'), 'a: 1\n');
    const result = await call({ action: 'resolve', address: 'oc://notes.txt/a' });
    expect(result.isError).toBe(true);
  });

  it('sets the title in Markdown frontmatter and leaves the rest of the file byte for byte', async () => {
    const md = '---\ntitle: A\n---\n\n# Heading\n\nBody text  \n';
    writeFileSync(join(root, 'note.md'), md);
    const result = await call({ action: 'set', address: 'oc://note.md/[frontmatter]/title', value: 'B' });
    expect(result.isError).toBeUndefined();
    expect(readFileSync(join(root, 'note.md'), 'utf8')).toBe(md.replace('title: A', 'title: B'));
  });

  it('set on a Markdown list item field changes only that field', async () => {
    const md = '# Title\n\n## Tasks\n\n- owner: alice\n- owner: bob\n';
    writeFileSync(join(root, 'plan.md'), md);
    const result = await call({ action: 'set', address: 'oc://plan.md/tasks/#0/owner', value: 'carol' });
    expect(result.isError).toBeUndefined();
    expect(readFileSync(join(root, 'plan.md'), 'utf8')).toBe(md.replace('- owner: alice', '- owner: carol'));
  });

  it('refuses a Markdown value that carries the masking marker', async () => {
    const md = '---\ntitle: A\n---\n';
    writeFileSync(join(root, 'note.md'), md);
    const result = await call({ action: 'set', address: 'oc://note.md/[frontmatter]/title', value: 'sk-***' });
    expect(result.isError).toBe(true);
    expect(readFileSync(join(root, 'note.md'), 'utf8')).toBe(md);
  });

  it('set on a YAML scalar changes only that value and keeps the rest of a non-default style file byte for byte', async () => {
    const yaml = 'service:\n    name: old # keep\n    ports:\n    - 80\n    - 443\n';
    writeFileSync(join(root, 'plan.yaml'), yaml);
    const result = await call({ action: 'set', address: 'oc://plan.yaml/service/name', value: 'new' });
    expect(result.isError).toBeUndefined();
    expect(readFileSync(join(root, 'plan.yaml'), 'utf8')).toBe(yaml.replace('name: old', 'name: new'));
  });

  it('set on a YAML block scalar re-serialises the file and keeps the other keys', async () => {
    writeFileSync(join(root, 'script.yaml'), 'script: |\n  echo one\n  echo two\nname: keep\n');
    const result = await call({ action: 'set', address: 'oc://script.yaml/script', value: 'run' });
    expect(result.isError).toBeUndefined();
    expect(parseYaml(readFileSync(join(root, 'script.yaml'), 'utf8'))).toEqual({ script: 'run', name: 'keep' });
  });

  it('refuses a JSONL file over the 16 MB input cap before reading it into memory', async () => {
    writeFileSync(join(root, 'big.jsonl'), Buffer.alloc(16 * 1024 * 1024 + 1, 0x61));
    const result = await call({ action: 'resolve', address: 'oc://big.jsonl/L1' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('too large');
  });

  it('refuses a path that is not a regular file', async () => {
    mkdirSync(join(root, 'folder.json'));
    const result = await call({ action: 'resolve', address: 'oc://folder.json' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('not a regular file');
  });

  it('refuses a file that is not valid UTF-8 and leaves its bytes unchanged', async () => {
    const bytes = Buffer.from('{ "a": 1, "note": "\xB1" }\n', 'latin1');
    writeFileSync(join(root, 'latin.json'), bytes);
    const result = await call({ action: 'set', address: 'oc://latin.json/a', value: '2' });
    expect(result.isError).toBe(true);
    expect(readFileSync(join(root, 'latin.json')).equals(bytes)).toBe(true);
  });

  it.each([
    ['config.json', '{ "a": 1 }\n}\n'],
    ['numbers.json', '1 2\n'],
  ])('validate reports content after the JSON value in %s as an error', async (file, content) => {
    writeFileSync(join(root, file), content);
    const result = await call({ action: 'validate', address: `oc://${file}` });
    expect(result.isError).toBe(true);
    expect(readFileSync(join(root, file), 'utf8')).toBe(content);
  });

  it('validate reports a JSONL line with content after its JSON value as an error', async () => {
    writeFileSync(join(root, 'tail.jsonl'), '{"a":1}\n{"a":1} x\n');
    const result = await call({ action: 'validate', address: 'oc://tail.jsonl' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('line 2');
  });

  it('validate reports a YAML parse error', async () => {
    writeFileSync(join(root, 'bad.yaml'), 'key: value\n  bad indent: oops\n');
    const result = await call({ action: 'validate', address: 'oc://bad.yaml' });
    expect(result.isError).toBe(true);
  });

  it('refuses a symlink that points outside the project root when tool paths are restricted', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'oc-path-outside-'));
    try {
      writeFileSync(join(outside, 'x.json'), '{ "a": 1 }\n');
      symlinkSync(join(outside, 'x.json'), join(root, 'link.json'));
      process.env.OMC_SECURITY = 'strict';
      clearSecurityConfigCache();
      const result = await call({ action: 'set', address: 'oc://link.json/a', value: '2' });
      expect(result.isError).toBe(true);
      expect(readFileSync(join(outside, 'x.json'), 'utf8')).toBe('{ "a": 1 }\n');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  const SESSION_JSONL = [
    '{"event":"tool_call","name":"a"}',
    '{"event":"start"}',
    '{"event":"tool_call","name":"b"}',
    '{"event":"end"}',
    '{"event":"tool_call","name":"c"}',
    '',
  ].join('\n');

  it('find on JSONL with a predicate lists each matching line', async () => {
    writeFileSync(join(root, 'session.jsonl'), SESSION_JSONL);
    const result = await call({ action: 'find', address: 'oc://session.jsonl/[event=tool_call]/name' });
    const lines = textOf(result).split('\n');
    expect(lines).toEqual([
      'line 1: oc://session.jsonl/L1/name',
      'line 3: oc://session.jsonl/L3/name',
      'line 5: oc://session.jsonl/L5/name',
    ]);
  });

  it('set replaces one field of one JSONL line and keeps the other lines', async () => {
    writeFileSync(join(root, 'session.jsonl'), SESSION_JSONL);
    const result = await call({ action: 'set', address: 'oc://session.jsonl/L3/name', value: 'z' });
    expect(result.isError).toBeUndefined();
    expect(readFileSync(join(root, 'session.jsonl'), 'utf8')).toBe(
      SESSION_JSONL.replace('"name":"b"', '"name":"z"'),
    );
  });

  it('set on JSONL refuses a value that carries the masking marker', async () => {
    writeFileSync(join(root, 'session.jsonl'), SESSION_JSONL);
    const result = await call({ action: 'set', address: 'oc://session.jsonl/L1/name', value: 'sk-***' });
    expect(result.isError).toBe(true);
    expect(readFileSync(join(root, 'session.jsonl'), 'utf8')).toBe(SESSION_JSONL);
  });

  it('set with the + address appends a JSONL line', async () => {
    writeFileSync(join(root, 'session.jsonl'), SESSION_JSONL);
    const result = await call({ action: 'set', address: 'oc://session.jsonl/+', value: '{"event":"end2"}' });
    expect(result.isError).toBeUndefined();
    expect(readFileSync(join(root, 'session.jsonl'), 'utf8')).toBe(`${SESSION_JSONL}{"event":"end2"}\n`);
  });

  it('validate reports the first JSONL line that is not JSON', async () => {
    writeFileSync(join(root, 'bad.jsonl'), '{"a":1}\nnot json\n');
    const result = await call({ action: 'validate', address: 'oc://bad.jsonl' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('line 2');
  });

  it('find lists a Markdown key that contains the masking marker instead of refusing the whole call', async () => {
    writeFileSync(join(root, 'f.md'), '## Notes\n- ***Warning***: check disk\n- plain: x\n');
    const result = await call({ action: 'find', address: 'oc://f.md/notes/*/*' });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('***Warning***');
    expect(textOf(result)).toMatch(/\/plain$/m);
  });

  it('set with valueJson fills a JSON null placeholder with a JSON value', async () => {
    writeFileSync(join(root, 'cfg.json'), '{ "apiKey": null }\n');
    const result = await call({ action: 'set', address: 'oc://cfg.json/apiKey', value: '"abc"', valueJson: true });
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(readFileSync(join(root, 'cfg.json'), 'utf8'))).toEqual({ apiKey: 'abc' });
  });

  it('find on a JSON object of 100,000 keys stays within 5 seconds and caps its output', async () => {
    const entries = Array.from({ length: 100_000 }, (_, i) => `"k${i}": ${i}`);
    writeFileSync(join(root, 'wide.json'), `{ ${entries.join(', ')} }\n`);
    const start = performance.now();
    const result = await call({ action: 'find', address: 'oc://wide.json/*' });
    expect(performance.now() - start).toBeLessThan(5000);
    expect(textOf(result)).toMatch(/\(100000 in wide\.json\)/);
  });

  it('is absent from the registry unless the path group is enabled', () => {
    const names = (env: Record<string, string | undefined>) => buildAllTools(env).map((tool) => tool.name);
    expect(names({})).not.toContain('oc_path');
    expect(names({ OMC_ENABLE_TOOLS: 'path' })).toContain('oc_path');
    expect(names({ OMC_ENABLE_TOOLS: 'path', OMC_DISABLE_TOOLS: 'path' })).not.toContain('oc_path');
  });
});
