import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectPalaceData } from '../collect.js';
import { ingestKnowledge } from '../../../hooks/wiki/ingest.js';
import { getWikiDir } from '../../../hooks/wiki/storage.js';
import { appendInboxRows, withInboxLock, type InboxRow } from '../../../hooks/memory-capture/inbox.js';
import { getNotepadPath } from '../../../hooks/notepad/index.js';
import { flagWikiPage } from '../../../lib/memory-guard/guard.js';
import { appendObservation } from '../../../lib/memory-utility/observations.js';
import { OBSERVATION_SCHEMA } from '../../../lib/memory-utility/types.js';

/** A repository with `count` commits on main, written by fast-import in one pass. */
function seedHistory(dir: string, count: number): void {
  let stream = '';
  for (let i = 0; i < count; i++) {
    const message = `commit ${i}`;
    const content = `line ${i}\n`;
    stream += `commit refs/heads/main\n`;
    stream += `committer Test Author <test@example.invalid> ${1700000000 + i} +0000\n`;
    stream += `data ${Buffer.byteLength(message)}\n${message}\n`;
    stream += `M 644 inline f${i % 3}.txt\n`;
    stream += `data ${Buffer.byteLength(content)}\n${content}\n`;
    stream += `M 644 inline shared.txt\n`;
    stream += `data ${Buffer.byteLength(content)}\n${content}\n`;
  }
  execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input: stream });
}

const IDENTITY = ['-c', 'user.name=Test Author', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'];

/** Writes `name` with `content` and commits it. */
function commitFile(dir: string, name: string, content: string, message: string): void {
  writeFileSync(join(dir, name), content);
  execFileSync('git', ['add', name], { cwd: dir });
  execFileSync('git', [...IDENTITY, 'commit', '-q', '-m', message], { cwd: dir });
}

/** Stands in for gpg: a good-signature line when git verifies a commit. */
const FAKE_GPG = [
  '#!/bin/sh',
  'case "$*" in',
  '  *--verify*)',
  '    echo "[GNUPG:] GOODSIG 0000000000000001 Signer Name <signer@example.invalid>"',
  '    echo \'gpg: Good signature from "Signer Name <signer@example.invalid>"\' >&2',
  '    ;;',
  'esac',
  '',
].join('\n');

describe('collectPalaceData', () => {
  let tempDir: string;
  let savedCapture: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'palace-collect-'));
    // A repository keeps its state under the directory itself; a plain directory shares one state anchor.
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: tempDir });
    savedCapture = process.env.OMC_MEMORY_CAPTURE;
    delete process.env.OMC_MEMORY_CAPTURE;
  });

  afterEach(() => {
    if (savedCapture === undefined) delete process.env.OMC_MEMORY_CAPTURE;
    else process.env.OMC_MEMORY_CAPTURE = savedCapture;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('reads wiki pages with their content and leaves optional sources empty when absent', async () => {
    ingestKnowledge(tempDir, { title: 'Deploy', content: 'Deploy with the script.', tags: ['ops'], category: 'reference' });

    const data = await collectPalaceData(tempDir, { people: false });

    expect(data.pages.map(page => page.title)).toEqual(['Deploy']);
    expect(data.pages[0].content).toContain('Deploy with the script.');
    expect(data.projectMemory).toBeNull();
    expect(data.notepad).toBeNull();
    expect(data.candidates).toBeNull();
    expect(data.conflicts).toEqual([]);
    expect(data.utility).toEqual([]);
    expect(data.people).toBeNull();
    expect(data.history.available).toBe(false);
  });

  it('leaves out a page whose lifecycle this version does not know', async () => {
    ingestKnowledge(tempDir, { title: 'Deploy', content: 'Deploy with the script.', tags: ['ops'], category: 'reference' });
    ingestKnowledge(tempDir, { title: 'Parked', content: 'Parked page.', tags: [], category: 'reference' });
    const parked = join(getWikiDir(tempDir), 'parked.md');
    writeFileSync(parked, readFileSync(parked, 'utf-8').replace(/^---\n/, '---\nlifecycle: parked\n'));

    const data = await collectPalaceData(tempDir, { people: false });

    expect(data.pages.map(page => page.title)).toEqual(['Deploy']);
  });

  it('reads the utility data of the git root from a subdirectory, where the hooks write it', async () => {
    const sub = join(tempDir, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    appendObservation(tempDir, {
      schema: OBSERVATION_SCHEMA,
      observation_id: 'o1',
      scope: 'item',
      memory_ids: ['wiki:deploy'],
      label: 'harmful',
      evidence: 'owner_correction',
      created_at: '2026-12-18T10:00:00.000Z',
    });

    const data = await collectPalaceData(sub, { people: false });

    expect(data.utility.map(subject => subject.key)).toEqual(['item:wiki:deploy']);
  });

  it('reads the notepad when the file exists', async () => {
    mkdirSync(join(tempDir, '.omc'), { recursive: true });
    writeFileSync(getNotepadPath(tempDir), '# Notes\n\nWorking note.\n');

    const data = await collectPalaceData(tempDir, { people: false });

    expect(data.notepad).toContain('Working note.');
  });

  it('lists the flagged conflict between two wiki pages once', async () => {
    ingestKnowledge(tempDir, { title: 'Alpha', content: 'Alpha value.', tags: [], category: 'reference' });
    ingestKnowledge(tempDir, { title: 'Beta', content: 'Beta value.', tags: [], category: 'reference' });
    flagWikiPage(tempDir, 'alpha.md', ['wiki:beta']);

    const data = await collectPalaceData(tempDir, { people: false });

    expect(data.conflicts).toEqual([{ a: 'wiki:alpha', b: 'wiki:beta' }]);
  });

  it('adds the inbox candidates only when OMC_MEMORY_CAPTURE is on', async () => {
    const row: InboxRow = {
      id: 'cand-000000000001',
      time: '2026-12-18T10:00:00.000Z',
      session: 'session-1',
      text: 'Always use pnpm here.',
      trigger: 'always',
      status: 'candidate',
    };
    await withInboxLock(tempDir, () => appendInboxRows(tempDir, [row]));

    const off = await collectPalaceData(tempDir, { people: false });
    expect(off.candidates).toBeNull();

    process.env.OMC_MEMORY_CAPTURE = '1';
    const on = await collectPalaceData(tempDir, { people: false });
    expect(on.candidates?.map(candidate => candidate.text)).toEqual(['Always use pnpm here.']);
  });

  it('keeps 500 commits and at most 50 diffs of a 600-commit repository, without authors when people is off', async () => {
    seedHistory(tempDir, 600);

    const data = await collectPalaceData(tempDir, { people: false });

    expect(data.history.available).toBe(true);
    expect(data.history.commits).toHaveLength(500);
    expect(data.history.diffs.length).toBeLessThanOrEqual(50);
    expect(data.history.diffs.length).toBeGreaterThan(0);
    expect(data.history.commits[0].subject).toBe('commit 599');
    expect(data.history.commits[0].files).toEqual(['f2.txt', 'shared.txt']);
    expect(data.history.commits[0]).not.toHaveProperty('author');
    expect(data.history.diffs[0].patch).toContain('+line 599');
  });

  it('builds the people graph from git names only, without e-mail addresses', async () => {
    seedHistory(tempDir, 6);
    ingestKnowledge(tempDir, { title: 'Alice', content: 'Alice owns billing.', tags: ['person'], category: 'reference' });

    const data = await collectPalaceData(tempDir, { people: true });

    expect(data.people).not.toBeNull();
    const persons = data.people?.persons ?? [];
    const author = persons.find(person => person.name === 'Test Author');
    expect(author?.commits).toBe(6);
    expect(author?.files.map(file => file.path)).toEqual(expect.arrayContaining(['f0.txt', 'f1.txt', 'f2.txt']));
    expect(persons.find(person => person.name === 'Alice')?.pages).toEqual(['alice.md']);
    expect(JSON.stringify(data.people)).not.toContain('@');
    expect(data.history.commits[0].author).toBe('Test Author');
    expect(data.people?.cochanges.length).toBeGreaterThan(0);
  });

  it('lists a non-ASCII file name as written, not quoted and escaped', async () => {
    commitFile(tempDir, 'zażółć.md', 'accents\n', 'Accented name');
    commitFile(tempDir, 'ascii.md', 'plain\n', 'Plain name');

    const data = await collectPalaceData(tempDir, { people: false });

    const files = data.history.commits.flatMap(commit => commit.files);
    expect(files).toHaveLength(2);
    expect(files).toEqual(expect.arrayContaining(['zażółć.md', 'ascii.md']));
  });

  it('keeps the commits when the patches exceed the output limit, and marks the patches unavailable', async () => {
    commitFile(tempDir, 'small.txt', 'small\n', 'Small change');
    // About 8.7 MB of text: its patch (about 9 MB) is above the 8 MiB output limit, the name-only log is not.
    commitFile(tempDir, 'big.txt', 'a line of text that is long enough\n'.repeat(250_000), 'Big change');

    const data = await collectPalaceData(tempDir, { people: false });

    expect(data.history.available).toBe(true);
    expect(data.history.patchesAvailable).toBe(false);
    expect(data.history.commits.map(commit => commit.subject)).toEqual(['Big change', 'Small change']);
    expect(data.history.diffs).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('reads the file lists without the signature lines of a signed commit', async () => {
    commitFile(tempDir, 'a.txt', 'one\n', 'Plain one');
    // A commit with a gpgsig header: git verifies it when log.showSignature is on. Its tree is the one above.
    const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    const parent = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    const signed = [
      `tree ${tree}`,
      `parent ${parent}`,
      'author Test Author <test@example.invalid> 1700000001 +0000',
      'committer Test Author <test@example.invalid> 1700000001 +0000',
      'gpgsig -----BEGIN PGP SIGNATURE-----',
      ' ',
      ' fake',
      ' -----END PGP SIGNATURE-----',
      '',
      'Signed two',
      '',
    ].join('\n');
    const signedSha = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
      cwd: tempDir,
      input: signed,
      encoding: 'utf-8',
    }).trim();
    execFileSync('git', ['update-ref', 'refs/heads/main', signedSha], { cwd: tempDir });
    commitFile(tempDir, 'b.txt', 'two\n', 'Plain three');
    const gpg = join(tempDir, 'fake-gpg.sh');
    writeFileSync(gpg, FAKE_GPG, { mode: 0o755 });
    execFileSync('git', ['config', 'gpg.program', gpg], { cwd: tempDir });
    execFileSync('git', ['config', 'log.showSignature', 'true'], { cwd: tempDir });

    const data = await collectPalaceData(tempDir, { people: true });

    expect(data.history.commits.map(commit => commit.subject)).toEqual(['Plain three', 'Signed two', 'Plain one']);
    expect(data.history.commits[0].files).toEqual(['b.txt']);
    expect(data.history.diffs.map(diff => diff.subject)).toEqual(['Plain three', 'Signed two', 'Plain one']);
    expect(JSON.stringify(data)).not.toContain('signer@example.invalid');
  });

  it.skipIf(process.platform === 'win32')('reads the patches without running a diff program of the repository', async () => {
    const marker = join(tempDir, 'ran');
    const program = join(tempDir, 'textconv.sh');
    writeFileSync(program, `#!/bin/sh\n: > '${marker}'\n`, { mode: 0o755 });
    const sub = join(tempDir, 'sub');
    execFileSync('git', ['init', '-q', '-b', 'main', sub]);
    for (const repo of [tempDir, sub]) {
      execFileSync('git', ['config', 'diff.probe.textconv', program], { cwd: repo });
      writeFileSync(join(repo, '.git', 'info', 'attributes'), '*.txt diff=probe\n');
    }
    // With this setting git shows a submodule change through a second `git diff` inside the submodule.
    execFileSync('git', ['config', 'diff.submodule', 'diff'], { cwd: tempDir });
    commitFile(sub, 'inner.txt', 'inner\n', 'Inner');
    execFileSync('git', ['add', 'sub'], { cwd: tempDir, stdio: 'ignore' });
    commitFile(tempDir, 'a.txt', 'one\n', 'Text and submodule');

    const data = await collectPalaceData(tempDir, { people: false });

    expect(existsSync(marker)).toBe(false);
    expect(data.history.diffs[0].patch).toContain('+one');
    expect(data.history.diffs[0].patch).toContain('+Subproject commit ');
  });

  it.skipIf(process.platform === 'win32')('does not fetch a missing object from a promisor remote of the repository', async () => {
    const marker = join(tempDir, 'fetched');
    const program = join(tempDir, 'upload-pack.sh');
    writeFileSync(program, `#!/bin/sh\n: > '${marker}'\n`, { mode: 0o755 });
    commitFile(tempDir, 'a.txt', 'one\n', 'Only commit');
    const blob = execFileSync('git', ['rev-parse', 'HEAD:a.txt'], { cwd: tempDir, encoding: 'utf-8' }).trim();
    rmSync(join(tempDir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
    execFileSync('git', ['config', 'remote.origin.url', tempDir], { cwd: tempDir });
    execFileSync('git', ['config', 'remote.origin.promisor', 'true'], { cwd: tempDir });
    execFileSync('git', ['config', 'remote.origin.uploadpack', program], { cwd: tempDir });

    const data = await collectPalaceData(tempDir, { people: false });

    expect(existsSync(marker)).toBe(false);
    expect(data.history.available).toBe(true);
    expect(data.history.commits.map(commit => commit.subject)).toEqual(['Only commit']);
    expect(data.history.patchesAvailable).toBe(false);
    expect(data.history.diffs).toEqual([]);
  });
});
