import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as nodeFs from 'node:fs';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { executeClaudeMdTransaction, isClaudeMdEnabledInConfig, isStrictChildPath, type ClaudeMdTransactionFs } from '../claude-md-transaction.js';
import { CLAUDE_MD_COORDINATOR_SCHEMA_VERSION, runClaudeMdCoordinator, runClaudeMdCoordinatorHandshake } from '../../cli/claude-md-coordinator.js';
import corpus from './fixtures/legacy-guides.json' with { type: 'json' };

const roots: string[] = [];
function fixture(): { root: string; source: string } {
  const root = mkdtempSync(join(tmpdir(), 'omc-claude-md-transaction-'));
  roots.push(root);
  const plugin = join(root, 'plugin');
  mkdirSync(plugin);
  const source = join(plugin, 'CLAUDE.md');
  writeFileSync(source, '<!-- OMC:START -->\n# canonical\n<!-- OMC:END -->\n');
  return { root, source };
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('CLAUDE.md transactions', () => {
  it('overwrites main and deletes an orphan companion only after verified backups', () => {
    const { root, source } = fixture();
    writeFileSync(join(root, 'CLAUDE.md'), 'user\n');
    writeFileSync(join(root, 'CLAUDE-omc.md'), 'orphan\n');
    const canonicalCompanion = join(realpathSync(root), 'CLAUDE-omc.md');
    const result = executeClaudeMdTransaction({ mode: 'global-overwrite', root, source, sourceRoot: join(root, 'plugin'), version: '1.0.0' });
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toContain('<!-- OMC:VERSION:1.0.0 -->');
    expect(result.backups).toHaveLength(2);
    expect(result.deletedPaths).toEqual([canonicalCompanion]);
  });

  it('renders canonical content from parser-owned marker boundaries', () => {
    const { root, source } = fixture();
    const result = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: join(root, 'plugin') });
    expect(result.ok).toBe(true);
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toMatch(/^<!-- OMC:START -->\n<!-- OMC:DIGEST:[0-9a-f]{64} -->\n# canonical\n<!-- OMC:END -->\n$/);
  });

  it('injects the provided version marker into a fresh managed block', () => {
    const { root, source } = fixture();
    const result = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: join(root, 'plugin'), version: '4.6.7' });
    expect(result.ok).toBe(true);
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toMatch(/^<!-- OMC:START -->\n<!-- OMC:DIGEST:[0-9a-f]{64} -->\n<!-- OMC:VERSION:4.6.7 -->\n# canonical\n<!-- OMC:END -->\n$/);
  });

  it('replaces a stale version marker in the existing managed block and keeps user notes', () => {
    const { root, source } = fixture();
    writeFileSync(join(root, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:4.5.0 -->\nOld content\n<!-- OMC:END -->\n\n<!-- User customizations -->\nmy notes');
    const result = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: join(root, 'plugin'), version: '4.6.7' });
    expect(result.ok).toBe(true);
    const content = readFileSync(join(root, 'CLAUDE.md'), 'utf8');
    expect(content).toContain('<!-- OMC:VERSION:4.6.7 -->');
    expect(content).not.toContain('4.5.0');
    expect(content.match(/<!-- OMC:VERSION:/g)).toHaveLength(1);
    expect(content).toContain('my notes');
  });

  it('keeps an unknown scaffold label and its text in existing local content', () => {
    const { root, source } = fixture();
    const label = '<!-- User customizations (migrated from previous CLAUDE.md) -->';
    writeFileSync(join(root, 'CLAUDE.md'), `${label}\nmy notes\n`);
    const result = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: join(root, 'plugin') });
    expect(result.ok).toBe(true);
    const content = readFileSync(join(root, 'CLAUDE.md'), 'utf8');
    expect(content).toMatch(/^<!-- OMC:START -->\n<!-- OMC:DIGEST:[0-9a-f]{64} -->\n# canonical\n<!-- OMC:END -->\n/);
    expect(content.split(label)).toHaveLength(2);
    expect(content).toContain('my notes');
  });

  it('keeps whitespace-only existing local content as user bytes below the managed block', () => {
    const { root, source } = fixture();
    writeFileSync(join(root, 'CLAUDE.md'), '  \n\n');
    const result = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: join(root, 'plugin') });
    expect(result.ok).toBe(true);
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toMatch(/^<!-- OMC:START -->\n<!-- OMC:DIGEST:[0-9a-f]{64} -->\n# canonical\n<!-- OMC:END -->\n\n<!-- User customizations -->\n  \n\n$/);
  });

  it('strips an embedded version marker from the canonical source before writing the current version', () => {
    const { root, source } = fixture();
    writeFileSync(source, '<!-- OMC:START -->\n<!-- OMC:VERSION:4.0.0 -->\n# canonical\n<!-- OMC:END -->\n');
    const result = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: join(root, 'plugin'), version: '4.6.7' });
    expect(result.ok).toBe(true);
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toMatch(/^<!-- OMC:START -->\n<!-- OMC:DIGEST:[0-9a-f]{64} -->\n<!-- OMC:VERSION:4.6.7 -->\n# canonical\n<!-- OMC:END -->\n$/);
  });

  it('keeps the canonical missing-marker diagnostic compatible', () => {
    const { root, source } = fixture();
    writeFileSync(source, '# not managed\n');
    const result = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: join(root, 'plugin') });
    expect(result).toMatchObject({ exitCode: 3, failedPhase: 'validation' });
    expect(result.error).toContain('missing required OMC markers');
  });

  it('preserve writes the companion before the single owned import', () => {
    const { root, source } = fixture();
    writeFileSync(join(root, 'CLAUDE.md'), '# user\n');
    const result = executeClaudeMdTransaction({ mode: 'global-preserve', root, source, sourceRoot: join(root, 'plugin') });
    expect(result.ok).toBe(true);
    expect(readFileSync(join(root, 'CLAUDE-omc.md'), 'utf8')).toContain('# canonical');
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toContain('@CLAUDE-omc.md');
  });

  it.each(['local', 'global-overwrite', 'global-preserve'] as const)('omits all operations and backups on an idempotent %s rerun', mode => {
    const { root, source } = fixture();
    const main = join(root, 'CLAUDE.md');
    writeFileSync(main, 'user bytes\n');
    const request = { mode, root, source, sourceRoot: join(root, 'plugin') };
    expect(executeClaudeMdTransaction(request).ok).toBe(true);
    const beforeMain = readFileSync(main);
    const companion = join(root, 'CLAUDE-omc.md');
    const beforeCompanion = nodeFs.existsSync(companion) ? readFileSync(companion) : undefined;
    const rerun = executeClaudeMdTransaction(request);
    expect(rerun).toMatchObject({ ok: true, operations: [], completedOperations: [], backups: [], mutatedPaths: [] });
    expect(readFileSync(main)).toEqual(beforeMain);
    if (beforeCompanion) expect(readFileSync(companion)).toEqual(beforeCompanion);
    else expect(nodeFs.existsSync(companion)).toBe(false);
  });

  it('replaces generated customization headers without changing trailing user bytes', () => {
    const { root, source } = fixture();
    const main = join(root, 'CLAUDE.md');
    writeFileSync(main, 'user bytes\n');
    expect(executeClaudeMdTransaction({ mode: 'global-overwrite', root, source, sourceRoot: join(root, 'plugin') }).ok).toBe(true);
    const first = readFileSync(main, 'utf8');
    expect(executeClaudeMdTransaction({ mode: 'global-overwrite', root, source, sourceRoot: join(root, 'plugin') }).ok).toBe(true);
    const second = readFileSync(main, 'utf8');
    expect(second).toBe(first);
    expect(second.match(/<!-- User customizations -->/g)).toHaveLength(1);
    expect(second.endsWith('user bytes\n')).toBe(true);
  });

  it('removes a recovered generated customization header in original coordinates', () => {
    const { root, source } = fixture();
    const main = join(root, 'CLAUDE.md');
    writeFileSync(main, '<!-- OMC:START -->\nold\n<!-- OMC:END -->\n\n<!-- User customizations (recovered from corrupted markers) -->\ntrailing user bytes');
    const result = executeClaudeMdTransaction({ mode: 'global-overwrite', root, source, sourceRoot: join(root, 'plugin') });
    expect(result.ok).toBe(true);
    const output = readFileSync(main, 'utf8');
    expect(output).not.toContain('recovered from corrupted markers');
    expect(output.match(/<!-- User customizations -->/g)).toHaveLength(1);
    expect(output.endsWith('trailing user bytes')).toBe(true);
  });

  it('preserves user-authored customization comments outside managed scaffolding', () => {
    const { root, source } = fixture();
    const main = join(root, 'CLAUDE.md');
    const existing = 'notes\n<!-- User customizations -->\nkeep this line\n';
    writeFileSync(main, existing);

    const result = executeClaudeMdTransaction({ mode: 'global-overwrite', root, source, sourceRoot: join(root, 'plugin') });
    const output = readFileSync(main, 'utf8');

    expect(result.ok).toBe(true);
    expect(output.match(/<!-- User customizations -->/g)).toHaveLength(2);
    expect(output.endsWith(existing)).toBe(true);
  });

  it('refuses a symlink before mutation', () => {
    const { root, source } = fixture();
    const outside = join(root, 'outside');
    writeFileSync(outside, 'unchanged');
    symlinkSync(outside, join(root, 'CLAUDE.md'));
    const result = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: join(root, 'plugin') });
    expect(result).toMatchObject({ ok: false, exitCode: 3 });
    expect(readFileSync(outside, 'utf8')).toBe('unchanged');
  });

  it('refuses a dangling target symlink before mutation', () => {
    const { root, source } = fixture();
    const target = join(root, 'CLAUDE.md');
    symlinkSync(join(root, 'missing-target'), target);
    const result = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: join(root, 'plugin') });
    expect(result).toMatchObject({ ok: false, exitCode: 3, failedPhase: 'validation' });
    expect(nodeFs.lstatSync(target).isSymbolicLink()).toBe(true);
  });

  it('uses a nested symlinked root only through its captured canonical directory', () => {
    const { root, source } = fixture();
    const nested = `${root}-nested`;
    const alias = `${root}-alias`;
    roots.push(nested, alias);
    symlinkSync(root, nested);
    symlinkSync(nested, alias);
    const result = executeClaudeMdTransaction({ mode: 'local', root: alias, source, sourceRoot: join(root, 'plugin') });
    expect(result).toMatchObject({ ok: true, mutatedPaths: [realpathSync(join(root, 'CLAUDE.md'))] });
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toContain('# canonical');
  });

  it('rejects dangling and file transaction roots before mutation', () => {
    const { root, source } = fixture();
    const dangling = join(root, 'dangling-root');
    const file = join(root, 'file-root');
    symlinkSync(join(root, 'missing-root'), dangling);
    writeFileSync(file, 'not a directory');
    for (const invalidRoot of [dangling, file]) {
      const result = executeClaudeMdTransaction({ mode: 'local', root: invalidRoot, source, sourceRoot: join(root, 'plugin') });
      expect(result).toMatchObject({ ok: false, exitCode: 3, failedPhase: 'validation' });
    }
    expect(nodeFs.existsSync(join(root, 'CLAUDE.md'))).toBe(false);
  });

  it('refuses a companion target symlink before mutation', () => {
    const { root, source } = fixture();
    const outside = join(root, 'outside-companion');
    writeFileSync(outside, 'unchanged');
    symlinkSync(outside, join(root, 'CLAUDE-omc.md'));
    const result = executeClaudeMdTransaction({ mode: 'global-preserve', root, source, sourceRoot: join(root, 'plugin') });
    expect(result).toMatchObject({ ok: false, exitCode: 3, failedPhase: 'validation' });
    expect(readFileSync(outside, 'utf8')).toBe('unchanged');
  });

  it('fails a changed root alias between forward operations and rolls back through the canonical root', () => {
    const { root, source } = fixture();
    const alternate = mkdtempSync(join(tmpdir(), 'omc-claude-md-transaction-alternate-'));
    const alias = `${root}-alias`;
    roots.push(alternate, alias);
    symlinkSync(root, alias);
    writeFileSync(join(root, 'CLAUDE.md'), 'user bytes');
    let renames = 0;
    const fs = { ...nodeFs, renameSync(oldPath: nodeFs.PathLike, newPath: nodeFs.PathLike) {
      nodeFs.renameSync(oldPath, newPath);
      if (++renames === 1) { nodeFs.unlinkSync(alias); symlinkSync(alternate, alias); }
    } } as ClaudeMdTransactionFs;
    const result = executeClaudeMdTransaction({ mode: 'global-preserve', root: alias, source, sourceRoot: join(root, 'plugin'), fs });
    expect(result).toMatchObject({ ok: false, exitCode: 5, failedPhase: 'mutation', failedPath: join(realpathSync(root), 'CLAUDE.md') });
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toBe('user bytes');
    expect(nodeFs.existsSync(join(root, 'CLAUDE-omc.md'))).toBe(false);
    expect(nodeFs.existsSync(join(alternate, 'CLAUDE.md'))).toBe(false);
  });

  it('revalidates a changed root alias after the final local write and rolls back canonically', () => {
    const { root, source } = fixture();
    const alternate = mkdtempSync(join(tmpdir(), 'omc-claude-md-transaction-final-local-alternate-'));
    const alias = `${root}-alias`;
    roots.push(alternate, alias);
    symlinkSync(root, alias);
    const main = join(root, 'CLAUDE.md');
    let renames = 0;
    const fs = { ...nodeFs, renameSync(oldPath: nodeFs.PathLike, newPath: nodeFs.PathLike) {
      nodeFs.renameSync(oldPath, newPath);
      if (++renames === 1) { nodeFs.unlinkSync(alias); symlinkSync(alternate, alias); }
    } } as ClaudeMdTransactionFs;
    const result = executeClaudeMdTransaction({ mode: 'local', root: alias, source, sourceRoot: join(root, 'plugin'), fs });
    expect(result).toMatchObject({ ok: false, exitCode: 5, failedPhase: 'mutation' });
    expect(result.completedOperations).toEqual([{ path: join(realpathSync(root), 'CLAUDE.md'), type: 'write', existedBefore: false }]);
    expect(nodeFs.existsSync(main)).toBe(false);
    expect(nodeFs.existsSync(join(alternate, 'CLAUDE.md'))).toBe(false);
  });

  it('revalidates a changed root alias after the final delete and rolls back canonically', () => {
    const { root, source } = fixture();
    const alternate = mkdtempSync(join(tmpdir(), 'omc-claude-md-transaction-final-delete-alternate-'));
    const alias = `${root}-alias`;
    roots.push(alternate, alias);
    symlinkSync(root, alias);
    const main = join(root, 'CLAUDE.md');
    const companion = join(root, 'CLAUDE-omc.md');
    writeFileSync(main, 'user bytes');
    writeFileSync(companion, 'orphan\n');
    const canonicalCompanion = join(realpathSync(root), 'CLAUDE-omc.md');
    const fs = { ...nodeFs, unlinkSync(path: nodeFs.PathLike) {
      nodeFs.unlinkSync(path);
      if (path === canonicalCompanion) { nodeFs.unlinkSync(alias); symlinkSync(alternate, alias); }
    } } as ClaudeMdTransactionFs;
    const result = executeClaudeMdTransaction({ mode: 'global-overwrite', root: alias, source, sourceRoot: join(root, 'plugin'), fs });
    expect(result).toMatchObject({ ok: false, exitCode: 5, failedPhase: 'mutation' });
    expect(readFileSync(main, 'utf8')).toBe('user bytes');
    expect(readFileSync(companion, 'utf8')).toBe('orphan\n');
    expect(nodeFs.existsSync(join(alternate, 'CLAUDE.md'))).toBe(false);
    expect(nodeFs.existsSync(join(alternate, 'CLAUDE-omc.md'))).toBe(false);
  });

  it('rejects invalid UTF-8 without changing targets', () => {
    const { root, source } = fixture();
    writeFileSync(join(root, 'CLAUDE.md'), Buffer.from([0xff]));
    const result = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: join(root, 'plugin') });
    expect(result.exitCode).toBe(3);
    expect(readFileSync(join(root, 'CLAUDE.md'))).toEqual(Buffer.from([0xff]));
  });

  it('preserves a leading UTF-8 BOM and does not classify the bytes as exact legacy content', () => {
    const { root, source } = fixture();
    const main = join(root, 'CLAUDE.md');
    const guide = Buffer.from((corpus.variants as Array<{ dataBase64: string }>)[0].dataBase64, 'base64');
    const bomGuide = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), guide]);
    writeFileSync(main, bomGuide);

    const result = executeClaudeMdTransaction({ mode: 'global-overwrite', root, source, sourceRoot: join(root, 'plugin') });
    const output = readFileSync(main);

    expect(result.ok).toBe(true);
    expect(result.removedVariants).toEqual([]);
    expect(output.indexOf(bomGuide)).toBeGreaterThanOrEqual(0);
  });
  it('does not serialize operation bytes or temporary paths', () => {
    const { root, source } = fixture();
    const result = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: join(root, 'plugin') });
    expect(JSON.stringify(result)).not.toContain('"bytes"');
    expect(JSON.stringify(result)).not.toContain('"tempPath"');
  });

  it('reports a verified-backup write failure before mutation', () => {
    const { root, source } = fixture();
    const main = join(root, 'CLAUDE.md');
    writeFileSync(main, 'user\n');
    const fs = { ...nodeFs, writeFileSync(path: nodeFs.PathOrFileDescriptor, data: string | Uint8Array, options?: nodeFs.WriteFileOptions) {
      if (typeof path === 'number') throw new Error('backup write failed');
      return nodeFs.writeFileSync(path, data, options);
    } } as ClaudeMdTransactionFs;
    const result = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: join(root, 'plugin'), fs });
    expect(result).toMatchObject({ exitCode: 4, failedPhase: 'backup' });
    expect(readFileSync(main, 'utf8')).toBe('user\n');
  });

  it('rolls back a newly-created companion and cleans the failed operation temp', () => {
    const { root, source } = fixture();
    writeFileSync(join(root, 'CLAUDE.md'), 'user trailing bytes');
    let renames = 0;
    const fs = { ...nodeFs, renameSync(oldPath: nodeFs.PathLike, newPath: nodeFs.PathLike) {
      renames += 1;
      if (renames === 2) throw new Error('second operation failed');
      return nodeFs.renameSync(oldPath, newPath);
    } } as ClaudeMdTransactionFs;
    const result = executeClaudeMdTransaction({ mode: 'global-preserve', root, source, sourceRoot: join(root, 'plugin'), fs });
    expect(result).toMatchObject({ ok: false, exitCode: 5, failedPhase: 'mutation' });
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toBe('user trailing bytes');
    expect(nodeFs.existsSync(join(root, 'CLAUDE-omc.md'))).toBe(false);
    expect(result.tempCleanup.every(item => item.ok)).toBe(true);
  });

  it('fails closed when a transaction-created path is swapped for a dangling symlink during rollback', () => {
    const { root, source } = fixture();
    const companion = join(root, 'CLAUDE-omc.md');
    writeFileSync(join(root, 'CLAUDE.md'), 'user trailing bytes');
    const canonicalCompanion = join(realpathSync(root), 'CLAUDE-omc.md');
    let renames = 0;
    let dangling = false;
    const fs = { ...nodeFs,
      existsSync(path: nodeFs.PathLike) {
        if (dangling && path === canonicalCompanion) return false;
        return nodeFs.existsSync(path);
      },
      renameSync(oldPath: nodeFs.PathLike, newPath: nodeFs.PathLike) {
        if (++renames === 2) throw new Error('second operation failed');
        const result = nodeFs.renameSync(oldPath, newPath);
        if (renames === 1) {
          nodeFs.unlinkSync(companion);
          nodeFs.symlinkSync(join(root, 'missing-companion'), companion);
          dangling = true;
        }
        return result;
      },
    } as ClaudeMdTransactionFs;
    const result = executeClaudeMdTransaction({ mode: 'global-preserve', root, source, sourceRoot: join(root, 'plugin'), fs });
    expect(result).toMatchObject({ ok: false, exitCode: 6, failedPhase: 'rollback', failedPath: canonicalCompanion });
    expect(result.rollback).toEqual([{ path: canonicalCompanion, ok: false, error: `Refusing symlink: ${canonicalCompanion}` }]);
    expect(nodeFs.lstatSync(companion).isSymbolicLink()).toBe(true);
  });

  it('reports rollback failure with its phase and path', () => {
    const { root, source } = fixture();
    writeFileSync(join(root, 'CLAUDE.md'), 'user');
    const canonicalCompanion = join(realpathSync(root), 'CLAUDE-omc.md');
    let renames = 0;
    const fs = { ...nodeFs, renameSync(oldPath: nodeFs.PathLike, newPath: nodeFs.PathLike) {
      renames += 1;
      if (renames === 2) throw new Error('mutation failed');
      return nodeFs.renameSync(oldPath, newPath);
    }, unlinkSync(path: nodeFs.PathLike) {
      if (path === canonicalCompanion) throw new Error('rollback delete failed');
      return nodeFs.unlinkSync(path);
    } } as ClaudeMdTransactionFs;
    const result = executeClaudeMdTransaction({ mode: 'global-preserve', root, source, sourceRoot: join(root, 'plugin'), fs });
    expect(result).toMatchObject({ exitCode: 6, failedPhase: 'rollback', failedPath: canonicalCompanion });
    expect(result.rollback).toEqual([{ path: canonicalCompanion, ok: false, error: 'rollback delete failed' }]);
  });
  it('fails closed on corrupt markers without altering user bytes', () => {
    const { root, source } = fixture();
    const main = join(root, 'CLAUDE.md');
    writeFileSync(main, 'trailing\n<!-- OMC:START -->\n');
    const result = executeClaudeMdTransaction({ mode: 'global-preserve', root, source, sourceRoot: join(root, 'plugin') });
    expect(result).toMatchObject({ exitCode: 3, failedPhase: 'validation' });
    expect(result.error).toContain('corrupt OMC markers');
    expect(readFileSync(main, 'utf8')).toBe('trailing\n<!-- OMC:START -->\n');
  });
});

describe('strict rooted path containment', () => {
  it.each([
    ['same-drive child', 'C:\\root', 'C:\\root\\child\\CLAUDE.md', true],
    ['drive mismatch', 'C:\\root', 'D:\\root\\CLAUDE.md', false],
    ['same-share UNC child', '\\\\server\\share\\root', '\\\\server\\share\\root\\child\\CLAUDE.md', true],
    ['share mismatch', '\\\\server\\share-a\\root', '\\\\server\\share-b\\root\\CLAUDE.md', false],
    ['server mismatch', '\\\\server-a\\share\\root', '\\\\server-b\\share\\root\\CLAUDE.md', false],
    ['local and UNC mix', 'C:\\root', '\\\\server\\share\\root\\CLAUDE.md', false],
    ['traversal', 'C:\\root', 'C:\\root\\..\\outside\\CLAUDE.md', false],
    ['root equality', 'C:\\root', 'C:\\root', false],
    ['device namespace candidate', 'C:\\root', '\\\\?\\C:\\root\\CLAUDE.md', false],
    ['device namespace root', '\\\\.\\C:\\root', 'C:\\root\\CLAUDE.md', false],
  ])('%s', (_name, root, candidate, expected) => {
    expect(isStrictChildPath(root, candidate, win32)).toBe(expected);
  });

  it('rejects an escaped transaction source before mutation', () => {
    const { root } = fixture();
    const outside = join(root, 'outside.md');
    writeFileSync(outside, '<!-- OMC:START -->\noutside\n<!-- OMC:END -->\n');
    const result = executeClaudeMdTransaction({ mode: 'local', root, source: outside, sourceRoot: join(root, 'plugin') });
    expect(result).toMatchObject({ ok: false, exitCode: 3, failedPhase: 'validation' });
    expect(nodeFs.existsSync(join(root, 'CLAUDE.md'))).toBe(false);
    expect(readFileSync(outside, 'utf8')).toContain('outside');
  });
});

describe('CLAUDE.md coordinator protocol', () => {
  it('reports an unavailable ordinary-module handshake without exposing build internals', () => {
    const outcome = runClaudeMdCoordinatorHandshake();
    expect(outcome).toMatchObject({ exitCode: 2, response: { ok: false, error: 'Coordinator build handshake is unavailable', schemaVersion: CLAUDE_MD_COORDINATOR_SCHEMA_VERSION } });
  });

  it('keeps normal stdin request validation separate from the handshake mode', () => {
    const outcome = runClaudeMdCoordinator({ schemaVersion: CLAUDE_MD_COORDINATOR_SCHEMA_VERSION });
    expect(outcome).toMatchObject({ exitCode: 2, response: { ok: false, error: 'Invalid coordinator request', schemaVersion: CLAUDE_MD_COORDINATOR_SCHEMA_VERSION } });
  });
  it('skips disabled global requests while leaving local coordinator writes enabled', async () => {
    const { root, source } = fixture();
    const pluginRoot = join(root, 'plugin');
    const engineVersion = '1.0.0';
    const sourceSha256 = createHash('sha256').update(readFileSync(source)).digest('hex');
    writeFileSync(join(root, '.omc-config.json'), JSON.stringify({ claudeMdEnabled: false }));

    try {
      vi.stubGlobal('__OMC_COORDINATOR_ENGINE_VERSION__', engineVersion);
      vi.stubGlobal('__OMC_COORDINATOR_SOURCE_SHA256__', sourceSha256);
      vi.resetModules();
      const { runClaudeMdCoordinator: runBuiltCoordinator } = await import('../../cli/claude-md-coordinator.js');
      const request = (mode: 'global-overwrite' | 'global-preserve' | 'local') => ({
        schemaVersion: CLAUDE_MD_COORDINATOR_SCHEMA_VERSION,
        engineVersion,
        mode,
        configRoot: root,
        pluginRoot,
        sourcePath: source,
        sourceSha256,
        sourceVersion: engineVersion,
      });

      for (const mode of ['global-overwrite', 'global-preserve'] as const) {
        const outcome = runBuiltCoordinator(request(mode));
        expect(outcome).toMatchObject({
          exitCode: 0,
          response: {
            ok: true,
            mode,
            operations: [],
            backups: [],
            createdPaths: [],
            deletedPaths: [],
            mutatedPaths: [],
            warnings: ['Skipped CLAUDE.md (claudeMdEnabled is false in .omc-config.json)'],
          },
        });
      }

      const localOutcome = runBuiltCoordinator(request('local'));
      expect(localOutcome).toMatchObject({ exitCode: 0, response: { ok: true, mode: 'local' } });
      expect(localOutcome.response).toMatchObject({ warnings: [] });
      const localOutput = readFileSync(join(root, 'CLAUDE.md'), 'utf8');
      expect(localOutput).toContain('<!-- OMC:VERSION:1.0.0 -->');
      expect(localOutput).toContain('# canonical');
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
  it('rejects an escaped built coordinator request before transaction mutation', () => {
    const { root } = fixture();
    const pluginRoot = process.cwd();
    const canonicalSource = join(pluginRoot, 'docs', 'CLAUDE.md');
    const packageVersion = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8')).version;
    const sourceSha256 = createHash('sha256').update(readFileSync(canonicalSource)).digest('hex');
    const outcome = spawnSync(process.execPath, ['bridge/claude-md-coordinator.cjs'], {
      cwd: pluginRoot,
      encoding: 'utf8',
      input: JSON.stringify({
        schemaVersion: CLAUDE_MD_COORDINATOR_SCHEMA_VERSION,
        engineVersion: packageVersion,
        mode: 'local',
        configRoot: root,
        pluginRoot,
        sourcePath: join(root, 'outside.md'),
        sourceSha256,
        sourceVersion: packageVersion,
      }),
    });
    expect(outcome.status).toBe(3);
    const response = JSON.parse(outcome.stdout);
    expect(response).toMatchObject({ ok: false, exitCode: 3 });
    expect(response.error).toContain('Source must be inside plugin root');
    expect(nodeFs.existsSync(join(root, 'CLAUDE.md'))).toBe(false);
  });
});

describe('claudeMdEnabled config switch', () => {
  function configRoot(config?: string): string {
    const { root } = fixture();
    if (config !== undefined) writeFileSync(join(root, '.omc-config.json'), config);
    return root;
  }

  it('is enabled when the config file or the key is missing', () => {
    expect(isClaudeMdEnabledInConfig(configRoot())).toBe(true);
    expect(isClaudeMdEnabledInConfig(configRoot('{}'))).toBe(true);
    expect(isClaudeMdEnabledInConfig(configRoot('{"hudEnabled":false}'))).toBe(true);
  });

  it('is enabled for an explicit true', () => {
    expect(isClaudeMdEnabledInConfig(configRoot('{"claudeMdEnabled":true}'))).toBe(true);
  });

  it('is disabled only for an explicit false', () => {
    expect(isClaudeMdEnabledInConfig(configRoot('{"claudeMdEnabled":false}'))).toBe(false);
    expect(isClaudeMdEnabledInConfig(configRoot('{"claudeMdEnabled":"false"}'))).toBe(true);
    expect(isClaudeMdEnabledInConfig(configRoot('{"claudeMdEnabled":0}'))).toBe(true);
    expect(isClaudeMdEnabledInConfig(configRoot('{"claudeMdEnabled":null}'))).toBe(true);
  });

  it('is enabled when the config is unparsable', () => {
    expect(isClaudeMdEnabledInConfig(configRoot('{not json'))).toBe(true);
    expect(isClaudeMdEnabledInConfig(configRoot('null'))).toBe(true);
  });
});
