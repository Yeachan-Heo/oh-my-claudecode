import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { artifactTools } from '../artifact-tools.js';
import { buildAllTools } from '../../mcp/tool-registry.js';
import {
  collectArtifactFiles,
  parseArtifactManifest,
  type ArtifactCapability,
  type ArtifactProvider,
  type ArtifactPublishRequest,
  type ArtifactReceipt,
} from '../artifact/core.js';

let root: string;
const calls: string[] = [];
let target = 'fake:one';
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let status: 'published' | 'local' = 'published';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'artifact-core-'));
  // Receipts resolve through the canonical state root; a non-git root falls back to home.
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  calls.length = 0;
  target = 'fake:one';
  status = 'published';
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  rmSync(root, { recursive: true, force: true });
});

function fakeProvider(capabilities: ArtifactCapability[] = ['static', 'spa']): ArtifactProvider {
  return {
    id: 'fake',
    name: 'Fake',
    capabilities,
    target: async () => target,
    publish: async (request: ArtifactPublishRequest) => {
      calls.push(`publish:${request.id}:${request.entry}:${request.files.map((file) => file.path).join(',')}`);
      calls.push(request.previous === undefined ? 'previous:none' : 'previous:yes');
      return {
        status,
        url: status === 'local' ? '' : `https://fake.test/${request.id}/${request.entry}`,
        objects: request.files.map((file) => file.path),
        state: { files: request.files.length },
      };
    },
    remove: async (receipt: ArtifactReceipt) => {
      calls.push(`remove:${receipt.id}`);
    },
  };
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

function tools(capabilities?: ArtifactCapability[]) {
  return artifactTools({ root, providers: { fake: fakeProvider(capabilities) } });
}

async function call(name: string, args: Record<string, unknown>, capabilities?: ArtifactCapability[]) {
  const tool = tools(capabilities).find((item) => item.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const result = await tool.handler(args);
  return { text: result.content[0]?.text ?? '', isError: result.isError === true };
}

describe('artifact group registration', () => {
  it('is off unless OMC_ENABLE_TOOLS names artifact', () => {
    expect(buildAllTools({}).map((tool) => tool.name).filter((name) => name.startsWith('artifact_'))).toEqual([]);
    expect(
      buildAllTools({ OMC_ENABLE_TOOLS: 'artifact' })
        .map((tool) => tool.name)
        .filter((name) => name.startsWith('artifact_')),
    ).toEqual(['artifact_publish', 'artifact_list', 'artifact_delete']);
  });

  it('stays hidden when OMC_DISABLE_TOOLS names artifact too', () => {
    const names = buildAllTools({ OMC_ENABLE_TOOLS: 'artifact', OMC_DISABLE_TOOLS: 'artifact' }).map((tool) => tool.name);
    expect(names.some((name) => name.startsWith('artifact_'))).toBe(false);
  });

  it('builds the tool list when an S3 setting is invalid, so the server still starts', () => {
    const env = { OMC_ENABLE_TOOLS: 'artifact', OMC_ARTIFACT_S3_BUCKET: 'a/b', OMC_ARTIFACT_S3_PUBLIC_BASE_URL: 'x' };
    expect(() => buildAllTools(env)).not.toThrow();
    expect(buildAllTools(env).map((tool) => tool.name)).toContain('artifact_publish');
  });
});

describe('artifact_publish refusals before any request', () => {
  it('refuses without confirm_public true', async () => {
    writeFiles(join(root, 'site'), { 'index.html': '<h1>hi</h1>' });
    const result = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: false });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('confirm_public');
    expect(calls).toEqual([]);
  });

  it('names the secret file it refuses', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok', '.env': 'A=1' });
    const result = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('.env');
    expect(calls).toEqual([]);
  });

  it('refuses a secret-named file in a subfolder', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok', 'keys/id_rsa': 'key', 'x.pem': 'pem' });
    const result = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it('refuses a text file that holds a credential, without echoing it', async () => {
    const token = 'ghp_aaaaaaaaaaaaaaaaaaaa';
    writeFiles(join(root, 'site'), { 'index.html': `<p>${token}</p>` });
    const result = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('index.html');
    expect(result.text).not.toContain(token);
    expect(calls).toEqual([]);
  });

  it('refuses a Markdown file', async () => {
    writeFiles(root, { 'notes.md': '# notes' });
    const result = await call('artifact_publish', { dir: 'notes.md', provider: 'fake', confirm_public: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Markdown');
    expect(calls).toEqual([]);
  });

  it.each(['.git/HEAD', '.omc/artifacts/demo.json', '.ssh/config', 'id_ed25519', 'id_ecdsa.pub', '.npmrc'])(
    'refuses %s before any request',
    async (path) => {
      writeFiles(join(root, 'site'), { 'index.html': 'ok', [path]: 'x' });
      const result = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true });
      expect(result.isError).toBe(true);
      expect(calls).toEqual([]);
    },
  );

  it('refuses a symbolic link', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    symlinkSync(join(root, 'site', 'index.html'), join(root, 'site', 'link.html'));
    const result = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('link.html');
    expect(calls).toEqual([]);
  });

  it('refuses a file over 25 MiB', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok', 'big.bin': '' });
    truncateSync(join(root, 'site', 'big.bin'), 26 * 1024 * 1024);
    const result = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('25 MiB');
    expect(calls).toEqual([]);
  });

  it('refuses a folder over 100 MiB in total', () => {
    mkdirSync(join(root, 'site'));
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(root, 'site', `part${i}.bin`), '');
      truncateSync(join(root, 'site', `part${i}.bin`), 21 * 1024 * 1024);
    }
    expect(() => collectArtifactFiles(join(root, 'site'))).toThrow('100 MiB');
  });

  it('refuses server code and bindings the provider cannot host', async () => {
    writeFiles(join(root, 'site'), {
      'index.html': 'ok',
      'artifact.json': JSON.stringify({ server: 'server.js', bindings: [{ name: 'DB', kind: 'sqlite' }] }),
      'server.js': 'export default {}',
    });
    const result = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true }, ['static']);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('server, sqlite');
    expect(calls).toEqual([]);
  });

  it('refuses an unknown provider and names the configured ones', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    const result = await call('artifact_publish', { dir: 'site', provider: 'nope', confirm_public: true });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Configured: fake');
  });

  it('refuses an invalid id', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    const result = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true, id: 'Bad_ID' });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('collectArtifactFiles refuses secret names and folders in any letter case', () => {
  // The markers are put together here, so that no secret scanner reads this file as a key.
  const pem = (type: string, body: string) => `-----BEGIN ${type}-----\n${body}\n-----END ${type}-----\n`;
  const KEY_BODY = 'FakeKeyData0'.repeat(5);
  const WRAPPED_BODY = 'FakeKeyData0\n'.repeat(5).trim();

  it.each(['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'ENCRYPTED PRIVATE KEY', 'PGP PRIVATE KEY BLOCK'])(
    'refuses a file with a block of the type %s, whatever its name, without echoing it',
    (type) => {
      for (const text of [pem(type, KEY_BODY), pem(type, WRAPPED_BODY), JSON.stringify({ key: pem(type, WRAPPED_BODY) }), pem(type, `Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00\n\n${KEY_BODY}`)]) {
        writeFiles(join(root, 'site'), { 'server.txt': text });
        let message = '';
        try {
          collectArtifactFiles(join(root, 'site'));
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message).toBe('server.txt contains a private key; remove it before publishing.');
      }
    },
  );

  it.each([
    ['an SSH2 block', `---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nComment: "fake"\n${KEY_BODY}\n---- END SSH2 ENCRYPTED PRIVATE KEY ----\n`],
    ['lines that end in a space', pem('PRIVATE KEY', WRAPPED_BODY.replaceAll('\n', ' \n'))],
    ['escaped slashes in a JSON string', JSON.stringify({ data: pem('PRIVATE KEY', 'Fake/Key/'.repeat(8)) }).replaceAll('/', '\\/')],
    ['many header lines', pem('PGP PRIVATE KEY BLOCK', `${'Comment: fake\n'.repeat(400)}\n${KEY_BODY}`)],
    ['a plus sign escaped in a JSON string', JSON.stringify({ data: pem('PRIVATE KEY', 'Fake+Key+'.repeat(8)) }).replaceAll('+', '\\u002B')],
    ['string literals joined with + on one line', pem('PRIVATE KEY', `${KEY_BODY}${KEY_BODY}`).trim().split('\n').map((line) => `"${line}\\n"`).join(' + ')],
    ['short string literals joined with + on one line', pem('PRIVATE KEY', 'FakeKeyData01234\n'.repeat(4).trim()).trim().split('\n').map((line) => `"${line}\\n"`).join(' + ')],
    ['string literals with header lines, joined with +', pem('RSA PRIVATE KEY', `Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00\n\n${KEY_BODY}`).trim().split('\n').map((line) => `"${line}\\n"`).join(' + ')],
    ['an array of lines with header lines', JSON.stringify(pem('RSA PRIVATE KEY', `Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00\n\n${KEY_BODY}`).split('\n'))],
    ['an indented array of lines with header lines', JSON.stringify(pem('RSA PRIVATE KEY', `Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00\n\n${KEY_BODY}`).split('\n'), null, 2)],
    ['a header with quotes and a comma', pem('PGP PRIVATE KEY BLOCK', `Comment: "Alice", "Bob <bob@example.org>"\n\n${KEY_BODY}`)],
    ['the deleted lines of a diff', pem('PRIVATE KEY', 'FakeKeyData01234'.repeat(4)).trim().replace(/^/gm, '-')],
    ['the deleted lines of a diff, with header lines', pem('RSA PRIVATE KEY', `Proc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00\n\n${KEY_BODY}`).trim().replace(/^/gm, '-')],
    ['source code in a source map', JSON.stringify({ sourcesContent: [pem('PRIVATE KEY', KEY_BODY).trim().split('\n').map((line) => `"${line}\\n"`).join(' +\n')] })],
    ['line breaks escaped as Unicode in a JSON string', JSON.stringify({ data: pem('PRIVATE KEY', WRAPPED_BODY) }).replaceAll('\\n', '\\u000a')],
    ['short groups with spaces between them', pem('PRIVATE KEY', 'FakeKey0 '.repeat(8).trim())],
    ['very short string literals joined with + on one line', pem('PRIVATE KEY', WRAPPED_BODY).trim().split('\n').map((line) => `"${line}\\n"`).join(' + ')],
    ['a header with hyphens', pem('PGP PRIVATE KEY BLOCK', `Comment: ----- Example -----\n\n${KEY_BODY}`)],
    ['a header on two lines', `---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nComment: "first \\\nsecond"\n${KEY_BODY}\n---- END SSH2 ENCRYPTED PRIVATE KEY ----\n`],
    ['a string literal with line continuations', `"${pem('PRIVATE KEY', WRAPPED_BODY).trim().split('\n').join('\\n\\\n')}"`],
    ['a header with a backslash', pem('PGP PRIVATE KEY BLOCK', `Comment: C:\\new\\archive\n\n${KEY_BODY}`)],
    ['a header with a backslash, in a JSON string', JSON.stringify({ data: pem('PGP PRIVATE KEY BLOCK', `Comment: C:\\new\\archive\n\n${KEY_BODY}`) })],
    ['short groups with few changes of case', pem('PRIVATE KEY', 'ABCDabcd 0123efgh '.repeat(4).trim())],
    ['lines that are commented out in SQL', pem('PRIVATE KEY', WRAPPED_BODY).trim().replace(/^/gm, '-- ')],
    ['a key after many BEGIN lines without data', `${pem('PRIVATE KEY', '').split('\n')[0]} is the first line.\n`.repeat(3000) + pem('PRIVATE KEY', WRAPPED_BODY)],
    ['lines that are commented out', pem('PRIVATE KEY', WRAPPED_BODY).trim().replace(/^/gm, '  # ')],
    ['lines without the END line', pem('PRIVATE KEY', WRAPPED_BODY).split('-----END')[0]],
    ['two groups without the END line', pem('PRIVATE KEY', 'FakeKeyData01234 FakeKeyData01234').split('-----END')[0]],
    ['groups with spaces between them', pem('PRIVATE KEY', 'FakeKeyData01234 '.repeat(4).trim())],
    ['string literals joined with + on several lines', pem('PRIVATE KEY', WRAPPED_BODY).trim().split('\n').map((line) => `'${line}\\n'`).join(' +\n  ')],
  ])('refuses a private key written as %s', (_form, text) => {
    writeFiles(join(root, 'site'), { 'server.txt': text });
    expect(() => collectArtifactFiles(join(root, 'site'))).toThrow('server.txt contains a private key');
  });

  it('publishes a certificate, a public key and a page that only names the key header', () => {
    const [BEGIN, END] = ['BEGIN', 'END'].map((word) => `-----${word} ${'PRIVATE'} KEY-----`);
    writeFiles(join(root, 'site'), {
      'cert.txt': pem('CERTIFICATE', KEY_BODY),
      'help.html': `<p>The file starts with ${BEGIN} and ends with ${END}.</p>\n${pem('PUBLIC KEY', KEY_BODY)}`,
      'start.html': `<p>A private key starts with ${BEGIN}, a public key does not:</p>\n<img src="${'0123456789abcdef'.repeat(3)}.png">\n${pem('PUBLIC KEY', KEY_BODY)}`,
      'sentence.txt': `${BEGIN} stands on the first line of the file and the last line of the file is always ${END}`,
      'short.txt': pem('PRIVATE KEY', 'FakeKeyData01234 FakeKeyData').split('-----END')[0],
      'sentence2.txt': `${BEGIN} on the first line followed by the Base64 encoded PKCS8 DER data for an RSA or ECDSA key and then ${END}`,
      'headers.txt': `${BEGIN}${'\\u000aA: b'.repeat(5000)}`,
      'public.txt': pem('PUBLIC KEY', KEY_BODY),
    });
    expect(collectArtifactFiles(join(root, 'site')).map((file) => file.path)).toEqual(['cert.txt', 'headers.txt', 'help.html', 'public.txt', 'sentence.txt', 'sentence2.txt', 'short.txt', 'start.html']);
  });

  it.each(['index.html', 'design-tokens.json', 'environment.js', 'id_helper.js', 'secrets.html', 'credentials.html'])('publishes the ordinary file %s', (name) => {
    writeFiles(join(root, 'site'), { [name]: 'ok' });
    expect(collectArtifactFiles(join(root, 'site')).map((file) => file.path)).toEqual([name]);
  });

  it.each(['private.PEM', 'ID_RSA', '.ENV', '.NPMRC', '.env.local', '.envrc', '.env-prod', 'id_ed25519_work', 'id_dsa', 'credentials.json', 'secrets.yaml', 'server.key', 'store.p12', '.netrc', 'terraform.tfstate'])('refuses the secret file %s', (name) => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok', [name]: 'x' });
    expect(() => collectArtifactFiles(join(root, 'site'))).toThrow('looks like a secret file');
  });

  it.each(['.GIT', '.OMC', '.SSH'])('refuses the folder %s', (name) => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok', [`${name}/config`]: 'x' });
    expect(() => collectArtifactFiles(join(root, 'site'))).toThrow('folder and is not published');
  });
});

describe('artifact_publish, artifact_list, artifact_delete', () => {
  it('publishes a folder with index.html: the URL ends with /index.html and the receipt is written', async () => {
    writeFiles(join(root, 'site'), { 'index.html': '<h1>hi</h1>' });
    const result = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true, id: 'demo' });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('https://fake.test/demo/index.html');
    expect(calls).toContain('publish:demo:index.html:index.html');
    const receipt = JSON.parse(readFileSync(join(root, '.omc', 'artifacts', 'demo.json'), 'utf8')) as ArtifactReceipt;
    expect(receipt.url).toMatch(/\/index\.html$/);
    expect(receipt.provider).toBe('fake');
    expect(receipt.target).toBe('fake:one');
    expect(receipt.objects).toEqual(['index.html']);
  });

  it('lists the published artifact', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true, id: 'demo' });
    const listed = await call('artifact_list', {});
    expect(listed.isError).toBe(false);
    expect(listed.text).toContain('demo');
    expect(listed.text).toContain('fake');
  });

  it('lists a corrupt receipt as unreadable and still lists the others', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true, id: 'demo' });
    writeFileSync(join(root, '.omc', 'artifacts', 'broken.json'), '{"id":');
    const listed = await call('artifact_list', {});
    expect(listed.isError).toBe(false);
    expect(listed.text).toContain('broken\tunreadable receipt');
    expect(listed.text).toContain('demo\tfake');
  });

  it('reads a receipt written before the status field as published, so it lists and deletes', async () => {
    mkdirSync(join(root, '.omc', 'artifacts'), { recursive: true });
    const legacy = { id: 'demo', provider: 'fake', target: 'fake:one', url: 'https://fake.test/demo/index.html', objects: ['index.html'], state: null, updated: '2026-12-01T00:00:00.000Z' };
    writeFileSync(join(root, '.omc', 'artifacts', 'demo.json'), JSON.stringify(legacy));
    const listed = await call('artifact_list', {});
    expect(listed.text).toContain('demo\tfake');
    expect(listed.text).not.toContain('unreadable');
    const deleted = await call('artifact_delete', { id: 'demo' });
    expect(deleted.isError).toBe(false);
    expect(calls).toContain('remove:demo');
  });

  it('refuses an id that is not an artifact ID before it reads or deletes any file', async () => {
    mkdirSync(join(root, 'notes'));
    const receipt = { id: 'x', provider: 'fake', target: 'fake:one', url: 'https://fake.test/x', objects: ['a'], state: null, updated: 'now' };
    writeFileSync(join(root, 'notes', 'keep.json'), JSON.stringify(receipt));
    const deleted = await call('artifact_delete', { id: '../../notes/keep' });
    expect(deleted.isError).toBe(true);
    expect(calls).toEqual([]);
    expect(existsSync(join(root, 'notes', 'keep.json'))).toBe(true);
  });

  it('deletes the artifact objects and its receipt', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true, id: 'demo' });
    const deleted = await call('artifact_delete', { id: 'demo' });
    expect(deleted.isError).toBe(false);
    expect(calls).toContain('remove:demo');
    expect(existsSync(join(root, '.omc', 'artifacts', 'demo.json'))).toBe(false);
  });

  it('writes a local receipt that pins nothing, so a later publish may move to another destination', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    status = 'local';
    await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true, id: 'demo' });
    const local = JSON.parse(readFileSync(join(root, '.omc', 'artifacts', 'demo.json'), 'utf8')) as ArtifactReceipt;
    expect(local.status).toBe('local');
    expect(local.url).toBe('');

    calls.length = 0;
    status = 'published';
    target = 'fake:two';
    const moved = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true, id: 'demo' });
    expect(moved.isError).toBe(false);
    // The local record was never sent, so the provider gets no previous receipt to read.
    expect(calls).toContain('previous:none');
  });

  it('refuses a local record over a published receipt and keeps the published receipt', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true, id: 'demo' });
    // A provider without credentials has another target, so the pinned check refuses the local record before any publish.
    const pinned = target;
    status = 'local';
    target = 'fake:local';
    const local = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true, id: 'demo' });
    target = pinned;
    expect(local.isError).toBe(true);
    expect(local.text).toContain('pinned to');
    const receipt = JSON.parse(readFileSync(join(root, '.omc', 'artifacts', 'demo.json'), 'utf8')) as ArtifactReceipt;
    expect(receipt.status).toBe('published');
    expect(receipt.url).toBe('https://fake.test/demo/index.html');
  });

  it('deletes a local receipt without asking the provider', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    status = 'local';
    await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true, id: 'demo' });
    calls.length = 0;
    const deleted = await call('artifact_delete', { id: 'demo' });
    expect(deleted.isError).toBe(false);
    expect(calls).toEqual([]);
    expect(existsSync(join(root, '.omc', 'artifacts', 'demo.json'))).toBe(false);
  });

  it('passes the previous receipt to an update and refuses a move to another destination', async () => {
    writeFiles(join(root, 'site'), { 'index.html': 'ok' });
    await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true, id: 'demo' });
    calls.length = 0;
    const updated = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true, id: 'demo' });
    expect(updated.isError).toBe(false);
    expect(calls).toContain('previous:yes');

    target = 'fake:two';
    const moved = await call('artifact_publish', { dir: 'site', provider: 'fake', confirm_public: true, id: 'demo' });
    expect(moved.isError).toBe(true);
    expect(moved.text).toContain('pinned');
  });
});

describe('artifact.json parser', () => {
  it('accepts the documented fields', () => {
    const manifest = parseArtifactManifest({
      assets: 'dist',
      spa: true,
      server: 'server.js',
      bindings: [{ name: 'DB', kind: 'sqlite', migrations: ['migrations'] }],
      crons: [{ schedule: '0 * * * *', path: '/tasks' }],
    });
    expect(manifest.assets).toBe('dist');
    expect(manifest.spa).toBe(true);
    expect(manifest.bindings[0]?.kind).toBe('sqlite');
    expect(manifest.crons[0]?.path).toBe('/tasks');
  });

  it('refuses an unknown key instead of dropping it', () => {
    expect(() => parseArtifactManifest({ spaa: true })).toThrow('spaa');
  });

  it('reads a server file and a migration folder the same way whatever their spelling', () => {
    const manifest = parseArtifactManifest({
      assets: 'dist/',
      server: './server.js',
      bindings: [{ name: 'DB', kind: 'sqlite', migrations: ['./migrations/'] }],
    });
    expect(manifest.assets).toBe('dist');
    expect(manifest.server).toBe('server.js');
    expect(manifest.bindings[0]?.migrations).toEqual(['migrations']);
  });

  it('refuses a migration folder that is the artifact itself', () => {
    expect(() => parseArtifactManifest({ bindings: [{ name: 'DB', kind: 'sqlite', migrations: ['.'] }] })).toThrow('migrations');
  });

  it('refuses a path that leaves the folder', () => {
    expect(() => parseArtifactManifest({ server: '../secret.js' })).toThrow('server');
    expect(() => parseArtifactManifest({ assets: '/etc' })).toThrow('assets');
  });

  it('refuses a binding name that is not a variable name', () => {
    expect(() => parseArtifactManifest({ bindings: [{ name: '1DB', kind: 'kv' }] })).toThrow('name');
  });
});
