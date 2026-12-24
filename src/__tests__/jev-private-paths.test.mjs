/* global performance */
/**
 * Tests of the private path mask (scripts/lib/jev-private-paths.mjs, OMC_JEV_COMPACT_PRIVATE_PATHS) and of its use
 * through maskJevState. Every path is invented.
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import process from 'node:process';
import * as store from '../../scripts/lib/secret-store.mjs';
import { fileURLToPath, URL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

import { omitSecretLines } from '../../hooks/jev-compaction.mjs';
import { driveForms } from '../../scripts/lib/jev-mask.mjs';
import { PRIVATE_PATH_MARKER, privatePathMask, pruningExcerpt, servedModelForLog } from '../../scripts/lib/jev-private-paths.mjs';
import { JevStateMaskError, LINE_EXTENSION, SECRET_LINE, WINDOW_MARGIN, maskJevState } from '../../scripts/lib/jev-state-mask.mjs';

const maskOf = (list, extra = {}) => privatePathMask({ OMC_JEV_COMPACT_PRIVATE_PATHS: list, ...extra });
const LIST = ' /vol/Acme-Ledger/ , x:\\Acme\\Plans,/depot/zeta.books,kappa-box,\\\\vault-host\\share';
const hide = maskOf(LIST);
const M = PRIVATE_PATH_MARKER;
const B = '\\';

describe('privatePathMask: a drive letter in the Windows, Git Bash and WSL spellings', () => {
  const windows = maskOf('C:\\Users\\u\\Ledger');
  const gitBash = maskOf('/c/data/clients');
  it.each([
    `open C:${B}Users${B}u${B}Ledger${B}q3.csv`,
    'open /c/Users/u/Ledger/q3.csv',
    'open /mnt/c/users/U/ledger/q3.csv',
    'open c:/users/u/ledger/q3.csv',
  ])('hides %j for an entry written as a Windows path', (text) => {
    expect(windows(text)).toBe(`open ${M}`);
  });

  it.each([
    `open C:${B}data${B}clients${B}x.txt`,
    'open /mnt/c/data/clients/x.txt',
    'open c:/data/clients/x.txt',
  ])('hides %j for an entry written in the Git Bash form', (text) => {
    expect(gitBash(text)).toBe(`open ${M}`);
  });

  it('does not hide the Git Bash form of a Windows entry after a name character', () => {
    expect(windows('cc -I/c/Users/u/Ledger/q3.csv')).toBe('cc -I/c/Users/u/Ledger/q3.csv');
  });
  it('does not hide a longer name that starts the same way', () => {
    expect(windows('open /c/Users/u/Ledgers/q3.csv')).toBe('open /c/Users/u/Ledgers/q3.csv');
  });
});

describe('pruningExcerpt: what context-pruning sends of a tool result', () => {
  const env = { OMC_JEV_COMPACT_PRIVATE_PATHS: 'C:\\Users\\u\\Ledger' };
  it.each([
    ['a Windows path', 'C:\\Users\\u\\Ledger\\q3.csv'],
    ['a Git Bash path', '/c/Users/u/Ledger/q3.csv'],
    ['a WSL path', '/mnt/c/users/U/ledger/q3.csv'],
  ])('sends nothing of a read of a private file given as %s: neither its name nor the start of its text', (_label, file_path) => {
    const sent = pruningExcerpt('Q3 total: 4711 EUR\nsecond line', { tool: 'Read', input: { file_path }, cwd: '/work/project' }, env);
    expect(sent).toBe('');
    expect(sent).not.toMatch(/q3|ledger|4711/i);
  });

  it('keeps the text of another file, with the private paths in it hidden', () => {
    expect(pruningExcerpt('see C:\\Users\\u\\Ledger\\q3.csv', { tool: 'Read', input: { file_path: '/work/readme.md' }, cwd: '/work/project' }, env)).toBe(`see ${M}`);
  });

  it('keeps the text when no private path is configured', () => {
    expect(pruningExcerpt('Q3 total', { tool: 'Read', input: { file_path: 'C:\\Users\\u\\Ledger\\q3.csv' }, cwd: '/work/project' }, {})).toBe('Q3 total');
  });

  it('sends nothing of a call that names no file while an entry is set', () => {
    expect(pruningExcerpt('plain text', { tool: 'WebFetch', input: {}, cwd: '/work/project' }, env)).toBe('');
  });
});

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

describe('pruningExcerpt: the calls that send nothing', () => {
  const env = { OMC_JEV_COMPACT_PRIVATE_PATHS: 'C:\\Users\\u\\Ledger' };
  const cwd = '/work/project';
  it.each(['Bash', 'PowerShell', 'Monitor'])('sends nothing of a %s call while an entry is set, whatever its command', (tool) => {
    expect(pruningExcerpt('Q3 total: 4711 EUR', { tool, input: { command: 'echo hi' }, cwd }, env)).toBe('');
  });
  it.each([
    ['a Grep whose path is private (Git Bash form)', 'Grep', { pattern: 'total', path: '/c/Users/u/Ledger' }],
    ['a Grep whose path is private (WSL form)', 'Grep', { pattern: 'total', path: '/mnt/c/users/U/ledger' }],
    ['a WebFetch that names a private path in its url', 'WebFetch', { url: 'https://example.test/?p=C:/Users/u/Ledger/q3.csv' }],
  ])('sends nothing of %s', (_label, tool, input) => {
    expect(pruningExcerpt('q3.csv:1:Q3 total: 4711 EUR', { tool, input, cwd }, env)).toBe('');
  });
  it('sends nothing of a relative file path while the directory of the call is private', () => {
    expect(pruningExcerpt('Q3 total', { tool: 'Read', input: { file_path: 'q3.csv' }, cwd: '/c/Users/u/Ledger' }, env)).toBe('');
  });
  it('sends nothing of a Grep without a path while the directory of the call is not known', () => {
    expect(pruningExcerpt('Q3 total', { tool: 'Grep', input: { pattern: 'total' } }, env)).toBe('');
  });
  it('keeps the text of a relative file path in a directory that is not private', () => {
    expect(pruningExcerpt('Q3 total', { tool: 'Read', input: { file_path: 'q3.csv' }, cwd }, env)).toBe('Q3 total');
  });
  it.each(['TaskOutput', 'Task', 'Agent', 'Glob', 'Write', 'mcp__files__read'])('sends nothing of a %s result while an entry is set', (tool) => {
    expect(pruningExcerpt('Q3 total', { tool, input: { task_id: 'b1', prompt: 'read the ledger', pattern: '*' }, cwd }, env)).toBe('');
  });
  it.each([
    ['a relative path that climbs into the private directory', 'C:\\Users\\u\\x', '..\\Ledger\\q3.csv'],
    ['a relative path that enters it', 'C:\\Users\\u', 'Ledger\\q3.csv'],
    ['a path with . and .. segments into it', 'C:\\Users\\u', '.\\Ledger\\sub\\..\\q3.csv'],
    ['an absolute path with .. segments into it', cwd, 'C:\\Users\\u\\Other\\..\\Ledger\\q3.csv'],
  ])('sends nothing of a Read of %s', (_label, dir, file_path) => {
    expect(pruningExcerpt('Q3 total', { tool: 'Read', input: { file_path }, cwd: dir }, env)).toBe('');
  });
  it('sends nothing of a Read whose path holds an environment variable, an encoded character or a URL scheme', () => {
    for (const file_path of ['$HOME/Ledger/q3.csv', '%USERPROFILE%\\Ledger\\q3.csv', 'C:%5CUsers%5Cu%5CLedger%5Cq3.csv', 'file:///C:/Users/u/Ledger/q3.csv']) {
      expect(pruningExcerpt('Q3 total', { tool: 'Read', input: { file_path }, cwd }, env), file_path).toBe('');
    }
  });
  it('sends nothing of a relative Read when the directory of the call is not an absolute path', () => {
    expect(pruningExcerpt('Q3 total', { tool: 'Read', input: { file_path: 'q3.csv' }, cwd: 'project' }, env)).toBe('');
    expect(pruningExcerpt('Q3 total', { tool: 'Read', input: { file_path: 'q3.csv' } }, env)).toBe('');
  });
  it('sends the text of a Read that resolves outside the list, with the private paths in it hidden', () => {
    expect(pruningExcerpt('see C:\\Users\\u\\Ledger\\q3.csv', { tool: 'Read', input: { file_path: '../readme.md' }, cwd: 'C:\\Users\\u\\x' }, env)).toBe(`see ${M}`);
  });
  it('hides a drive path that follows a JSON newline in the text of a Read outside the list', () => {
    const sent = pruningExcerpt('{"content":"x\\nC:\\\\Users\\\\u\\\\Ledger\\\\q3.csv"}', { tool: 'Read', input: { file_path: '/work/readme.md' }, cwd }, env);
    expect(sent).toContain(M);
    expect(sent).not.toMatch(/ledger|q3/i);
  });
  it('a bare drive entry holds the Read of a file on that drive; any other Read is sent as it is', () => {
    const drive = { OMC_JEV_COMPACT_PRIVATE_PATHS: 'D:\\' };
    expect(pruningExcerpt('Q3 total', { tool: 'Read', input: { file_path: 'D:\\x\\y.txt' }, cwd }, drive)).toBe('');
    expect(pruningExcerpt('Q3 total', { tool: 'Read', input: { file_path: '/work/readme.md' }, cwd }, drive)).toBe('Q3 total');
    expect(pruningExcerpt('Q3 total', { tool: 'Bash', input: { command: 'ls' }, cwd }, drive)).toBe('');
  });
  it('the list of only a bare drive in another spelling counts too; short entries alone do not', () => {
    expect(pruningExcerpt('Q3 total', { tool: 'Read', input: { file_path: 'C:\\x' }, cwd }, { OMC_JEV_COMPACT_PRIVATE_PATHS: 'ab, /,C:\\' })).toBe('');
    expect(pruningExcerpt('Q3 total', { tool: 'Read', input: { file_path: 'C:\\x' }, cwd }, { OMC_JEV_COMPACT_PRIVATE_PATHS: 'ab, /' })).toBe('Q3 total');
  });
});

describe('a drive letter in the spellings of a listed path', () => {
  it('a WSL entry names the drive in the Windows and Git Bash spellings too', () => {
    const hideDrive = maskOf('/mnt/d');
    expect(hideDrive('open D:\\x\\y')).toBe(`open ${M}`);
    expect(hideDrive('open /d/x')).toBe(`open ${M}`);
    expect(hideDrive('open /mnt/d/x')).toBe(`open ${M}`);
    expect(hideDrive('open /data/x')).toBe('open /data/x');
  });
  it('a Git Bash entry does not hide a longer name that only ends the same way', () => {
    const hideSrc = maskOf('/c/src');
    expect(hideSrc('open bindings/c/src/foo.c')).toBe(`open bindings${M}`);
    expect(hideSrc('open /c/srcutil.c')).toBe('open /c/srcutil.c');
    expect(hideSrc('open /c/src/a.c')).toBe(`open ${M}`);
  });
  it('the compaction hook reads the drive forms derived from a Windows entry as a whole name; an entry as written as before', () => {
    const derived = ['c:/src'];
    expect(omitSecretLines('bindings/c/src/foo.c', derived)).toBe('bindings/c/src/foo.c');
    expect(omitSecretLines('/c/srcutil.c', derived)).toBe('/c/srcutil.c');
    expect(omitSecretLines('-I/c/src/a.c', derived)).toBe('-I/c/src/a.c');
    expect(omitSecretLines('/c/src/a.c', derived)).toBe(SECRET_LINE);
    expect(omitSecretLines('/mnt/c/src/a.c', derived)).toBe(SECRET_LINE);
    expect(omitSecretLines('-I/c/src/a.c', ['/c/src'])).toBe(SECRET_LINE);
    expect(omitSecretLines('bindings/c/src/foo.c', ['/c/src'])).toBe(SECRET_LINE);
  });
  it('the Git Bash form after a JSON escape letter keeps its place in the mask; a "." or "~" before it does not', () => {
    const hideSrc = maskOf('/c/src');
    expect(hideSrc('x\\n/c/src/a.c')).toBe(`x\\n${M}`);
    expect(hideSrc('x\\t/c/src/a.c')).toBe(`x\\t${M}`);
    expect(hideSrc('x\\r/c/src/a.c')).toBe(`x\\r${M}`);
    expect(hideSrc('./c/src/a.c')).toBe(`.${M}`);
    expect(hideSrc('~/c/src/a.c')).toBe(`~${M}`);
  });
  it('the compaction hook holds a bare drive entry in its three spellings, and a drive form after a JSON escape letter', () => {
    const forms = ['d:'].flatMap(driveForms);
    expect(omitSecretLines('open D:/x', forms)).toBe(SECRET_LINE);
    expect(omitSecretLines('open /d/x', forms)).toBe(SECRET_LINE);
    expect(omitSecretLines('open /mnt/d/x', forms)).toBe(SECRET_LINE);
    expect(omitSecretLines('x\\nD:\\x', forms)).toBe(SECRET_LINE);
  });
  it('the compaction hook reads the Git Bash form after a JSON escape letter, and not after "." or "~"', () => {
    const forms = ['c:/src'];
    for (const escape of ['\\n', '\\t', '\\r']) expect(omitSecretLines(`x${escape}/c/src/a.c`, forms), escape).toBe(SECRET_LINE);
    expect(omitSecretLines('./c/src/a.c', forms)).toBe('./c/src/a.c');
    expect(omitSecretLines('~/c/src/a.c', forms)).toBe('~/c/src/a.c');
  });
});

// A real run of the hook: a stub Jev records the request, and the excerpt of context-pruning is read from it.
describe('post-tool-verifier: the excerpt context-pruning sends, read from the request of the real hook', () => {
  const LIST = 'C:\\Users\\u\\Ledger';
  // The input, the list and the secret may be functions of the paths of the run (root, home, cwd, priv). rawRequests collects the body
  // of each request as it was sent, so a test can look for a secret in the whole request.
  async function sentExcerpts(input, list, secret, rawRequests = []) {
    const root = mkdtempSync(join(tmpdir(), 'pruning-excerpt-'));
    const home = join(root, 'home');
    const cwd = join(root, 'project');
    const priv = join(root, 'private');
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    mkdirSync(priv, { recursive: true });
    const scene = { root, home, cwd, priv };
    const body = typeof input === 'function' ? input(scene) : input;
    const listed = typeof list === 'function' ? list(scene) : list;
    const stored = typeof secret === 'function' ? secret(scene) : secret;
    if (stored !== undefined) store.setSecret(join(home, 'omc', 'secrets'), { name: 'PRUNE_SECRET', kind: 'env', value: stored, allowedHosts: [] });
    const bodies = [];
    const server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        rawRequests.push(body);
        bodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ answers: { unknown: { type: 'noul', noul: 0 } } }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('OMC_JEV')));
      Object.assign(env, {
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        CLAUDE_PLUGIN_ROOT: '',
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_STATE_DIR: '',
        TYPESAFE_API_KEY: 'test-key',
        OMC_JEV: 'context-pruning:active',
        OMC_JEV_LOG_DIR: join(root, 'jev-log'),
        OMC_JEV_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
        OMC_JEV_TIMEOUT_MS: '10000',
      });
      if (listed !== undefined) env.OMC_JEV_COMPACT_PRIVATE_PATHS = listed;
      if (stored !== undefined) Object.assign(env, { OMC_HOME: join(home, 'omc'), OMC_ENABLE_TOOLS: 'secrets' });
      await new Promise((resolve, reject) => {
        const child = execFile(process.execPath, [join(ROOT, 'scripts', 'post-tool-verifier.mjs')], { cwd, encoding: 'utf8', timeout: 30_000, env }, (error) => (error ? reject(error) : resolve()));
        child.stdin.end(JSON.stringify({ cwd, session_id: 'session-1', context_window: { used_percentage: 80 }, ...body }));
      });
      return bodies.flatMap((body) => (body.state?.candidates ?? []).map((candidate) => candidate.excerpt));
    } finally {
      await new Promise((resolve) => server.close(resolve));
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  it('a Read of a private file given in the Windows spelling: nothing of it is sent', async () => {
    expect(await sentExcerpts({ tool_name: 'Read', tool_input: { file_path: 'C:\\Users\\u\\Ledger\\q3.csv' }, tool_response: 'Q3 total: 4711 EUR\nsecond line' }, LIST)).toEqual(['']);
  }, 60_000);
  it('a Grep under a private directory given in the Git Bash spelling: nothing of its output is sent', async () => {
    expect(await sentExcerpts({ tool_name: 'Grep', tool_input: { pattern: 'total', path: '/c/Users/u/Ledger', output_mode: 'content' }, tool_response: { content: 'q3.csv:1:Q3 total: 4711 EUR' } }, LIST)).toEqual(['']);
  }, 60_000);
  it('a Bash command that reads a private file in the WSL spelling: nothing of its output is sent', async () => {
    expect(await sentExcerpts({ tool_name: 'Bash', tool_input: { command: 'cat /mnt/c/users/U/ledger/q3.csv' }, tool_response: 'Q3 total: 4711 EUR' }, LIST)).toEqual(['']);
  }, 60_000);
  it('a Read of another file: its first line is sent with the private path hidden', async () => {
    expect(await sentExcerpts({ tool_name: 'Read', tool_input: { file_path: '/work/readme.md' }, tool_response: 'see C:\\Users\\u\\Ledger\\q3.csv for totals' }, LIST)).toEqual([`see ${M} for totals`]);
  }, 60_000);
  it('a secret in the path of a private file: nothing of the file is sent, the stored value does not hide the path from the decision', async () => {
    const privateDir = ({ priv: dir }) => join(dir, 'acme-corp', 'contracts');
    expect(await sentExcerpts(
      (scene) => ({ tool_name: 'Read', tool_input: { file_path: join(privateDir(scene), 'offer.md') }, tool_response: 'Offer for acme-corp: 42000 EUR' }),
      privateDir,
      'acme-corp',
    )).toEqual(['']);
  }, 60_000);
  it('a secret in the text of a file outside the list: the excerpt sent holds it masked', async () => {
    const excerpts = await sentExcerpts(
      (scene) => ({ tool_name: 'Read', tool_input: { file_path: join(scene.cwd, 'notes.md') }, tool_response: 'Client: acme-corp, see notes' }),
      ({ priv: dir }) => join(dir, 'acme-corp', 'contracts'),
      'acme-corp',
    );
    expect(excerpts.join('\n')).toContain('[REDACTED]');
    expect(excerpts.join('\n')).not.toContain('acme-corp');
  }, 60_000);
  it('a tool result given as an object, a config file whose secret holds a quote and a backslash: no form of the secret is sent', async () => {
    const requests = [];
    const excerpts = await sentExcerpts(
      (scene) => {
        const file_path = join(scene.cwd, 'config.json');
        return { tool_name: 'Read', tool_input: { file_path }, tool_response: { type: 'text', file: { filePath: file_path, content: '{"dsn":"Zq8w\\"Kwlm\\\\Ruyt"}' } } };
      },
      ({ priv: dir }) => join(dir, 'acme-corp', 'contracts'),
      'Zq8w"Kwlm\\Ruyt',
      requests,
    );
    expect(excerpts.join('\n')).toContain('[REDACTED]');
    expect(requests.join('')).not.toMatch(/Zq8w|Kwlm|Ruyt/);
  }, 60_000);
  it('a secret that holds a listed private path: none of its parts is sent', async () => {
    const requests = [];
    const excerpts = await sentExcerpts(
      (scene) => ({ tool_name: 'Read', tool_input: { file_path: join(scene.cwd, 'notes.md') }, tool_response: `connect postgres://app:pa55word@db${scene.priv}/main ok` }),
      ({ priv }) => priv,
      ({ priv }) => `postgres://app:pa55word@db${priv}/main`,
      requests,
    );
    expect(excerpts).toEqual(['connect [REDACTED] ok']);
    expect(requests.join('')).not.toMatch(/pa55word/);
  }, 60_000);
  it('without a configured entry the output of a Bash command is sent as it is', async () => {
    expect(await sentExcerpts({ tool_name: 'Bash', tool_input: { command: 'cat /mnt/c/users/U/ledger/q3.csv' }, tool_response: 'Q3 total: 4711 EUR' }, undefined)).toEqual(['Q3 total: 4711 EUR']);
  }, 60_000);
  it.each([
    ['TaskOutput', { task_id: 'b1' }],
    ['Task', { subagent_type: 'general', prompt: 'summarize every file in the ledger folder' }],
    ['Agent', { subagent_type: 'general', prompt: 'summarize every file in the ledger folder' }],
  ])('the result of a %s call: nothing of it is sent', async (tool_name, tool_input) => {
    expect(await sentExcerpts({ tool_name, tool_input, tool_response: 'Q3 total: 4711 EUR' }, LIST)).toEqual(['']);
  }, 60_000);
  it('a Grep above the private directory: nothing of its output is sent', async () => {
    expect(await sentExcerpts(({ root, priv }) => ({ tool_name: 'Grep', tool_input: { pattern: 'total', path: root, output_mode: 'content' }, tool_response: { content: `${priv}/q3.csv:1:Q3 total: 4711 EUR` } }), ({ priv }) => priv)).toEqual(['']);
  }, 60_000);
  it('a Read of a relative path that reaches the private directory: nothing is sent', async () => {
    expect(await sentExcerpts({ tool_name: 'Read', tool_input: { file_path: '../private/q3.csv' }, tool_response: 'Q3 total: 4711 EUR' }, ({ priv }) => priv)).toEqual(['']);
  }, 60_000);
  it('a Read of a path under ~ in the list: nothing is sent', async () => {
    expect(await sentExcerpts({ tool_name: 'Read', tool_input: { file_path: '~/vault/q3.csv' }, tool_response: 'Q3 total: 4711 EUR' }, ({ home }) => join(home, 'vault'))).toEqual(['']);
  }, 60_000);
  it('a Read of a path that climbs out of ~ into the list: nothing is sent', async () => {
    expect(await sentExcerpts({ tool_name: 'Read', tool_input: { file_path: '~/../private/q3.csv' }, tool_response: 'Q3 total: 4711 EUR' }, ({ priv }) => priv)).toEqual(['']);
  }, 60_000);
  it('a Read of a file outside the list: its first line is sent with the listed path hidden', async () => {
    expect(await sentExcerpts(({ priv }) => ({ tool_name: 'Read', tool_input: { file_path: '../readme.md' }, tool_response: `see ${priv}/q3.csv for totals` }), ({ priv }) => priv)).toEqual([`see ${M} for totals`]);
  }, 60_000);
  it('a bare drive entry holds the Read of a file on that drive; another Read is sent', async () => {
    expect(await sentExcerpts({ tool_name: 'Read', tool_input: { file_path: 'D:\\x\\y.txt' }, tool_response: 'Q3 total: 4711 EUR' }, 'D:\\')).toEqual(['']);
    expect(await sentExcerpts({ tool_name: 'Read', tool_input: { file_path: '/work/readme.md' }, tool_response: 'Q3 total: 4711 EUR' }, 'D:\\')).toEqual(['Q3 total: 4711 EUR']);
  }, 60_000);
  it('a Read whose text holds a drive path after a JSON newline: the path is hidden', async () => {
    const [sent] = await sentExcerpts({ tool_name: 'Read', tool_input: { file_path: '/work/readme.md' }, tool_response: { content: 'x\nC:\\Users\\u\\Ledger\\q3.csv' } }, LIST);
    expect(sent).toContain(M);
    expect(sent).not.toMatch(/ledger|q3/i);
  }, 60_000);
});

describe('privatePathMask: without a usable entry', () => {
  it.each([[undefined], [''], [' , '], ['ab, /,C:\\'], ['%2F,..'], ['~'], ['~/, ~\\ ,~//,~%2F']])('there is no mask for %j', (value) => {
    expect(privatePathMask(value === undefined ? {} : { OMC_JEV_COMPACT_PRIVATE_PATHS: value })).toBeUndefined();
  });
});

describe('privatePathMask: spellings of a listed path', () => {
  it.each([
    'cat /vol/acme-ledger',
    'cat /VOL/ACME-LEDGER/2026/sum.csv',
    'cat /vol//acme-ledger///sum.csv',
    `cat ${B}vol${B}acme-ledger${B}sum.csv`,
    'cat /vol/acme-ledger/',
  ])('hides %j', (text) => {
    expect(hide(text)).toBe(`cat ${M}`);
  });

  it('hides a Windows path in its written forms and after file:///', () => {
    expect(hide(`open X:${B}Acme${B}Plans${B}q3.docx now`)).toBe(`open ${M} now`);
    expect(hide(`{"p":"x:${B}${B}acme${B}${B}plans"}`)).toBe(`{"p":"${M}"}`);
    expect(hide('see file:///x:/acme/plans/q3.docx')).toBe(`see file:///${M}`);
    expect(hide(`dir ${B}${B}vault-host${B}share${B}a`)).toBe(`dir ${M}`);
  });

  it.each([
    ['percent-encoded', 'u=%2Fvol%2Facme-ledger%2Fsum.csv'],
    ['percent-encoded, lower case', 'u=%2fvol%2facme-ledger'],
    ['encoded twice', 'u=%252Fvol%252Facme-ledger'],
    ['encoded three times', 'u=%25252Fvol%25252Facme-ledger'],
    ['encoded backslashes', 'u=%5Cvol%5Cacme-ledger'],
    ['a JSON escaped slash', `u=${B}/vol${B}/acme-ledger`],
    ['a doubly escaped slash', `u=${B}${B}/vol${B}${B}/acme-ledger`],
    ['a unicode escape', `u=${B}u002Fvol${B}u002facme-ledger`],
    ['a unicode escape in JSON in JSON', `u=${B}${B}${B}${B}u002Fvol${B}${B}u005cacme-ledger`],
    ['a hex escape', `u=${B}x2Fvol${B}x5Cacme-ledger`],
  ])('hides a path written %s', (_how, text) => {
    expect(hide(text)).toBe(`u=${M}`);
  });

  it('hides several paths in one text and quoted ones', () => {
    expect(hide('Then "/depot/zeta.books" and `/vol/acme-ledger`, x:/acme/plans; done')).toBe(`Then "${M}" and \`${M}\`, ${M}; done`);
  });

  it('hides a path at the end of a sentence', () => {
    expect(hide('Look into /vol/acme-ledger. Then /depot/zeta.books...')).toBe(`Look into ${M}. Then ${M}...`);
  });

  it('keeps longer names and other paths', () => {
    const text = 'Keep /vol/acme-ledgers/a, /vol/acme-ledger-old/b, /vol/acme-ledger.old/c, /depot/zetaXbooks, /vol/acme and %2Fvol%2Facme-ledgers.';
    expect(hide(text)).toBe(text);
  });

  it('counts a relative entry at the start of a path and after a separator', () => {
    expect(hide('read kappa-box/a.txt')).toBe(`read ${M}`);
    expect(hide('cat ./kappa-box/a.txt /work/kappa-box/a.txt')).toBe(`cat ./${M} /work/${M}`);
    expect(hide(`type .${B}kappa-box${B}a.txt`)).toBe(`type .${B}${M}`);
    expect(hide('read docs//KAPPA-box and docs%2Fkappa-box')).toBe(`read docs//${M} and docs%2F${M}`);
    expect(maskOf('notes/q3')('cat ../notes/q3/a and ./notes/q3')).toBe(`cat ../${M} and ./${M}`);
  });

  it('does not check what stands before an entry, only that the name ends with it', () => {
    expect(hide('old-kappa-box kappa-box-old')).toBe(`old-${M} kappa-box-old`);
  });

  it('reads a leading ~ as written and as the home directory of the system and of the environment', () => {
    const own = maskOf('~/vault-notes', { HOME: '/people/avery', USERPROFILE: undefined });
    for (const text of ['~/vault-notes/q3.txt', '/people/avery/vault-notes', `${homedir()}/vault-notes/a.md`]) expect(own(`cat ${text}`)).toBe(`cat ${M}`);
    // With the root as the home directory, ~/vault-notes also stands for /vault-notes, wherever it begins.
    if (parse(homedir()).root !== homedir()) expect(own('cat /people/other/vault-notes')).toBe('cat /people/other/vault-notes');
    const windows = maskOf('~\\vault-notes', { USERPROFILE: 'C:\\Users\\avery' });
    expect(windows('type C:/users/avery/vault-notes/q.txt')).toBe(`type ${M}`);
  });

  it('skips the entries ~ and ~/ and keeps the others of the list', () => {
    const own = maskOf('~,~/,/vol/acme-ledger', { HOME: '/people/avery' });
    const text = 'cat /people/avery/x ~/y';
    expect(own(text)).toBe(text);
    expect(own('cat /vol/acme-ledger/a')).toBe(`cat ${M}`);
  });

  it('reads a listed path as text, not as an expression, in any alphabet', () => {
    const own = maskOf('/vol/a+(b)[1],/vol/Bl\u00f8rv');
    expect(own('cat /vol/a+(b)[1]/x and /VOL/BL\u00d8RV/y')).toBe(`cat ${M} and ${M}`);
    expect(own('cat /vol/aab1')).toBe('cat /vol/aab1');
  });

  it('leaves a marker that is already there, whatever the list names', () => {
    const own = maskOf('private');
    expect(own(`private/a ${M} b`)).toBe(`${M} ${M} b`);
    expect(own(own('private/a'))).toBe(M);
  });

  it('reads the first 200 entries of a long list', () => {
    const list = Array.from({ length: 201 }, (_, i) => `/vol/entry-${i}-x`).join(',');
    expect(maskOf(list)('cat /vol/entry-0-x /vol/entry-199-x/a /vol/entry-200-x/a')).toBe(`cat ${M} ${M} /vol/entry-200-x/a`);
  });

  // The compaction module reads the same key and drops a whole line that names a listed path.
  it('changes every text whose line the compaction module drops for a listed path at the start of a path', () => {
    const paths = ['/vol/acme-ledger'];
    const texts = ['/vol/acme-ledger', '"/VOL/Acme-Ledger/a"', `${B}vol${B}acme-ledger`, `${B}/vol${B}/acme-ledger`, '/vol///acme-ledger.', 'file:///vol/acme-ledger/x'];
    for (const text of texts) {
      expect(omitSecretLines(text, paths), text).not.toBe(text);
      expect(hide(text), text).toContain(M);
    }
  });

  it('changes every text whose line the compaction module drops for a relative entry, after a separator too', () => {
    for (const text of ['kappa-box', './kappa-box/a.txt', '/work/KAPPA-BOX', `.${B}kappa-box`, 'file:///work/kappa-box']) {
      expect(omitSecretLines(text, ['kappa-box']), text).not.toBe(text);
      expect(hide(text), text).toContain(M);
    }
  });
});

describe('pruningExcerpt: links and drive-relative paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'pruning-link-'));
  const priv = join(root, 'private');
  const cwd = join(root, 'project');
  mkdirSync(priv);
  mkdirSync(cwd);
  writeFileSync(join(priv, 'q3.csv'), 'Q3 total: 4711 EUR\n');
  symlinkSync(priv, join(cwd, 'link'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const text = 'Q3 total: 4711 EUR';
  it('sends nothing of a Read through a link into a listed directory', () => {
    expect(pruningExcerpt(text, { tool: 'Read', input: { file_path: join(cwd, 'link', 'q3.csv') }, cwd }, { OMC_JEV_COMPACT_PRIVATE_PATHS: priv })).toBe('');
  });
  it('sends nothing of a Read of a listed path that a link points at', () => {
    expect(pruningExcerpt(text, { tool: 'Read', input: { file_path: join(priv, 'q3.csv') }, cwd }, { OMC_JEV_COMPACT_PRIVATE_PATHS: join(cwd, 'link') })).toBe('');
  });
  it.each([
    ['\\Users\\u\\Ledger\\q3.csv', 'C:\\work'],
    ['C:Ledger\\q3.csv', 'C:\\Users\\u'],
    ['/cygdrive/c/Users/u/Ledger/q3.csv', '/work'],
  ])('sends nothing of a Read of %s', (file_path, dir) => {
    expect(pruningExcerpt(text, { tool: 'Read', input: { file_path }, cwd: dir }, { OMC_JEV_COMPACT_PRIVATE_PATHS: 'C:\\Users\\u\\Ledger' })).toBe('');
  });
});

describe('servedModelForLog', () => {
  it('returns null for a value that is not a non-empty string', () => {
    expect(servedModelForLog(undefined, {})).toBeNull();
    expect(servedModelForLog('', {})).toBeNull();
    expect(servedModelForLog(42, {})).toBeNull();
  });

  it('removes escape and other control characters and collapses white space, including line breaks', () => {
    expect(servedModelForLog('jev-2026\u001b[31m.1\u009b\r\nnext\tline', {})).toBe('jev-2026 [31m.1 next line');
  });

  it('hides a listed private path as the log does', () => {
    expect(servedModelForLog('jev-2026.1 /vol/acme-ledger/x', { OMC_JEV_COMPACT_PRIVATE_PATHS: '/vol/acme-ledger' })).toBe(`jev-2026.1 ${M}`);
  });

  it('cuts the name to 100 characters', () => {
    expect(servedModelForLog('m'.repeat(150), {})).toBe('m'.repeat(100));
  });

  it('withholds a name that holds part of the key of the environment before the cut, and cuts a name without the key as before', () => {
    const key = 'tsk-test-SECRET-KEY-8f3a2c91';
    // 95 characters that hold no part of the key, then 12 of it: the cut would keep 5 of them.
    const name = 'm'.repeat(95) + key.slice(0, 12);
    expect(servedModelForLog(name, { TYPESAFE_API_KEY: key })).toBe('[withheld]');
    expect(servedModelForLog(name, {})).toBe('m'.repeat(95) + key.slice(0, 5));
  });
});

describe('pruningExcerpt: a drive entry in another spelling of the directory, relative entries, link loops', () => {
  const root = mkdtempSync(join(tmpdir(), 'pruning-spelling-'));
  const priv = join(root, 'private');
  const project = join(root, 'project');
  mkdirSync(priv);
  mkdirSync(project);
  writeFileSync(join(priv, 'q3.csv'), 'Q3 total: 4711 EUR\n');
  writeFileSync(join(root, 'readme.md'), 'see C:\\Users\\u\\Ledger\\q3.csv for totals\n');
  symlinkSync(priv, join(project, 'link'));
  symlinkSync(join(project, 'loop'), join(project, 'loop'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const text = 'Q3 total: 4711 EUR';
  const drive = { OMC_JEV_COMPACT_PRIVATE_PATHS: 'C:\\Users\\u\\Ledger' };
  it.each([
    ['/c/Users/u', 'Ledger/q3.csv'],
    ['/mnt/c/users/U', 'Ledger/q3.csv'],
    ['C:\\Users\\u', 'Ledger\\q3.csv'],
  ])('sends nothing of a Read of %s from the directory %s, the entry being the drive path', (dir, file_path) => {
    expect(pruningExcerpt(text, { tool: 'Read', input: { file_path }, cwd: dir }, drive)).toBe('');
  });
  it('sends nothing of a Read of a listed relative entry that is a link, read from the directory of the call', () => {
    expect(pruningExcerpt(text, { tool: 'Read', input: { file_path: join(priv, 'q3.csv') }, cwd: project }, { OMC_JEV_COMPACT_PRIVATE_PATHS: 'link' })).toBe('');
  });
  it('sends nothing of a Read of a listed relative entry that is a link in a directory above the call', () => {
    expect(pruningExcerpt(text, { tool: 'Read', input: { file_path: join(priv, 'q3.csv') }, cwd: join(project, 'sub') }, { OMC_JEV_COMPACT_PRIVATE_PATHS: 'link' })).toBe('');
  });
  it('sends nothing of any tool, nor of a Read under the home directory, when the list holds only "~" (the mask skips it)', () => {
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'notes.md'), 'Q3 total: 4711 EUR\n');
    const env = { OMC_JEV_COMPACT_PRIVATE_PATHS: '~', HOME: home };
    expect(pruningExcerpt(text, { tool: 'Read', input: { file_path: join(home, 'notes.md') }, cwd: project }, env)).toBe('');
    expect(pruningExcerpt(text, { tool: 'Bash', input: { command: 'ls' }, cwd: project }, env)).toBe('');
    // A file outside the home directory too: on Windows the temp dir lies in the profile that os.homedir() names.
    expect(pruningExcerpt(text, { tool: 'Read', input: { file_path: join(parse(root).root, 'readme.md') }, cwd: project }, env)).toBe(text);
  });
  it.each(['~\\', '~//'])('sends nothing of any tool when the list holds only %j, which is the home entry in another spelling', (entry) => {
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'notes.md'), 'Q3 total: 4711 EUR\n');
    const env = { OMC_JEV_COMPACT_PRIVATE_PATHS: entry, HOME: home };
    expect(pruningExcerpt(text, { tool: 'Read', input: { file_path: join(home, 'notes.md') }, cwd: project }, env)).toBe('');
    expect(pruningExcerpt(text, { tool: 'Bash', input: { command: 'ls' }, cwd: project }, env)).toBe('');
  });
  it('withholds a Read while a relative entry is listed and the directory of the call is not known', () => {
    expect(pruningExcerpt(text, { tool: 'Read', input: { file_path: join(root, 'readme.md') } }, { OMC_JEV_COMPACT_PRIVATE_PATHS: 'link' })).toBe('');
  });
  it('withholds a Read of a file outside the list while a listed path is a link loop (ELOOP)', () => {
    expect(pruningExcerpt(text, { tool: 'Read', input: { file_path: join(root, 'readme.md') }, cwd: project }, { OMC_JEV_COMPACT_PRIVATE_PATHS: join(project, 'loop') })).toBe('');
  });
  it('withholds a Read through a link loop (ELOOP)', () => {
    expect(pruningExcerpt(text, { tool: 'Read', input: { file_path: join(project, 'loop', 'x.csv') }, cwd: project }, { OMC_JEV_COMPACT_PRIVATE_PATHS: priv })).toBe('');
  });
});

describe('privatePathMask and omitSecretLines: the drive forms both read', () => {
  const windowsSrc = maskOf('C:\\src');
  it('does not hide a Git Bash form of a Windows entry after a name, a dot or a letter', () => {
    expect(windowsSrc('cat lib/c/src/a')).toBe('cat lib/c/src/a');
    expect(windowsSrc('cat bindings/c/src/a.c')).toBe('cat bindings/c/src/a.c');
  });
  it('hides a WSL form and a file URL of a Windows entry', () => {
    expect(windowsSrc('open /mnt/c/src/a')).toBe(`open ${M}`);
    expect(windowsSrc('open file:///C:/src/a')).toBe(`open file:///${M}`);
  });
  it('hides a file URL of a Git Bash entry, the drive letter in capitals', () => {
    expect(maskOf('/c/Users/u/Ledger')('open file:///C:/Users/u/Ledger/q3.csv')).toBe(`open file:///${M}`);
  });
  it.each(['open /mnt/c/users/U/ledger/q3.csv', 'x\\n/c/Users/u/Ledger/q3.csv', 'file:///C:/Users/u/Ledger/q3.csv'])('omits the line %j for an entry given in lower case as the hook reads it', (text) => {
    expect(omitSecretLines(text, ['c:/users/u/ledger'])).not.toBe(text);
  });
});

describe('privatePathMask: time', () => {
  const own = maskOf('/vol/acme-ledger,/vol/a/b/c,kappa-box,x:/acme,~/vault-notes');
  it.each([
    ['/'],
    [B],
    ['%2F'],
    ['%25'],
    [`${B}u00`],
    [`${B.repeat(9)}u002F`],
    ['/vol'],
    ['/vol////'],
    ['x:/'],
    ['/vol/acme-ledger'],
    ['/vol/acme-ledger.'],
    ['kappa-box'],
    ['./kappa-box'],
    ['kappa-box/'],
    ['a/'],
    ['.'],
  ])('grows linearly with a long run of %j', (piece) => {
    const text = piece.repeat(Math.ceil(300_000 / piece.length));
    const start = performance.now();
    own(text);
    own(`/vol/acme-ledger${text}x`);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('privatePathMask: time with an entry of a drive', () => {
  it.each(['C:\\src', '/c/src', '/mnt/c/src', 'x:/acme'].flatMap((entry) => ['/', B, '%2F'].map((piece) => [entry, piece])))('grows linearly for the entry %j with a long run of %j', (entry, piece) => {
    const own = maskOf(entry);
    const text = piece.repeat(Math.ceil(300_000 / piece.length));
    const start = performance.now();
    own(text);
    own(`${entry}${text}x`);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('maskJevState with hidePaths', () => {
  const own = maskOf('/vol/acme-ledger,/vol/keys,secret-notes');

  it('hides the paths in every string and key', () => {
    const state = { '/vol/acme-ledger/k': 'v', cmd: 'cat /vol/acme-ledger/a\nls /tmp/other', deep: [{ cwd: '/VOL/ACME-LEDGER' }], n: 3 };
    expect(maskJevState(state, { hidePaths: own })).toEqual({ [M]: 'v', cmd: `cat ${M}\nls /tmp/other`, deep: [{ cwd: M }], n: 3 });
  });

  it('changes nothing without it', () => {
    const state = { cmd: 'cat /vol/acme-ledger/a' };
    expect(maskJevState(state, { hidePaths: privatePathMask({}) })).toEqual(state);
  });

  it('still omits a whole line that names a secret path, also when the listed path is part of that name', () => {
    const state = { cmd: 'cat /vol/keys/.env other-words\ncat /vol/keys/a\ncat secret-notes/.ssh/id_rsa words' };
    expect(maskJevState(state, { hidePaths: own })).toEqual({ cmd: `${SECRET_LINE}\ncat ${M}\n${SECRET_LINE}` });
    const home = maskOf('/people/avery');
    expect(maskJevState({ cmd: 'cat /people/avery/.ssh/id_rsa words\nok' }, { hidePaths: home })).toEqual({ cmd: `${SECRET_LINE}\nok` });
  });

  it('omits a line that names both even when the secret path stands further on than the omission reads', () => {
    const cmd = `ok\ncat /vol/acme-ledger/a ${'w '.repeat(WINDOW_MARGIN + LINE_EXTENSION)}/people/avery/.ssh/id_rsa`;
    expect(maskJevState({ cmd }, { maxChars: 200, hidePaths: own })).toEqual({ cmd: `ok\n${SECRET_LINE}` });
  });

  it('keeps no key block whose header shares a line with both paths', () => {
    const body = 'MIIfakeKeyBody00fakeKeyBody11';
    const cmd = `cat /vol/keys/.env -----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\nok`;
    expect(maskJevState({ cmd }, { hidePaths: own })).toEqual({ cmd: `${SECRET_LINE}\nok` });
  });

  it('hides a path before the secret mask can change a part of it', () => {
    const listed = maskOf('/vol/acme-token=abcdef123456789/ledger');
    expect(maskJevState({ cmd: 'sum /vol/acme-token=abcdef123456789/ledger/may.csv' }, { hidePaths: listed })).toEqual({ cmd: `sum ${M}` });
  });

  it('sends no part of a path that stands as the value of a password option', () => {
    // The option rule takes the first part of the marker as the value; the rest of the marker stays.
    expect(maskJevState({ cmd: 'tool --password /vol/acme-ledger/pw.txt' }, { hidePaths: own })).toEqual({ cmd: 'tool --password *** path]' });
  });

  it('leaves no part of a path that the window would cut', () => {
    // Long paths before the end of the window: masked, they move what stood beyond the cut into what is sent.
    const maxChars = 200;
    const long = `/vol/acme-ledger/${'d'.repeat(WINDOW_MARGIN)}`;
    for (let pad = 0; pad < 40; pad++) {
      const text = `${long} ${'p'.repeat(pad)} /vol/acme-ledger/tail ${'z '.repeat(LINE_EXTENSION)}`;
      const { cmd } = maskJevState({ cmd: text }, { maxChars, hidePaths: own });
      expect(cmd.slice(0, maxChars), String(pad)).not.toMatch(/vol|ledg/i);
      expect(cmd.slice(0, maxChars)).toContain(M);
    }
  });

  it('refuses a state whose paths cannot be hidden', () => {
    const broken = () => {
      throw new Error('boom');
    };
    expect(() => maskJevState({ cmd: 'x' }, { hidePaths: broken })).toThrow(JevStateMaskError);
    expect(() => maskJevState({ cmd: 'x' }, { prose: broken })).toThrow(JevStateMaskError);
  });
});
