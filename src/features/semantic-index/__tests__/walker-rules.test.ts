import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listIndexableFiles } from '../walker.js';

let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-semantic-walker-rules-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(relPath: string): void {
  mkdirSync(join(root, relPath, '..'), { recursive: true });
  writeFileSync(join(root, relPath), 'content\n');
}

function listed(): string[] {
  return listIndexableFiles(root)
    .map((file) => file.path)
    .sort();
}

describe('listIndexableFiles secret rules', () => {
  it('leaves out Terraform state backups, .env files, secrets and .ssh directories', () => {
    for (const path of ['terraform.tfstate.backup', 'prod.env', 'secrets/db.txt', 'config/.ssh/config', 'src/app.ts']) {
      write(path);
    }

    expect(listed()).toEqual(['src/app.ts']);
  });
});

describe('listIndexableFiles ignore files', () => {
  it('stops with the file name when .omcignore cannot be read', () => {
    mkdirSync(join(root, '.omcignore'));
    write('src/app.ts');

    expect(() => listIndexableFiles(root)).toThrow('.omcignore');
  });

  it('builds without an ignore file', () => {
    write('src/app.ts');

    expect(listed()).toEqual(['src/app.ts']);
  });
});
