import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listIndexableFiles, MAX_INDEXABLE_BYTES, readIndexableText } from '../walker.js';

let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-semantic-walker-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(rel: string, content: string | Buffer = 'x'): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
}

function listed(): string[] {
  return listIndexableFiles(root).map((file) => file.path);
}

describe('listIndexableFiles', () => {
  it('returns sorted posix paths of the files that are not excluded', () => {
    write('src/auth.ts');
    write('src/db.ts');
    write('README.md');

    expect(listed()).toEqual(['README.md', 'src/auth.ts', 'src/db.ts']);
  });

  it('never enters node_modules, dist, .git or .omc', () => {
    write('node_modules/x.js');
    write('dist/bundle.js');
    write('.git/config');
    write('.omc/state/a.json');
    write('src/keep.ts');

    expect(listed()).toEqual(['src/keep.ts']);
  });

  it('skips secret files: .env files and key files', () => {
    write('.env', 'SECRET=1');
    write('.env.local', 'SECRET=2');
    write('certs/server.pem');
    write('deploy/id_rsa');
    write('src/auth.ts');

    expect(listed()).toEqual(['src/auth.ts']);
  });

  it('applies .gitignore patterns: names, directories, anchored paths and negation', () => {
    write('.gitignore', '# comment\n*.log\nbuild/\n/root-only.txt\n!keep.log\n');
    write('app.log');
    write('keep.log');
    write('build/out.ts');
    write('root-only.txt');
    write('nested/root-only.txt');
    write('src/index.ts');

    expect(listed()).toEqual(['.gitignore', 'keep.log', 'nested/root-only.txt', 'src/index.ts']);
  });

  it('applies .omcignore with the same syntax', () => {
    write('.omcignore', 'db.ts\n');
    write('src/db.ts');
    write('src/auth.ts');

    expect(listed()).toEqual(['.omcignore', 'src/auth.ts']);
  });

  it('applies the bracket classes of gitignore patterns', () => {
    write('.gitignore', '*.py[cod]\nconfig-[a-z].json\n');
    write('lib/mod.py');
    write('lib/mod.pyc');
    write('config-a.json');
    write('config-1.json');

    expect(listed()).toEqual(['.gitignore', 'config-1.json', 'lib/mod.py']);
  });

  it('keeps the other rules of a file when one bracket class is out of order', () => {
    write('.gitignore', 'private/\nbuild-[9-0].log\n*.token\n');
    write('private/a.ts');
    write('build-1.log');
    write('api.token');
    write('src/keep.ts');

    expect(listed()).toEqual(['.gitignore', 'build-1.log', 'src/keep.ts']);
  });

  it('matches nothing for a class with an out-of-order range, and any character but / for its negation', () => {
    write('.gitignore', 'file-[z-a].txt\nnote-[!z-a].txt\n');
    write('file-1.txt');
    write('note-1.txt');
    write('src/keep.ts');

    expect(listed()).toEqual(['.gitignore', 'file-1.txt', 'src/keep.ts']);
  });

  it('keeps the other rules of a file that holds an out-of-order range such as [a-Z]', () => {
    write('.gitignore', 'private/\n[a-Z]\nconfig/local.json\nfile[a-Z].txt\n');
    write('private/secret.txt', 'password=hunter2\n');
    write('config/local.json', '{"password":"hunter2"}\n');
    write('src/ok.ts', 'export const a = 1;\n');
    write('a');
    write('b');
    write('Q');
    write('fileb.txt');

    expect(listed()).toEqual(['.gitignore', 'Q', 'a', 'b', 'fileb.txt', 'src/ok.ts']);
  });

  it('skips credential files whose contents have no token shape', () => {
    for (const rel of [
      '.npmrc', '.netrc', '.pgpass', '.git-credentials', '.htpasswd', '.pypirc',
      'deploy/app.keystore', 'deploy/app.jks', 'infra/terraform.tfstate', 'config/credentials.json',
      'config/secrets.yaml',
    ]) {
      write(rel, 'password=hunter2\n');
    }
    write('src/auth.ts');

    expect(listed()).toEqual(['src/auth.ts']);
  });

  it('does not follow symbolic links', () => {
    write('src/auth.ts');
    symlinkSync(join(root, 'src', 'auth.ts'), join(root, 'alias.ts'));

    expect(listed()).toEqual(['src/auth.ts']);
  });

  it('leaves out files over 1 MB', () => {
    write('src/auth.ts');
    write('big/huge.txt', Buffer.alloc(MAX_INDEXABLE_BYTES + 1, 'a'));

    expect(listed()).toEqual(['src/auth.ts']);
  });

  it('lists nothing for a directory without indexable files', () => {
    mkdirSync(join(root, 'empty'));

    expect(listed()).toEqual([]);
  });
});

describe('readIndexableText', () => {
  it('returns the text of a small text file', () => {
    write('src/auth.ts', 'export const a = 1;\n');

    expect(readIndexableText(join(root, 'src', 'auth.ts'))).toBe('export const a = 1;\n');
  });

  it('returns null for a binary file (a NUL byte in the first 8000 bytes)', () => {
    write('bin/data.dat', Buffer.from([0x50, 0x4b, 0x00, 0x03]));

    expect(readIndexableText(join(root, 'bin', 'data.dat'))).toBeNull();
  });

  it('returns null for a file that is gone since it was listed', () => {
    expect(readIndexableText(join(root, 'src', 'vanished.ts'))).toBeNull();
  });

  it('returns null for a file over 1 MB', () => {
    write('big/huge.txt', Buffer.alloc(MAX_INDEXABLE_BYTES + 1, 'a'));

    expect(readIndexableText(join(root, 'big', 'huge.txt'))).toBeNull();
  });
});
