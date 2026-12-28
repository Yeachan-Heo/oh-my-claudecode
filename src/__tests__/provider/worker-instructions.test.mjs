/* global process, Buffer */
// Project instructions of a provider worker: the chain of CLAUDE.md / CLAUDE.local.md / AGENTS.md
// files the host would load with the project source on, the @path imports, the resolved-path
// filters (document extensions, secret names, secrets directories, the task-area boundary, a
// carried project deny rule) and the per-file and total byte budgets.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { makeTmp } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const instructions = require('../../../scripts/provider/lib/instructions.cjs');
const settings = require('../../../scripts/provider/lib/settings.cjs');
const pathform = require('../../../scripts/provider/lib/pathform.cjs');

describe.skipIf(process.platform === 'win32')('provider worker project instructions', () => {
  let tmp;
  let counter = 0;
  beforeAll(() => {
    tmp = makeTmp('provider-instructions-');
  });
  afterAll(() => tmp.cleanup());

  const work = (files = {}) => {
    const dir = join(tmp.dir, `w${++counter}`);
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) {
      const file = join(dir, name);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, text);
    }
    return dir;
  };
  // The chain of directories climbs above the temp directory, so files of other directories on the
  // machine could enter the result on a shared box: everything the assertions see is scoped to the
  // temp directory of this test run.
  const read = (dir, options = {}) => {
    const r = instructions.projectInstructions(dir, { home: join(tmp.dir, 'home'), ...options });
    return { entries: r.entries.filter((e) => e.file.startsWith(tmp.dir)), warnings: r.warnings.filter((w) => w.includes(tmp.dir)) };
  };
  const carried = (r) => r.entries.map((e) => e.file);

  it('(WI-1) golden chain: the CLAUDE.md of the working directory with an @import inside the directory is carried, the import after the chain file, the header names the file like the host does', () => {
    const dir = work({ 'CLAUDE.md': '# rules\n- @notes.md\n', 'notes.md': 'MARKER-NOTES-wi1\n' });
    const r = read(dir);
    expect(r.warnings).toEqual([]);
    expect(carried(r)).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'notes.md')]);
    expect(r.entries[0].text).toContain('# rules');
    expect(r.entries[1].text).toContain('MARKER-NOTES-wi1');
    expect(instructions.instructionsText(r.entries)).toBe(`Contents of ${join(dir, 'CLAUDE.md')} (project instructions):\n\n# rules\n- @notes.md\n\nContents of ${join(dir, 'notes.md')} (project instructions):\n\nMARKER-NOTES-wi1\n`);
  });

  it('(WI-2) the chain climbs directory by directory, root first, all three names per directory', () => {
    const deep = work({ 'a/b/cwd/AGENTS.md': 'MARKER-DEEP-wi2\n' });
    const dir = join(deep, 'a', 'b', 'cwd');
    writeFileSync(join(deep, 'a', 'b', 'CLAUDE.local.md'), 'MARKER-LOCAL-wi2\n');
    writeFileSync(join(deep, 'a', 'AGENTS.md'), 'MARKER-UPPER-wi2\n');
    const r = read(dir);
    expect(r.warnings).toEqual([]);
    expect(carried(r)).toContain(join(deep, 'a', 'AGENTS.md'));
    expect(carried(r)).toContain(join(deep, 'a', 'b', 'CLAUDE.local.md'));
    expect(carried(r)).toContain(join(deep, 'a', 'b', 'cwd', 'AGENTS.md'));
    expect(carried(r).indexOf(join(deep, 'a', 'AGENTS.md'))).toBeLessThan(carried(r).indexOf(join(deep, 'a', 'b', 'CLAUDE.local.md')));
    expect(carried(r).indexOf(join(deep, 'a', 'b', 'CLAUDE.local.md'))).toBeLessThan(carried(r).indexOf(join(deep, 'a', 'b', 'cwd', 'AGENTS.md')));
  });

  it('(WI-3) a chain file of a directory above the task directory is bounded by its own directory, not by the task area; an import target outside the task directory and the config directory is refused with one line', () => {
    const task = work({ 'task/CLAUDE.md': 'MARKER-TASK-wi3\n' });
    const dir = join(task, 'task');
    writeFileSync(join(task, 'above.md'), 'MARKER-ABOVE-wi3\n');
    writeFileSync(join(task, 'task', 'AGENTS.md'), '- @../above.md\n');
    const r = read(dir);
    expect(carried(r)).toContain(join(task, 'task', 'CLAUDE.md'));
    // The chain file of the task directory imports ../above.md: outside the task directory, refused.
    expect(carried(r)).not.toContain(join(task, 'above.md'));
    expect(r.warnings.some((w) => w.includes(join(task, 'above.md')) && w.includes('outside the task working directory'))).toBe(true);
    // A chain file above the task directory is bounded by its own directory and passes when it lies there.
    // It is planted beside the task directory (an ancestor of the working directory, above the task
    // directory, no ancestor of any other case) and removed before the case ends.
    writeFileSync(join(task, 'CLAUDE.md'), 'MARKER-MACHINE-wi3\n');
    const r2 = read(dir);
    expect(carried(r2)).toContain(join(task, 'CLAUDE.md'));
    expect(r2.warnings.every((w) => !w.includes('MARKER-MACHINE') && !w.includes(join(task, 'CLAUDE.md')))).toBe(true);
    rmSync(join(task, 'CLAUDE.md'), { force: true });
  });

  it('(WI-4) the task directory is cut at the LAST /.omc/team/ marker of the real working directory path; a nested team belongs to its inner task directory', () => {
    const task = work({
      '.omc/team/outer/worktrees/w1/.omc/team/inner/worktrees/w2/CLAUDE.md': '- @shared.md\n',
    });
    const inner = join(task, '.omc', 'team', 'outer', 'worktrees', 'w1', '.omc', 'team', 'inner', 'worktrees', 'w2');
    const outer = join(task, '.omc', 'team', 'outer', 'worktrees', 'w1');
    // Task directory of the inner worker: the part before the LAST /.omc/team/ marker, so the task
    // directory of the inner team is the outer worker directory. An import into it passes, an
    // import above it (into the outer task root) is refused.
    expect(carried(read(inner))).toContain(join(inner, 'CLAUDE.md'));
    const up = (n) => Array(n).fill('..').join('/');
    writeFileSync(join(outer, 'own.md'), 'MARKER-OWN-wi4\n');
    writeFileSync(join(inner, 'CLAUDE.md'), `- @${up(5)}/own.md\n`);
    const r = read(inner);
    expect(carried(r)).toContain(join(outer, 'own.md'));
    writeFileSync(join(task, 'shared.md'), 'MARKER-SHARED-wi4\n');
    writeFileSync(join(inner, 'CLAUDE.md'), `- @${up(10)}/shared.md\n`);
    const r2 = read(inner);
    expect(carried(r2)).not.toContain(join(task, 'shared.md'));
    expect(r2.warnings.some((w) => w.includes(join(task, 'shared.md')) && w.includes('outside the task working directory'))).toBe(true);
  });

  it('(WI-5) the resolved path is judged, never the link name: a link to a secret-named file is refused, a secret-named link to a plain document passes', () => {
    const dir = work({ 'CLAUDE.md': '- @link.md\n- @odd-name.md\n', 'notes.md': 'MARKER-NOTES-wi5\n' });
    writeFileSync(join(dir, 'secrets.md'), 'MARKER-SECRET-wi5\n');
    symlinkSync(join(dir, 'secrets.md'), join(dir, 'link.md'));
    symlinkSync(join(dir, 'notes.md'), join(dir, 'odd-name.md'));
    const r = read(dir);
    expect(carried(r)).not.toContain(join(dir, 'link.md'));
    expect(carried(r)).toContain(join(dir, 'odd-name.md')); // carried under its link name, the target judged
    expect(r.warnings.some((w) => w.includes(join(dir, 'link.md')) && w.includes('looks like a secret file'))).toBe(true);
  });

  it('(WI-6) secret file names behind an allowed extension are refused as marked words of the resolved base name; ordinary documents pass', () => {
    const dir = work({ 'CLAUDE.md': 'x\n' });
    for (const [name, ok] of [['credentials.md', false], ['.env.md', false], ['my-credentials.md', false], ['server.key.txt', false], ['secrets.md', false], ['sa_key.txt', false], ['kubeconfig.txt', false], ['passwd.md', false], ['apikey.md', false], ['privatekey.md', false], ['secretkey.md', false], ['.envrc.md', false], ['cert.pem.md', false], ['id_rsa.md', false], ['AGENTS.md', true], ['README.md', true], ['session-id.md', true], ['task-id-7.md', true], ['device-id.md', true], ['rules-notes.md', true]]) {
      expect(instructions.hasSecretName(join(dir, name)), name).toBe(!ok);
    }
    expect(instructions.SECRET_NAME_RE.test(join(dir, 'CLAUDE.md'))).toBe(false);
  });

  it('(WI-7) a path segment named like a secrets directory refuses the file; an ordinary word that merely contains it passes', () => {
    const dir = work({ 'CLAUDE.md': '- @safe/notes.md\n- @safeguard/notes2.md\n' });
    mkdirSync(join(dir, 'safe'), { recursive: true });
    writeFileSync(join(dir, 'safe', 'notes.md'), 'x\n');
    mkdirSync(join(dir, 'safeguard'), { recursive: true });
    writeFileSync(join(dir, 'safeguard', 'notes2.md'), 'x\n');
    const r = read(dir);
    expect(carried(r)).not.toContain(join(dir, 'safe', 'notes.md'));
    expect(carried(r)).toContain(join(dir, 'safeguard', 'notes2.md'));
    expect(r.warnings.some((w) => w.includes(join(dir, 'safe', 'notes.md')) && w.includes('secrets directory'))).toBe(true);
    for (const segment of ['safe', 'Safe', '.safe', 'safe.bak', 'old-safe', '.safe2']) {
      expect(instructions.inVaultDirectory(`/x/${segment}/n.md`), segment).toBe(true);
    }
    expect(instructions.inVaultDirectory('/x/safeguard/n.md')).toBe(false);
  });

  it('(WI-8) an import target must look like a text document: a known extension passes, a different one or none is refused with one line', () => {
    const dir = work({ 'CLAUDE.md': '- @data.txt\n- @data.yaml\n- @data\n' });
    writeFileSync(join(dir, 'data.txt'), 'MARKER-TXT-wi8\n');
    writeFileSync(join(dir, 'data.yaml'), 'a: b\n');
    writeFileSync(join(dir, 'data'), 'raw\n');
    const r = read(dir);
    expect(carried(r)).toContain(join(dir, 'data.txt'));
    expect(carried(r)).not.toContain(join(dir, 'data.yaml'));
    expect(carried(r)).not.toContain(join(dir, 'data'));
    expect(r.warnings.some((w) => w.includes(join(dir, 'data.yaml')) && w.includes('not a text document'))).toBe(true);
    expect(r.warnings.some((w) => w.includes(join(dir, 'data')) && w.includes('not a text document'))).toBe(true);
    for (const extension of ['.md', '.markdown', '.txt']) {
      expect(instructions.isDocument(`/x/notes${extension}`), extension).toBe(true);
    }
    expect(instructions.isDocument('/x/notes.json')).toBe(false);
  });

  it('(WI-10) a file larger than the per-file limit is not read at all and not carried; a NUL byte refuses the file; a byte order mark is skipped', () => {
    const dir = work({ 'CLAUDE.md': '- @big.md\n- @nul.md\n- @bom.md\n', 'bom.md': '\uFEFFMARKER-BOM-wi10\n' });
    writeFileSync(join(dir, 'big.md'), 'x'.repeat(instructions.FILE_LIMIT + 1));
    writeFileSync(join(dir, 'nul.md'), 'a\0b');
    const r = read(dir);
    expect(carried(r)).toContain(join(dir, 'bom.md'));
    expect(r.entries.find((e) => e.file.endsWith('bom.md')).text.startsWith('MARKER-BOM-wi10')).toBe(true);
    expect(carried(r)).not.toContain(join(dir, 'big.md'));
    expect(r.warnings.some((w) => w.includes(join(dir, 'big.md')) && w.includes(`${instructions.FILE_LIMIT + 1} bytes, larger than`))).toBe(true);
    expect(carried(r)).not.toContain(join(dir, 'nul.md'));
    expect(r.warnings.some((w) => w.includes(join(dir, 'nul.md')) && w.includes('NUL byte'))).toBe(true);
    expect(r.warnings.every((w) => !w.includes('bom.md'))).toBe(true);
  });

  it('(WI-11) fallback budget: the sections together stop at the total limit, a section that would exceed it is skipped whole with one line, byte math counts UTF-8 bytes', () => {
    const dir = work({ 'CLAUDE.md': '- @first.md\n- @second.md\n' });
    // Two multi-byte files whose second fits only in the character math: with L the length of one
    // section header (pure ASCII, all three near enough), the budget 3L + 115 sits between the
    // character total of all three sections (3L + 109) and their byte total (3L + 121, the second is
    // 12 characters but 24 bytes): a character-counting reader carries the second, a byte-counting
    // one refuses it whole. Every carried section counts, the chain file included.
    const L = Buffer.byteLength(`Contents of ${join(dir, 'CLAUDE.md')} (project instructions):\n\n`);
    const first = 'a'.repeat(70);
    const second = '\u0119'.repeat(12); // 12 characters, 24 bytes of UTF-8
    writeFileSync(join(dir, 'first.md'), first);
    writeFileSync(join(dir, 'second.md'), second);
    const budget = 3 * L + 115;
    const r = read(dir, { totalLimit: budget });
    expect(carried(r)).toContain(join(dir, 'first.md'));
    expect(carried(r)).not.toContain(join(dir, 'second.md'));
    const line = r.warnings.find((w) => w.includes(join(dir, 'second.md')));
    expect(line).toContain(`${budget}-byte total limit`);
    expect(line).toContain('execve');
  });

  it('(WI-12) the default budget is the file-road budget: totalLimit null behaves like TOTAL_LIMIT_FILE (both half-megabyte files carried where the execve budget refuses the second) and the refusal line names no execve bound', () => {
    expect(instructions.TOTAL_LIMIT_FILE).toBe(8 * 1024 * 1024);
    expect(instructions.TOTAL_LIMIT_ARG).toBe(131072 - 16 * 1024);
    const dir = work({ 'CLAUDE.md': '- @a.md\n- @b.md\n' });
    writeFileSync(join(dir, 'a.md'), 'a'.repeat(512 * 1024));
    writeFileSync(join(dir, 'b.md'), 'b'.repeat(512 * 1024));
    const fileRoad = read(dir, { totalLimit: null }); // the file road
    expect(carried(fileRoad)).toEqual(carried(read(dir, { totalLimit: instructions.TOTAL_LIMIT_FILE })));
    expect(carried(fileRoad)).toContain(join(dir, 'a.md'));
    expect(carried(fileRoad)).toContain(join(dir, 'b.md'));
    // Without the option (totalLimit undefined) the budget is the execve one: two 60 KiB files fit
    // one after the other in the file-road budget but not beside each other in 114688 bytes.
    const small = work({ 'CLAUDE.md': '- @a2.md\n- @b2.md\n' });
    writeFileSync(join(small, 'a2.md'), 'a'.repeat(60 * 1024));
    writeFileSync(join(small, 'b2.md'), 'b'.repeat(60 * 1024));
    const argRoad = read(small);
    expect(carried(argRoad)).toContain(join(small, 'a2.md'));
    expect(carried(argRoad)).not.toContain(join(small, 'b2.md'));
    expect(argRoad.warnings.find((w) => w.includes(join(small, 'b2.md')))).toContain('execve');
  });

  it('(WI-13) imports beyond the depth limit are summarized in one line at the end; an existing file is carried once however many routes reach it', () => {
    const dir = work({ 'CLAUDE.md': '- @l1.md\n- @l1.md\n' });
    for (let i = 1; i <= 6; i++) writeFileSync(join(dir, `l${i}.md`), `- @l${i + 1}.md\nMARKER-${i}\n`);
    const r = read(dir);
    expect(carried(r).filter((f) => f.includes('l1.md')).length).toBe(1);
    expect(instructions.IMPORT_DEPTH).toBe(4); // the host documents a maximum depth of four hops
    expect(carried(r)).toContain(join(dir, 'l4.md'));
    expect(carried(r)).not.toContain(join(dir, 'l5.md'));
    expect(r.warnings.filter((w) => w.includes('beyond the import depth limit')).length).toBe(1);
    expect(r.warnings.find((w) => w.includes('beyond the import depth limit'))).toContain(join(dir, 'l5.md'));
  });

  it('(WI-14) trailing punctuation of an import token is cut; a missing file is silent', () => {
    const dir = work({ 'CLAUDE.md': 'see @notes.md. and @notes.md?\n- @missing.md\n' });
    writeFileSync(join(dir, 'notes.md'), 'MARKER-PUNCT-wi14\n');
    const r = read(dir);
    expect(r.warnings.every((w) => !w.includes('missing.md'))).toBe(true);
    expect(carried(r).filter((f) => f.endsWith('notes.md')).length).toBe(1);
    expect(carried(r)).toContain(join(dir, 'notes.md'));
  });

  it('(WI-15) empty and missing files add nothing; an @~ import of the config directory written by a repo file is not followed, its text stays', () => {
    const dir = work({ 'CLAUDE.md': '- @empty.md\n- @~/.claude/config-rules.md\n' });
    writeFileSync(join(dir, 'empty.md'), '   \n');
    const home = join(tmp.dir, `home${++counter}`);
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'config-rules.md'), 'MARKER-CONFIG-wi15\n');
    const r = read(dir, { home });
    expect(carried(r)).not.toContain(join(dir, 'empty.md'));
    expect(carried(r)).not.toContain(join(home, '.claude', 'config-rules.md'));
    expect(r.warnings.some((w) => w.includes(join(home, '.claude', 'config-rules.md')) && w.includes('not carried'))).toBe(true);
  });
  it('(WI-17) an @import inside a Markdown code range is not followed: a fenced block, an indented block and an inline span hide the token; prose and a list item do not', () => {
    const dir = work({ 'CLAUDE.md': ['prose @real.md', '', '```', '@fenced.md', '```', '~~~sh', '@fenced2.md', '~~~', '', '    @indented.md', '', 'span `@spanned.md` end', '- @listed.md', ''].join('\n') });
    for (const name of ['real.md', 'listed.md', 'fenced.md', 'fenced2.md', 'indented.md', 'spanned.md']) writeFileSync(join(dir, name), `MARKER-${name}\n`);
    const r = read(dir);
    expect(carried(r)).toContain(join(dir, 'real.md'));
    expect(carried(r)).toContain(join(dir, 'listed.md'));
    expect(carried(r)).not.toContain(join(dir, 'fenced.md'));
    expect(carried(r)).not.toContain(join(dir, 'fenced2.md'));
    expect(carried(r)).not.toContain(join(dir, 'indented.md'));
    expect(carried(r)).not.toContain(join(dir, 'spanned.md'));
    expect(r.warnings.every((w) => !w.includes('fenced') && !w.includes('indented') && !w.includes('spanned'))).toBe(true); // not followed, so not refused either
  });

  it('(WI-18) the nested .claude instruction files of a directory are chain candidates: .claude/CLAUDE.md and .claude/AGENTS.md come after the top-level names', () => {
    const dir = work({ 'CLAUDE.md': 'top\n', '.claude/CLAUDE.md': 'nested-claude\n', '.claude/AGENTS.md': 'nested-agents\n' });
    const r = read(dir);
    expect(r.warnings).toEqual([]);
    expect(carried(r)).toEqual([join(dir, 'CLAUDE.md'), join(dir, '.claude', 'CLAUDE.md'), join(dir, '.claude', 'AGENTS.md')]);
    // The layout of the documented local setup (omc-setup --local writes only the nested file) is carried as the only chain file.
    const only = work({ 'a/.claude/CLAUDE.md': 'MARKER-LOCAL-ONLY-wi18\n' });
    expect(carried(read(join(only, 'a')))).toContain(join(only, 'a', '.claude', 'CLAUDE.md'));
  });
  it('(WI-19) a file rejected during reading is recorded as seen: repeated imports of the same NUL-bearing file warn once and are not reopened', () => {
    const dir = work({ 'CLAUDE.md': '- @nul.md\n- @nul.md\n- @nul.md\n' });
    writeFileSync(join(dir, 'nul.md'), 'a\0b');
    const r = read(dir);
    expect(carried(r)).not.toContain(join(dir, 'nul.md'));
    const lines = r.warnings.filter((w) => w.includes(join(dir, 'nul.md')));
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain('NUL byte');
  });

  it('(WI-15b) an import outside the task directory named by a repo file is not followed by any road (@~, ../, an absolute path, a link), its text stays and the line names it', () => {
    const home = join(tmp.dir, `home${++counter}`);
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'shared.md'), 'MARKER-SHARED-wi15b\n');
    const dir = work({
      'CLAUDE.md': ['- @~/.claude/shared.md', `- @../${basename(home)}/.claude/shared.md`, `- @${join(home, '.claude', 'shared.md')}`, '- @link.md', '- @inner.md', ''].join('\n'),
      'inner.md': `- @${join(home, '.claude', 'shared.md')}\n`,
    });
    symlinkSync(join(home, '.claude', 'shared.md'), join(dir, 'link.md'));
    const r = read(dir, { home });
    expect(carried(r)).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'inner.md')]);
    expect(r.warnings.some((w) => w.includes(join(home, '.claude', 'shared.md')) && w.includes('not carried'))).toBe(true);
    expect(r.warnings.some((w) => w.includes(join(dir, 'link.md')) && w.includes('not carried'))).toBe(true);
  });
  it('(WI-15c) a CLAUDE.md of the config directory above the working directory follows its own import into the config directory', () => {
    const home = join(tmp.dir, `home${++counter}`);
    mkdirSync(join(home, '.claude', 'projects', 'x'), { recursive: true });
    writeFileSync(join(home, '.claude', 'projects', 'CLAUDE.md'), '- @~/.claude/shared.md\n');
    writeFileSync(join(home, '.claude', 'shared.md'), 'MARKER-SHARED-wi15c\n');
    const r = read(join(home, '.claude', 'projects', 'x'), { home });
    expect(carried(r)).toContain(join(home, '.claude', 'projects', 'CLAUDE.md'));
    expect(carried(r)).toContain(join(home, '.claude', 'shared.md'));
  });
  it('(WI-15d) a CLAUDE.md of the machine rules above the repository reaches the config directory; a link to a config file inside the repository does not', () => {
    const home = join(tmp.dir, `home${++counter}`);
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'more.md'), 'MARKER-MORE-wi15d\n');
    writeFileSync(join(home, '.claude', 'rules.md'), 'MARKER-RULES-wi15d\n');
    const base = work({ 'CLAUDE.md': '- @~/.claude/more.md\n', 'proj/.keep': '' });
    const proj = join(base, 'proj');
    symlinkSync(join(home, '.claude', 'rules.md'), join(proj, 'link.md'));
    writeFileSync(join(proj, 'CLAUDE.md'), '- @link.md\n');
    const r = read(proj, { home });
    expect(carried(r)).toContain(join(base, 'CLAUDE.md'));
    expect(carried(r)).toContain(join(home, '.claude', 'more.md'));
    expect(carried(r)).not.toContain(join(proj, 'link.md'));
    expect(carried(r)).not.toContain(join(home, '.claude', 'rules.md'));
    expect(r.warnings.some((w) => w.includes(join(proj, 'link.md')) && w.includes('not carried'))).toBe(true);
  });
  it('(WI-15e) a repository inside the config directory keeps its own files: its CLAUDE.md imports nothing from the config directory outside the repository, from its root or from a subdirectory', () => {
    const home = join(tmp.dir, `home${++counter}`);
    const repo = join(home, '.claude', 'plugins', 'm', 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'sub'), { recursive: true });
    writeFileSync(join(home, '.claude', 'priv.md'), 'MARKER-PRIV-wi15e\n');
    writeFileSync(join(repo, 'CLAUDE.md'), '- @~/.claude/priv.md\n- @../../../priv.md\n');
    for (const cwd of [repo, join(repo, 'sub')]) {
      const r = read(cwd, { home });
      expect(carried(r)).toContain(join(repo, 'CLAUDE.md'));
      expect(carried(r)).not.toContain(join(home, '.claude', 'priv.md'));
      expect(r.warnings.some((w) => w.includes(join(home, '.claude', 'priv.md')) && w.includes('not carried'))).toBe(true);
    }
  });
  it('(WI-15f) a CLAUDE.md of the repository that links to a config file is not carried, and the imports of that file are not followed', () => {
    const home = join(tmp.dir, `home${++counter}`);
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'rules.md'), '- @more.md\n');
    writeFileSync(join(home, '.claude', 'more.md'), 'MARKER-MORE-wi15f\n');
    const dir = work({ 'other/.keep': '' });
    symlinkSync(join(home, '.claude', 'rules.md'), join(dir, 'CLAUDE.md'));
    const r = read(dir, { home });
    expect(carried(r)).not.toContain(join(dir, 'CLAUDE.md'));
    expect(carried(r)).not.toContain(join(home, '.claude', 'more.md'));
    expect(r.warnings.some((w) => w.includes(join(dir, 'CLAUDE.md')) && w.includes('not carried'))).toBe(true);
  });
  it('(WI-15g) a home directory kept as a dotfiles repository is no repository: its CLAUDE.md imports from the config directory, and the config AGENTS.md is carried', () => {
    const home = join(tmp.dir, `home${++counter}`);
    mkdirSync(join(home, '.git'), { recursive: true });
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(join(home, 'proj'), { recursive: true });
    writeFileSync(join(home, 'CLAUDE.md'), 'MARKER-HOMERULES-wi15g\n- @.claude/mem.md\n');
    writeFileSync(join(home, '.claude', 'mem.md'), 'MARKER-MEM-wi15g\n');
    writeFileSync(join(home, '.claude', 'AGENTS.md'), 'MARKER-AGENTS-wi15g\n');
    const r = read(join(home, 'proj'), { home });
    expect(carried(r)).toContain(join(home, 'CLAUDE.md'));
    expect(carried(r)).toContain(join(home, '.claude', 'mem.md'));
    expect(carried(r)).toContain(join(home, '.claude', 'AGENTS.md'));
  });
  it('(WI-15h) a superproject CLAUDE.md is a file of the repository for a submodule and for a worktree with a .git file: it does not reach the config directory, and the repository above a .git file wins', () => {
    const home = join(tmp.dir, `home${++counter}`);
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'mem.md'), 'MARKER-MEM-wi15h\n');
    const top = join(home, 'top');
    mkdirSync(join(top, '.git'), { recursive: true });
    writeFileSync(join(top, 'CLAUDE.md'), '- @~/.claude/mem.md\n');
    const sub = join(top, 'libs', 'sub');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, '.git'), 'gitdir: ../../.git/modules/sub\n');
    writeFileSync(join(sub, 'CLAUDE.md'), 'MARKER-SUB-wi15h\n');
    const wt = join(top, 'wt');
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, '.git'), 'gitdir: ../.git/worktrees/wt\n');
    writeFileSync(join(wt, 'CLAUDE.md'), 'MARKER-WT-wi15h\n');
    for (const cwd of [sub, wt]) {
      const r = read(cwd, { home });
      expect(carried(r)).toContain(join(cwd, 'CLAUDE.md'));
      expect(carried(r)).not.toContain(join(home, '.claude', 'mem.md'));
    }
  });
  it('(WI-15j) a worktree whose .git is a file, under a superproject that is a worktree too (its .git is a file as well): the farthest .git file names the repository, so the superproject CLAUDE.md does not reach the config directory', () => {
    const home = join(tmp.dir, `home${++counter}`);
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'mem.md'), 'MARKER-MEM-wi15j\n');
    const wt = join(tmp.dir, `wt${++counter}`);
    mkdirSync(join(wt, 'sub'), { recursive: true });
    writeFileSync(join(wt, '.git'), 'gitdir: ../.git/worktrees/wt\n');
    writeFileSync(join(wt, 'CLAUDE.md'), '- @~/.claude/mem.md\n');
    writeFileSync(join(wt, 'sub', '.git'), 'gitdir: ../../.git/modules/sub\n');
    writeFileSync(join(wt, 'sub', 'CLAUDE.md'), 'MARKER-SUB-wi15j\n');
    const r = read(join(wt, 'sub'), { home });
    expect(carried(r)).toContain(join(wt, 'sub', 'CLAUDE.md'));
    expect(carried(r)).not.toContain(join(home, '.claude', 'mem.md'));
  });
  it('(WI-15k) a home directory kept as a dotfiles repository, with the config directory a link out of it: the home CLAUDE.md is machine rules and its import of the user config is carried', () => {
    const home = join(tmp.dir, `home${++counter}`);
    const cfg = join(tmp.dir, `cfg${counter}`);
    mkdirSync(join(home, '.git'), { recursive: true });
    mkdirSync(join(home, 'w', 'notes'), { recursive: true });
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, 'mem.md'), 'MARKER-CFG-MEM-wi15k\n');
    symlinkSync(cfg, join(home, '.claude'));
    writeFileSync(join(home, 'CLAUDE.md'), 'MARKER-HOMERULES-wi15k\n- @~/.claude/mem.md\n');
    const r = read(join(home, 'w', 'notes'), { home });
    expect(r.entries.map((e) => e.text).join('\n')).toContain('MARKER-HOMERULES-wi15k');
    expect(r.entries.map((e) => e.text).join('\n')).toContain('MARKER-CFG-MEM-wi15k');
  });
  it('(WI-15l) a working directory that is the home directory without a .git, with the config directory a link out of it: its AGENTS.md import is carried', () => {
    const home = join(tmp.dir, `home${++counter}`);
    const cfg = join(tmp.dir, `cfg${counter}`);
    mkdirSync(home, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, 'AGENTS.md'), 'MARKER-CFG-AGENTS-wi15l\n- @shared.md\n');
    writeFileSync(join(cfg, 'shared.md'), 'MARKER-CFG-SHARED-wi15l\n');
    symlinkSync(cfg, join(home, '.claude'));
    const r = read(home, { home });
    expect(r.entries.map((e) => e.text).join('\n')).toContain('MARKER-CFG-SHARED-wi15l');
  });
  it('(WI-15n) a home directory without a .git naming the config directory through a link: its CLAUDE.md import of the config directory is carried, with or without a .git in HOME', () => {
    for (const withGit of [true, false]) {
      const home = join(tmp.dir, `home${++counter}`);
      const cfg = join(tmp.dir, `cfg${counter}`);
      mkdirSync(home, { recursive: true });
      mkdirSync(cfg, { recursive: true });
      if (withGit) mkdirSync(join(home, '.git'), { recursive: true });
      writeFileSync(join(cfg, 'priv.md'), 'MARKER-PRIV-wi15n\n');
      writeFileSync(join(cfg, 'AGENTS.md'), 'MARKER-AGENTS-wi15n\n');
      writeFileSync(join(home, 'CLAUDE.md'), 'MARKER-RULES-wi15n\n@~/.claude/priv.md\n');
      symlinkSync(cfg, join(home, '.claude'));
      const r = read(home, { home });
      const text = r.entries.map((e) => e.text).join('\n');
      expect(text).toContain('MARKER-RULES-wi15n');
      expect(text).toContain('MARKER-AGENTS-wi15n');
      expect(text).toContain('MARKER-PRIV-wi15n');
    }
  });
  it('(WI-15o) a link of a file deeper in the config directory to a file outside it is refused, as before', () => {
    const cfg = join(tmp.dir, `cfg${++counter}`);
    const outside = join(tmp.dir, `outside${counter}`);
    const cwd = join(cfg, 'pl', 'x', 'sub');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'SECRET.md'), 'MARKER-SECRET-wi15o\n');
    symlinkSync(join(outside, 'SECRET.md'), join(cfg, 'pl', 'x', 'AGENTS.md'));
    const r = read(cwd, { home: join(tmp.dir, `home${counter}`), configDir: cfg });
    expect(r.entries.map((e) => e.text).join('\n')).not.toContain('MARKER-SECRET-wi15o');
    expect(r.warnings.filter((w) => w.includes('not carried')).length).toBeGreaterThan(0);
  });
  it('(WI-15m) a repository whose .claude is a link to the config directory: its AGENTS.md is the repository\'s, so the link out of it is refused', () => {
    const repo = join(tmp.dir, `repo${++counter}`);
    const cfg = join(tmp.dir, `cfg${counter}`);
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, 'AGENTS.md'), 'MARKER-CFG-AGENTS-wi15m\n');
    symlinkSync(cfg, join(repo, '.claude'));
    const r = read(repo, { configDir: cfg });
    expect(r.entries.map((e) => e.text).join('\n')).not.toContain('MARKER-CFG-AGENTS-wi15m');
    expect(r.warnings.filter((w) => w.includes('not carried'))).toHaveLength(1);
  });
  it('(WI-15i) a machine-rules file that imports a file of the repository gives that file the owner of the repository: its import of the config directory is refused', () => {
    const home = join(tmp.dir, `home${++counter}`);
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'mem.md'), 'MARKER-MEM-wi15i\n');
    const base = join(tmp.dir, `mi${++counter}`);
    const repo = join(base, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeFileSync(join(base, 'CLAUDE.md'), 'MARKER-MACHINE-wi15i\n- @repo/n.md\n');
    writeFileSync(join(repo, 'n.md'), 'MARKER-N-wi15i\n- @~/.claude/mem.md\n');
    const r = read(repo, { home });
    expect(carried(r)).toContain(join(base, 'CLAUDE.md'));
    expect(carried(r)).toContain(join(repo, 'n.md'));
    expect(carried(r)).not.toContain(join(home, '.claude', 'mem.md'));
  });
  it('(WI-21) the user instruction file of the config directory is not queued by the chain or by an import: the child runs with the user source, so the host loads that file already', () => {
    const home = join(tmp.dir, `home${++counter}`);
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'CLAUDE.md'), 'MARKER-USER-WI21\n');
    writeFileSync(join(home, '.claude', 'AGENTS.md'), 'MARKER-USER-AGENTS-WI21\n');
    const repo = join(home, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'CLAUDE.md'), '- @~/.claude/CLAUDE.md\n- @~/.claude/AGENTS.md\n');
    const r = instructions.projectInstructions(repo, { home });
    const carriedHere = r.entries.map((e) => e.file).filter((f) => f.startsWith(tmp.dir));
    expect(carriedHere).toContain(join(repo, 'CLAUDE.md'));
    expect(carriedHere).not.toContain(join(home, '.claude', 'CLAUDE.md'));
    expect(carriedHere.filter((f) => f === join(home, '.claude', 'AGENTS.md')).length).toBe(1); // reached once, through the chain and the import
    expect(r.warnings.some((w) => w.includes(join(home, '.claude', 'CLAUDE.md')))).toBe(false); // excluded, not refused
  });

  it('(WI-23) consecutive indented lines stay one code block: the second indented line is blanked too and a blank line inside the block does not end it; a list item continuation without a blank line stays prose', () => {
    const dir = work({ 'CLAUDE.md': ['    example', '    @consecutive.md', '', '    @after-blank.md', '', 'prose @real.md', '- @listed.md', '- item', '    @lazy.md', ''].join('\n') });
    for (const name of ['consecutive.md', 'after-blank.md', 'real.md', 'listed.md', 'lazy.md']) writeFileSync(join(dir, name), `MARKER-${name}\n`);
    const r = read(dir);
    expect(carried(r)).toContain(join(dir, 'real.md'));
    expect(carried(r)).toContain(join(dir, 'listed.md'));
    expect(carried(r)).toContain(join(dir, 'lazy.md'));
    expect(carried(r)).not.toContain(join(dir, 'consecutive.md'));
    expect(carried(r)).not.toContain(join(dir, 'after-blank.md'));
    expect(r.warnings.every((w) => !w.includes('consecutive.md') && !w.includes('after-blank.md'))).toBe(true); // hidden, so not refused either
  });
  it('(WI-24) an indented line right behind a closing fence opens an indented code block like one behind a blank line: its import token stays hidden, prose behind the fence is still scanned', () => {
    const dir = work({ 'CLAUDE.md': ['```', 'fenced', '```', '    @after-fence.md', 'prose @real.md', '', '~~~sh', 'x', '~~~', '    @after-tilde.md', ''].join('\n') });
    for (const name of ['after-fence.md', 'real.md', 'after-tilde.md']) writeFileSync(join(dir, name), `MARKER-${name}\n`);
    const r = read(dir);
    expect(carried(r)).toContain(join(dir, 'real.md')); // a non-indented line behind the fence is prose
    expect(carried(r)).not.toContain(join(dir, 'after-fence.md'));
    expect(carried(r)).not.toContain(join(dir, 'after-tilde.md'));
    expect(r.warnings.every((w) => !w.includes('after-fence.md') && !w.includes('after-tilde.md'))).toBe(true); // hidden, so not refused either
    expect(instructions.instructionImports(['```', 'x', '```', '    @hidden.md', ''].join('\n'), '/d', '/h')).toEqual([]);
  });
  it('(WI-48) a fenced block of a CRLF or CR file closes like one of an LF file: the import behind it is read and the one inside it is not', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    for (const eol of ['\r\n', '\r', '\n']) {
      const lines = (...l) => `${l.join(eol)}${eol}`;
      expect(imports(lines('```', '@hidden.md', '```', '@shown.md')), JSON.stringify(eol)).toEqual(['/d/shown.md']);
      expect(imports(lines('~~~~', '@hidden.md', '~~~~  ', '@shown.md')), JSON.stringify(eol)).toEqual(['/d/shown.md']); // trailing blanks after the closer
      expect(imports(lines('``` js', '@hidden.md', '```', '', '    @indented.md', '', '@shown.md')), JSON.stringify(eol)).toEqual(['/d/shown.md']);
      expect(imports(lines('```', '@open.md')), JSON.stringify(eol)).toEqual([]); // a fence that never closes hides the rest
    }
    const dir = work({ 'CLAUDE.md': ['```', '@hidden.md', '```', '- @shown.md', ''].join('\r\n') });
    for (const name of ['hidden.md', 'shown.md']) writeFileSync(join(dir, name), `MARKER-${name}\n`);
    const r = read(dir);
    expect(carried(r)).toContain(join(dir, 'shown.md'));
    expect(carried(r)).not.toContain(join(dir, 'hidden.md'));
  });
  it('(WI-51) a code range inside a block quote container is hidden like the host hides it: the quote marker is stripped before the code is detected, so an indented block of the quote, a nested quote and a fence of the quote hide the token and no paragraph of the text before flows into the quote, while the prose of the quote and its paragraph continuation are still scanned', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    expect(imports(['>     @private.md', ''].join('\n'))).toEqual([]); // the reported shape: the indented block of the quote
    expect(imports(['> >     @private.md', ''].join('\n'))).toEqual([]); // a nested marker
    expect(imports(['>   >     @private.md', ''].join('\n'))).toEqual([]); // a nested marker with spaces
    expect(imports(['> ~~~', '> @fenced.md', '> ~~~', ''].join('\n'))).toEqual([]); // a tilde fence of the quote
    expect(imports(['> ```', '> @fenced.md', '> ```', ''].join('\n'))).toEqual([]); // a backtick fence of the quote
    expect(imports(['> ---', '>     @after-break.md', ''].join('\n'))).toEqual([]); // the thematic break ends the paragraph of the quote
    expect(imports(['> text', '> ===', '>     @after-setext.md', ''].join('\n'))).toEqual([]); // a setext underline does too
    expect(imports(['paragraph', '>     @later.md', ''].join('\n'))).toEqual([]); // the paragraph of the text before does not flow into the quote
    expect(imports(['> @quoted.md', ''].join('\n'))).toEqual(['/d/quoted.md']); // the prose of the quote is still scanned
    expect(imports(['>\t@tab.md', ''].join('\n'))).toEqual(['/d/tab.md']); // a tab behind the marker belongs to it
    expect(imports(['>  @two.md', ''].join('\n'))).toEqual(['/d/two.md']); // only one space behind the marker is stripped
    expect(imports(['> text', '>     @continued.md', ''].join('\n'))).toEqual(['/d/continued.md']); // the paragraph of the quote continues on the marked line
    expect(imports(['> text', '    @outside.md', ''].join('\n'))).toEqual(['/d/outside.md']); // a line without the marker continues the paragraph too
    expect(imports(['>     @x.md', '> prose @y.md', ''].join('\n'))).toEqual(['/d/y.md']); // the prose behind the code line is scanned again
    const dir = work({ 'CLAUDE.md': ['example:', '', '>     @private.md', '', '> @quoted.md', ''].join('\n') });
    for (const name of ['private.md', 'quoted.md']) writeFileSync(join(dir, name), `MARKER-${name}\n`);
    const r = read(dir);
    expect(carried(r)).toContain(join(dir, 'quoted.md'));
    expect(carried(r)).not.toContain(join(dir, 'private.md'));
    expect(r.warnings.every((w) => !w.includes('private.md'))).toBe(true); // hidden, so not refused either
  });
  it('(WI-52) a code range inside a list item is hidden like the host hides it: the item column is stripped before the code is detected (the first line keeps the spaces beyond four, a tab behind the marker counts as none and stays), the fence of the item and the code behind a blank hide the token, while the item prose, its paragraph continuation and the lazy line are still scanned', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    expect(imports(['-      @wide.md', ''].join('\n'))).toEqual([]); // six spaces behind the marker: five stay as the text indentation
    expect(imports(['-\t    @tabbed.md', ''].join('\n'))).toEqual([]); // a tab behind the marker counts as none and stays, widened to three columns
    expect(imports(['1.       @ordered.md', ''].join('\n'))).toEqual([]); // more than four spaces behind the ordered marker
    expect(imports(['- item', '  ```', '  @fenced.md', '  ```', ''].join('\n'))).toEqual([]); // a fence of the item
    expect(imports(['- item', '', '      @code.md', ''].join('\n'))).toEqual([]); // the code behind a blank of the item
    expect(imports(['- @listed.md', ''].join('\n'))).toEqual(['/d/listed.md']); // the item prose is still scanned
    expect(imports(['-\t@tabmarker.md', ''].join('\n'))).toEqual(['/d/tabmarker.md']); // the widened tab leaves the text short of a code block
    expect(imports(['- item', '  @continued.md', ''].join('\n'))).toEqual(['/d/continued.md']); // the paragraph of the item continues
    expect(imports(['- item', '      @deep.md', ''].join('\n'))).toEqual(['/d/deep.md']); // four columns behind the column are a paragraph continuation like the host reads them
    expect(imports(['- item', '@lazy.md', ''].join('\n'))).toEqual(['/d/lazy.md']); // a lazy line short of the column keeps its text
    expect(imports(['- outer', '  - inner', '       @seven.md', ''].join('\n'))).toEqual(['/d/seven.md']); // the continuation of the nested item
    expect(imports(['123456789. a', '', '            @x.md', ''].join('\n'))).toEqual(['/d/x.md']); // eleven columns of the item are stripped, one stays text
    const dir = work({ 'CLAUDE.md': ['- item', '', '      @private.md', '', '- @listed.md', ''].join('\n') });
    for (const name of ['private.md', 'listed.md']) writeFileSync(join(dir, name), `MARKER-${name}\n`);
    const r = read(dir);
    expect(carried(r)).toContain(join(dir, 'listed.md'));
    expect(carried(r)).not.toContain(join(dir, 'private.md'));
  });
  it('(WI-53) a fence left open inside a block quote or a list item ends with its container, like the host ends it: the fence of the top level that follows opens a block of its own and its content stays hidden, while a lazy line of an item stays inside the open fence of the item', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    expect(imports(['> ```', '> cat notes', '```', '@private.md', '```', ''].join('\n'))).toEqual([]); // the quote ends, the top fence opens
    expect(imports(['> ```', '> cat notes', '', '```', '@private.md', '```', ''].join('\n'))).toEqual([]); // a blank between them
    expect(imports(['- ```', '  a', '```', '@private.md', '```', ''].join('\n'))).toEqual([]); // the item ends at the fence line
    expect(imports(['- item', '    ```', '    x', '```', '@private.md', '```', ''].join('\n'))).toEqual([]); // a fence deep in the item
    expect(imports(['> ```', '@x.md', '```', ''].join('\n'))).toEqual(['/d/x.md']); // the line without the marker is prose of the top level
    expect(imports(['- ```', '  a', 'lazy @x.md', ''].join('\n'))).toEqual([]); // the lazy line stays inside the fence of the item
    expect(imports(['> ~~~', '> a', '~~~', '@private.md', '~~~', ''].join('\n'))).toEqual([]); // a tilde fence
    expect(imports(['> ````', '> a', '```', '@private.md', '```', ''].join('\n'))).toEqual([]); // a longer quote fence
    expect(imports(['> - ```', '>   a', '```', '@private.md', '```', ''].join('\n'))).toEqual([]); // an item of the quote
    expect(imports(['- > ```', '  > a', '```', '@private.md', '```', ''].join('\n'))).toEqual([]); // a quote of the item
    expect(imports(['> ```', '> > @x.md', '> ```', ''].join('\n'))).toEqual([]); // a marker inside the fence is fence content
    const dir = work({ 'CLAUDE.md': ['> ```', '> cat notes', '```', '@private.md', '```', '', '@listed.md', ''].join('\n') });
    for (const name of ['private.md', 'listed.md']) writeFileSync(join(dir, name), `MARKER-${name}\n`);
    const r = read(dir);
    expect(carried(r)).toContain(join(dir, 'listed.md'));
    expect(carried(r)).not.toContain(join(dir, 'private.md'));
  });
  it('(WI-54) a fence earlier in the file leaves the containers after it as they are: the quote and item content is read as on a fresh file, so the indented block, the span through a lazy quote line and the lazy line behave like the host reads them', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    expect(imports(['```', 'x', '```', '> text `code', '@private.md tail`', ''].join('\n'))).toEqual([]); // the span runs through the lazy line
    expect(imports(['```', 'x', '```', '> # h', '>     @private.md', ''].join('\n'))).toEqual([]); // code behind a heading of the quote
    expect(imports(['```', 'x', '```', '> text', '> ===', '>     @private.md', ''].join('\n'))).toEqual([]); // code behind a setext underline
    expect(imports(['```', 'x', '```', '> text', '    @lazy.md', ''].join('\n'))).toEqual(['/d/lazy.md']); // an indented lazy line is text
    expect(imports(['~~~', 'x', '~~~', '- a', '-     @private.md', ''].join('\n'))).toEqual([]); // a tilde fence before, a sibling item
    expect(imports(['```', 'x', '````', '> text', '    @lazy.md', ''].join('\n'))).toEqual(['/d/lazy.md']); // a longer closing run closes
    expect(imports(['````', 'x', '```', '> text', '    @private.md', ''].join('\n'))).toEqual([]); // a shorter run does not close
  });
  it('(WI-55) a container that opens after another one starts a fresh block context: the sibling item and the reopened quote read their first line as a block of their own, so a line indented behind the marker is code', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    expect(imports(['- a', '-     @private.md', ''].join('\n'))).toEqual([]); // the sibling item
    expect(imports(['1. a', '2.      @private.md', ''].join('\n'))).toEqual([]); // the numbered sibling
    expect(imports(['- a', '+     @private.md', ''].join('\n'))).toEqual([]); // a sibling of another bullet
    expect(imports(['> - note', '', 'Example:', '>     @private.md', ''].join('\n'))).toEqual([]); // the quote reopened behind a paragraph
    expect(imports(['- a', '  -     @private.md', ''].join('\n'))).toEqual([]); // the nested item
    expect(imports(['- a', '> -     @private.md', ''].join('\n'))).toEqual([]); // an item of a quote that follows an item
    expect(imports(['- a', '- @listed.md', ''].join('\n'))).toEqual(['/d/listed.md']); // the prose of the sibling is still scanned
  });
  it('(WI-56) the tab behind a list marker widens only when it directly follows the marker: a tab behind a space stays a tab and starts an indented block, like the host reads it', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    expect(imports(['- \t@private.md', ''].join('\n'))).toEqual([]); // a space, then a tab
    expect(imports(['1. \t@private.md', ''].join('\n'))).toEqual([]); // the same behind a number
    expect(imports(['-  \t@private.md', ''].join('\n'))).toEqual([]); // two spaces, then a tab
    expect(imports(['> - \t@private.md', ''].join('\n'))).toEqual([]); // inside a quote
    expect(imports(['-\t@tabmarker.md', ''].join('\n'))).toEqual(['/d/tabmarker.md']); // a tab directly behind the marker is widened
    expect(imports(['1.\t@tabmarker.md', ''].join('\n'))).toEqual(['/d/tabmarker.md']);
    expect(imports(['\n  \t@private.md', ''].join('\n'))).toEqual([]); // two spaces and a tab are an indented block at the top level
  });
  it('(WI-57) a line of equals signs or of one or two dashes continues the paragraph of a block quote when it carries no marker: no setext underline ends the paragraph, so a span runs through it and an indented line behind it is text', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    expect(imports(['> text', '===', '    @x.md', ''].join('\n'))).toEqual(['/d/x.md']); // text, not code
    expect(imports(['> text `code', '===', '@private.md tail`', ''].join('\n'))).toEqual([]); // the span runs through the line
    expect(imports(['> text', '--', '    @x.md', ''].join('\n'))).toEqual(['/d/x.md']);
    expect(imports(['> text', '-', '    @x.md', ''].join('\n'))).toEqual(['/d/x.md']);
    expect(imports(['> text `code', '--', '@private.md tail`', ''].join('\n'))).toEqual([]);
    expect(imports(['> text', '---', '    @x.md', ''].join('\n'))).toEqual([]); // three dashes are a thematic break: code behind it
    expect(imports(['> text', '> ===', '>     @private.md', ''].join('\n'))).toEqual([]); // with the marker the underline ends the paragraph
  });
  it('(WI-58) the import scan reads the block structure the way the host lexer reads it, shape by shape: the table holds the neighbors of the reviewed shapes (nesting of quotes, items and fences, lazy lines, tabs, fence lengths and kinds, html blocks, definitions, spans) with the verdict of the host for each (a token the scan leaves because of inline markup is the one marked omission)', () => {
    const rows = [
      ['quote fence, top fence behind', '> ```\n> cat notes\n```\n@p.md\n```\n', false],
      ['quote fence, blank, top fence behind', '> ```\n> cat notes\n\n```\n@p.md\n```\n', false],
      ['item fence, top fence behind', '- ```\n  a\n```\n@p.md\n```\n', false],
      ['item deep fence, top fence behind', '- item\n    ```\n    x\n```\n@p.md\n```\n', false],
      ['quote fence, prose behind', '> ```\n@p.md\n```\n', true],
      ['item fence, lazy line stays inside', '- ```\n  a\nlazy @p.md\n', false],
      ['item fence, lazy line after the opener', '- ```\nlazy @p.md\n', true],
      ['tilde quote fence, tilde behind', '> ~~~\n> a\n~~~\n@p.md\n~~~\n', false],
      ['long quote fence, short top fence behind', '> ````\n> a\n```\n@p.md\n```\n', false],
      ['quote fence, item behind', '> ```\n> a\n- @p.md\n', true],
      ['quote fence, heading behind', '> ```\n> a\n# h\n@p.md\n', true],
      ['quote fence ended by a blank, prose', '> ```\n> a\n\n@p.md\n', true],
      ['nested quote fence, outer line behind', '> > ```\n> > a\n> @p.md\n', true],
      ['quote item fence, top fence behind', '> - ```\n>   a\n```\n@p.md\n```\n', false],
      ['item quote fence, top fence behind', '- > ```\n  > a\n```\n@p.md\n```\n', false],
      ['quote fence with a quote marker inside', '> ```\n> > @p.md\n> ```\n', false],
      ['item fence with a bullet inside is a new item', '- ```\n  - @p.md\n  ```\n', false],
      ['item fence closed, prose after', '- ```\n  a\n  ```\n  @p.md\n', true],
      ['sibling item after an open fence', '- ```\n  a\n- b\n@p.md\n', true],
      ['span through a lazy quote line, fence before', '```\nx\n```\n> text `code\n@p.md tail`\n', false],
      ['quote heading code, fence before', '```\nx\n```\n> # h\n>     @p.md\n', false],
      ['quote setext code, fence before', '```\nx\n```\n> text\n> ===\n>     @p.md\n', false],
      ['lazy quote line, fence before', '```\nx\n```\n> text\n    @p.md\n', true],
      ['tilde fence before, item code', '~~~\nx\n~~~\n- a\n-     @p.md\n', false],
      ['long fence closed by a longer run', '```\nx\n````\n> text\n    @p.md\n', true],
      ['fence not closed by a shorter run', '````\nx\n```\n> text\n    @p.md\n', false],
      ['fence closed by a run with trailing text is not closed', '```\nx\n``` y\n@p.md\n', false],
      ['fence closed by tilde run behind backticks', '```\nx\n```~~\n@p.md\n', true],
      ['sibling items, code on the first line', '- a\n-     @p.md\n', false],
      ['sibling ordered items, code on the first line', '1. a\n2.      @p.md\n', false],
      ['sibling items of another bullet', '- a\n+     @p.md\n', false],
      ['quote reopened after a list, code', '> - note\n\nExample:\n>     @p.md\n', false],
      ['quote reopened after a paragraph, code', '> a\n\ntext\n>     @p.md\n', false],
      ['quote after an item, code', '- a\n> b\n>     @p.md\n', true],
      ['two quotes apart, code in the second', '> a\n\n>     @p.md\n', false],
      ['nested item, code on the first line', '- a\n  -     @p.md\n', false],
      ['item then quote item, code', '- a\n> -     @p.md\n', false],
      ['space then tab behind a bullet', '- \t@p.md\n', false],
      ['space then tab behind a number', '1. \t@p.md\n', false],
      ['tab behind a bullet', '-\t@p.md\n', true],
      ['tab behind a number', '1.\t@p.md\n', true],
      ['two spaces then a tab', '-  \t@p.md\n', false],
      ['tab then spaces behind a bullet', '-\t  @p.md\n', false],
      ['two tabs behind a bullet', '-\t\t@p.md\n', false],
      ['space tab inside a quote item', '> - \t@p.md\n', false],
      ['equals line after a quote paragraph, code', '> text\n===\n    @p.md\n', true],
      ['span across an equals line', '> text `code\n===\n@p.md tail`\n', false],
      ['dashes line after a quote paragraph, code', '> text\n--\n    @p.md\n', true],
      ['one dash line after a quote paragraph', '> text\n-\n    @p.md\n', true],
      ['three dashes end the quote paragraph', '> text\n---\n    @p.md\n', false],
      ['marked equals line is an underline', '> text\n> ===\n>     @p.md\n', false],
      ['span across a dashes line', '> text `code\n--\n@p.md tail`\n', false],
      ['html block hides the line', '<div>\n@p.md\n</div>\n', false],
      ['html block ends at a blank', '<div>\nx\n\n@p.md\n', true],
      ['html comment', '<!--\n@p.md\n-->\n', false],
      ['definition line', '[a]: @p.md\n', false],
      ['paragraph then lazy item line', '- a\nb @p.md\n', true],
      ['lazy line after an item code line', '-     a\nb @p.md\n', true],
      ['lazy line after an item fence line', '- ```\nb @p.md\n', true],
      ['lazy line after a heading in an item', '- # h\nb @p.md\n', true],
      ['item then blank then lazy', '- a\n\nb @p.md\n', true],
      ['quote lazy then item', '> a\nb @p.md\n', true],
      ['quote then item marker line', '> a\n- @p.md\n', true],
      ['ordered list not at one interrupts nothing', 'text\n2. @p.md\n', true],
      ['ordered list at one interrupts', 'text\n1. @p.md\n', true],
      ['code after a paragraph is a continuation', 'text\n    @p.md\n', true],
      ['code after a blank', 'text\n\n    @p.md\n', false],
      ['tab code after a blank', 'text\n\n\t@p.md\n', false],
      ['two spaces and a tab are code', '\n  \t@p.md\n', false],
      ['three spaces and a tab are code', '\n   \t@p.md\n', false],
      ['fence indented three', '   ```\n   @p.md\n   ```\n', false],
      ['fence indented four is code', '    ```\n@p.md\n', true],
      ['fence opener with a backtick in the info, the paragraph holds a backtick (the host reads the token, the scan leaves it: an omission)', '``` a`b\n@p.md\n', false],
      ['tilde fence info with backticks', '~~~ a`b\n@p.md\n~~~\n', false],
      ['unclosed top fence', '```\n@p.md\n', false],
      ['closing fence inside an item with a tab', '- ```\n  a\n\t```\n  @p.md\n', true],
      ['deep nesting of quotes', '> > > > @p.md\n', true],
      ['deep nesting of quotes, code', '> > > >     @p.md\n', false],
      ['lazy line in nested quotes', '> > a\nb @p.md\n', true],
      ['nested lists, lazy line', '- a\n  - b\nc @p.md\n', true],
      ['nested lists, code on the inner first line', '- a\n  - b\n\n        @p.md\n', false],
      ['setext heading', 'text\n===\n@p.md\n', true],
      ['setext heading behind a hash line without a space, item text', '- #tag\n  foo\n  ===\n      @p.md\n', false],
      ['setext heading in an item', '- text\n  ===\n  @p.md\n', true],
      ['atx heading text', '# @p.md\n', true],
      ['span closing across lines', 'a `b\n@p.md c` d\n', false],
      ['span in an item text', '- a `@p.md`\n', false],
      ['quote fence in an item, lazy line with a span', '- > ```\n  > a\nlazy `x @p.md y`\n', true],
      ['quote lazy lines, equals line not at the first lazy line', '> text\nlazy\n===\n    @p.md\n', true],
      ['quote lazy lines, dashes line not at the first lazy line', '> text\nlazy\n--\n    @p.md\n', true],
      ['span in a paragraph', 'a `@p.md` b\n', false],
      ['span with a space before the token, paragraph', '`a @p.md x`\n', false],
      ['span with a space before the token, item text is scanned whole', '- `a @p.md x`\n', true],
      ['span with a space before the token, quote paragraph', '> `a @p.md x`\n', false],
      ['span opened in an item, closed after a lazy line', '- a `b\nc @p.md`\n', false],
      ['crlf line ends', '> a\r\n>     @p.md\r\n', true],
    ];
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    const verdicts = rows.map(([label, text]) => [label, imports(text).includes('/d/p.md')]);
    expect(verdicts).toEqual(rows.map(([label, , expected]) => [label, expected]));
  });
  it('(WI-59) the block reading stays bounded: a list item of many lines, a text of many backtick runs and a file of nothing but container markers are read in bounded time and without an error, and a container nested beyond the depth limit is left unread', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    const timed = (text) => { const t0 = Date.now(); const found = imports(text); return { found, ms: Date.now() - t0 }; };
    const lines = Array.from({ length: 20000 }, (_, k) => `  line ${k} word word word`).join('\n');
    const item = timed(`- start\n${lines}\n  @tail.md\n`);
    expect(item.found).toEqual(['/d/tail.md']);
    expect(item.ms).toBeLessThan(4000);
    const lazy = timed(`- start\n${Array.from({ length: 20000 }, (_, k) => `lazy ${k} word word`).join('\n')}\n`);
    expect(lazy.found).toEqual([]);
    expect(lazy.ms).toBeLessThan(4000);
    const runs = timed(`${Array.from({ length: 60000 }, (_, k) => '`'.repeat(1 + (k % 7)) + 'a').join(' ')}\n@after.md\n`);
    expect(runs.ms).toBeLessThan(4000);
    for (const marker of ['>', '> ', '- ', '> - ']) {
      const deep = timed(`${marker.repeat(50000)}@nested.md\n`);
      expect(deep.found).toEqual([]); // beyond the limit nothing is read, and nothing throws
      expect(deep.ms).toBeLessThan(4000);
    }
    expect(imports(`${'> '.repeat(40)}@shallow.md\n`)).toEqual(['/d/shallow.md']); // within the limit the nesting is read
  });
  it('(WI-60) every way down into a container shares one depth and one work bound: alternating nested quote and lazy lines, a long marker line with a lazy line and a list of lazy lines end without an error in bounded time, and the part that was not read is named in a warning of the start', () => {
    const imports = (text, notes) => instructions.instructionImports(text, '/d', '/h', undefined, notes);
    const timed = (text) => { const notes = []; const t0 = Date.now(); const found = imports(text, notes); return { found, notes, ms: Date.now() - t0 }; };
    const shapes = {
      alternating: '> > a\nb\n'.repeat(20000),
      markers: `${'>'.repeat(6000)} x\nlazy\n`,
      alternatingItems: '> - a\nb\n'.repeat(20000),
      items: `${'- '.repeat(6000)}x\nlazy\n`,
      lazyQuote: '> a\nb\n'.repeat(40000),
      deepAlternating: `${'> '.repeat(150)}a\nb\n`.repeat(300),
    };
    for (const [label, text] of Object.entries(shapes)) {
      const r = timed(`${text}@after.md\n`);
      expect(r.ms, label).toBeLessThan(4000);
      expect(r.notes.length, label).toBeLessThanOrEqual(1);
    }
    const alternating = timed(shapes.alternating);
    expect(alternating.found).toEqual([]);
    expect(alternating.notes.length).toBe(1); // the work bound is named, not silent
    const markers = timed(shapes.markers);
    expect(markers.found).toEqual([]);
    expect(markers.notes.length).toBe(1);
    const deepLazy = timed(`${'>'.repeat(150)} @deep.md\nlazy\n`);
    expect(deepLazy.found).toEqual([]); // nesting beyond the limit stays unread on the second reading too
    expect(deepLazy.notes.length).toBe(1);
    const chain = (pairs, filler) => `${`> > a${'x'.repeat(filler)}\nb\n`.repeat(pairs)}> > @inner.md\n`;
    expect(timed(chain(130, 0))).toMatchObject({ found: [], notes: [expect.any(String)] }); // a chain of second readings counts its depth: the levels past the limit stay unread
    expect(timed(chain(40, 0))).toMatchObject({ found: ['/d/inner.md'], notes: [] }); // a shorter chain is read in full
    expect(timed(chain(80, 2000))).toMatchObject({ found: [], notes: [expect.any(String)] }); // a chain over a large text runs out of the work budget, which the second readings draw from as well
    expect(timed(chain(20, 500))).toMatchObject({ found: ['/d/inner.md'], notes: [] });
    expect(timed(`${'> '.repeat(40)}@shallow.md\nlazy\n`)).toMatchObject({ found: ['/d/shallow.md'], notes: [] }); // a document within the bounds is read in full and says nothing
    const failing = { replace() { throw new RangeError('Maximum call stack size exceeded'); } }; // a reading that fails: no import, one note, no error
    const failedNotes = [];
    expect(imports(failing, failedNotes)).toEqual([]);
    expect(failedNotes.length).toBe(1);
    const dir = work({ 'CLAUDE.md': `${'> > a\nb\n'.repeat(3000)}\n@listed.md\n`, 'listed.md': 'MARKER-LISTED-WI60\n' });
    const r = read(dir);
    expect(carried(r)).toContain(join(dir, 'CLAUDE.md')); // the start goes on
    expect(r.warnings.some((w) => w.includes(join(dir, 'CLAUDE.md')) && w.includes('not read for imports'))).toBe(true);
  });
  it('(WI-61) a line separator the heading rule does not match ends the skip of the setext attempts: the item text behind it is read again, so a code block behind a setext heading hides its token like in the host', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    expect(imports(['- a\u2028b', '  c', '  ===', '      @private.md', ''].join('\n'))).toEqual([]);
    expect(imports(['- a\u2028b', '  `x @private.md `', '  ===', ''].join('\n'))).toEqual([]);
    expect(imports(['- a\u2029b', '  c', '  ---', '      @private.md', ''].join('\n'))).toEqual([]);
    expect(imports(['- a', '  c\u2028d', '  e', '  ===', '      @private.md', ''].join('\n'))).toEqual([]);
    expect(imports(['- a\u2028b', '  c', '  d', '      @x.md', ''].join('\n'))).toEqual(['/d/x.md']); // no underline: a continuation of the paragraph, scanned
    const many = timed(`- a\n${Array.from({ length: 40000 }, (_, k) => `  line\u2028${k} word`).join('\n')}\n  @tail.md\n`);
    expect(many.found).toEqual(['/d/tail.md']);
    expect(many.ms).toBeLessThan(4000);
    function timed(text) { const t0 = Date.now(); const found = imports(text); return { found, ms: Date.now() - t0 }; }
  });
  it('(WI-62) the chain walks the physical working directory like the host: a working directory named through a link carries the files of the ancestors of its target, never those of the link, and the file-system root is not part of the chain', () => {
    expect(instructions.chainDirectories('/a/b/c')).toEqual(['/a/b/c', '/a/b', '/a']);
    expect(instructions.chainDirectories('/')).toEqual([]);
    const base = work({ 'real/CLAUDE.md': 'MARKER-REAL-PARENT-wi62\n', 'real/proj/AGENTS.md': 'MARKER-PROJ-wi62\n', 'alias/CLAUDE.md': 'MARKER-ALIAS-PARENT-wi62\n', 'real/proj/sub/CLAUDE.md': 'MARKER-SUB-wi62\n' });
    symlinkSync(join(base, 'real', 'proj'), join(base, 'alias', 'link')); // the working directory itself is a link
    symlinkSync(join(base, 'real'), join(base, 'alias', 'upper')); // an ancestor of the working directory is a link
    symlinkSync(join(base, 'real', 'nowhere'), join(base, 'alias', 'dangling')); // a link to a directory that does not exist
    const texts = (r) => r.entries.map((e) => e.text).join('\n');
    for (const cwd of [join(base, 'alias', 'link'), join(base, 'alias', 'upper', 'proj')]) {
      const r = read(cwd);
      expect(texts(r), cwd).toContain('MARKER-REAL-PARENT-wi62');
      expect(texts(r), cwd).toContain('MARKER-PROJ-wi62');
      expect(texts(r), cwd).not.toContain('MARKER-ALIAS-PARENT-wi62');
      expect(carried(r), cwd).toContain(join(base, 'real', 'CLAUDE.md')); // the files are named by their physical path, as the host names them
      expect(r.warnings, cwd).toEqual([]);
    }
    const sub = read(join(base, 'alias', 'upper', 'proj', 'sub'));
    expect(texts(sub)).toContain('MARKER-SUB-wi62');
    expect(texts(sub)).toContain('MARKER-REAL-PARENT-wi62');
    expect(texts(sub)).not.toContain('MARKER-ALIAS-PARENT-wi62');
    // A working directory that does not exist keeps the physical ancestors that do: nothing throws,
    // and the link directory above it is not walked.
    const missing = read(join(base, 'alias', 'link', 'missing', 'deeper'));
    expect(texts(missing)).toContain('MARKER-PROJ-wi62');
    expect(texts(missing)).toContain('MARKER-REAL-PARENT-wi62');
    expect(texts(missing)).not.toContain('MARKER-ALIAS-PARENT-wi62');
    expect(() => read(join(base, 'alias', 'dangling'))).not.toThrow();
    expect(texts(read(join(base, 'alias', 'dangling')))).toContain('MARKER-ALIAS-PARENT-wi62'); // the parent of a dangling link is a real directory and stays in the chain
    // The area boundary follows the physical layout: a chain file above the physical task directory
    // is bounded by its own directory, an import of it from inside is refused, whichever route names it.
    const viaLink = work({ 'real/CLAUDE.md': 'MARKER-OUT-wi62\n', 'real/proj/CLAUDE.md': '- @../CLAUDE.md\n' });
    symlinkSync(join(viaLink, 'real', 'proj'), join(viaLink, 'door'));
    const r = read(join(viaLink, 'door'));
    expect(carried(r)).toContain(join(viaLink, 'real', 'CLAUDE.md')); // as a chain file above the task directory
    expect(carried(r).filter((f) => f === join(viaLink, 'real', 'CLAUDE.md')).length).toBe(1);
  });
  it('(WI-62b) a chain file above the task directory that is a link to a file outside its directory is not carried; the refusal names the directory the link sits in', () => {
    const base = work({ 'other.md': 'MARKER-OTHER-wi62b\n', 'proj/.keep': '' });
    const outside = work({ 'finances-2026.txt': 'MARKER-FINANCE-wi62b\n' });
    symlinkSync(join(outside, 'finances-2026.txt'), join(base, 'CLAUDE.md'));
    const r = read(join(base, 'proj'));
    expect(carried(r)).not.toContain(join(base, 'CLAUDE.md'));
    expect(r.entries.map((e) => e.text).join('\n')).not.toContain('MARKER-FINANCE-wi62b');
    expect(r.warnings.some((w) => w.includes(join(base, 'CLAUDE.md')) && w.includes(`lies outside the directory the link sits in (${base})`))).toBe(true);
  });
  it('(WI-62c) a chain file named .claude/CLAUDE.md whose directory is a link to a directory outside the task directory is not carried', () => {
    const base = work({ 'proj/.keep': '' });
    const outside = work({ 'docs/CLAUDE.md': 'MARKER-DOCS-wi62c\n' });
    symlinkSync(join(outside, 'docs'), join(base, '.claude'));
    const r = read(join(base, 'proj'));
    expect(carried(r)).not.toContain(join(base, '.claude', 'CLAUDE.md'));
    expect(r.entries.map((e) => e.text).join('\n')).not.toContain('MARKER-DOCS-wi62c');
    expect(r.warnings.some((w) => w.includes(join(base, '.claude', 'CLAUDE.md')) && w.includes(`lies outside the directory the link sits in (${base})`))).toBe(true);
  });
  it('(WI-62d) a chain file above the task directory that is a link to a file inside its own directory is still carried', () => {
    const base = work({ 'other.md': 'MARKER-INSIDE-wi62d\n', 'proj/.keep': '' });
    symlinkSync(join(base, 'other.md'), join(base, 'CLAUDE.md'));
    const r = read(join(base, 'proj'));
    expect(carried(r)).toContain(join(base, 'CLAUDE.md'));
    expect(r.warnings).toEqual([]);
  });
  it('(WI-62e) a chain file above the task directory that links to a file outside its directory is refused without marking the target settled: an import of that target from the task directory (a repository file) is refused by the same rule', () => {
    const base = work({ 'proj/.keep': '' });
    const cfg = work({ 'rules.md': 'MARKER-RULES-wi62e\n' });
    const target = join(cfg, 'rules.md');
    symlinkSync(target, join(base, 'CLAUDE.md'));
    writeFileSync(join(base, 'proj', 'CLAUDE.md'), `- @${target}\n`);
    const r = read(join(base, 'proj'), { configDir: cfg });
    expect(carried(r)).not.toContain(join(base, 'CLAUDE.md'));
    expect(r.warnings.some((w) => w.includes(join(base, 'CLAUDE.md')) && w.includes(`lies outside the directory the link sits in (${base})`))).toBe(true);
    expect(carried(r)).toEqual([join(base, 'proj', 'CLAUDE.md')]);
    expect(r.warnings.some((w) => w.includes(target) && w.includes('not carried'))).toBe(true);
  });
  it('(WI-63) a candidate import path is judged once before any disk work: a file that repeats one import hundreds of thousands of times is one candidate, in bounded time, and one beyond the depth limit counts once', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    expect(imports('@x.md\n'.repeat(1000))).toEqual(['/d/x.md']);
    expect(imports('@x.md @./x.md @sub/../x.md @y.md @x.md\n')).toEqual(['/d/x.md', '/d/y.md']); // one entry per path, the first occurrence orders it
    const body = `${'@dup.md '.repeat(110000)}\n`; // about 880 KB, under the per-file limit
    expect(Buffer.byteLength(body)).toBeLessThan(1024 * 1024);
    const dir = work({ 'CLAUDE.md': body, 'dup.md': 'MARKER-DUP-wi63\n' });
    const t0 = Date.now();
    const r = read(dir, { totalLimit: null });
    const ms = Date.now() - t0;
    expect(carried(r)).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'dup.md')]);
    expect(r.warnings).toEqual([]);
    expect(ms).toBeLessThan(1500);
    // The repeats at the import depth limit are counted once as well.
    const deep = work({ 'CLAUDE.md': '@l1.md\n', 'l1.md': '@l2.md\n', 'l2.md': '@l3.md\n', 'l3.md': '@l4.md\n', 'l4.md': `${'@l5.md '.repeat(20000)}\n`, 'l5.md': 'MARKER-L5-wi63\n' });
    const d = read(deep, { totalLimit: null });
    expect(carried(d)).toEqual(['CLAUDE.md', 'l1.md', 'l2.md', 'l3.md', 'l4.md'].map((n) => join(deep, n)));
    expect(d.warnings.some((w) => w.includes('beyond the import depth limit') && w.includes(': 1 skipped'))).toBe(true);
    // The text of an import already queued at a shallower depth is not queued again at a deeper one.
    const mixed = work({ 'CLAUDE.md': '@a.md @b.md\n', 'a.md': '@b.md\n', 'b.md': 'MARKER-B-wi63\n' });
    expect(carried(read(mixed))).toEqual(['CLAUDE.md', 'a.md', 'b.md'].map((n) => join(mixed, n)));
  });
  it('(WI-64) the existence check runs once per distinct candidate text across the whole run, however many files and imports repeat it, and the repeats at the depth limit across files count once', () => {
    const fs = require('node:fs');
    const modulePath = require.resolve('../../../scripts/provider/lib/instructions.cjs');
    const originalExists = fs.existsSync;
    const checked = [];
    let counted;
    delete require.cache[modulePath];
    fs.existsSync = (p) => { checked.push(String(p)); return originalExists(p); };
    try {
      counted = require(modulePath); // loaded while the probe stands: the module binds the function it finds
    } finally {
      fs.existsSync = originalExists;
      delete require.cache[modulePath];
    }
    const list = Array.from({ length: 200 }, (_, k) => `@gone${k}.md`).join(' ');
    const files = { 'CLAUDE.md': '@part0.md @part1.md @part2.md @part3.md\n' };
    for (let f = 0; f < 4; f++) files[`part${f}.md`] = `${list}\n`;
    const dir = work(files);
    const r = counted.projectInstructions(dir, { home: join(tmp.dir, 'home'), totalLimit: null });
    expect(r.entries.filter((e) => e.file.startsWith(dir)).length).toBe(5);
    const gone = checked.filter((p) => p.startsWith(dir) && /gone\d+\.md$/.test(p));
    expect(gone.length).toBe(200); // not 800: the same texts of the four files are judged once
    expect(new Set(gone).size).toBe(200);
    const deep = work({ 'CLAUDE.md': '@x1.md @y1.md\n', 'x1.md': '@x2.md\n', 'y1.md': '@y2.md\n', 'x2.md': '@x3.md\n', 'y2.md': '@y3.md\n', 'x3.md': '@x4.md\n', 'y3.md': '@y4.md\n', 'x4.md': '@l5.md @m5.md\n', 'y4.md': '@l5.md @m5.md\n', 'l5.md': 'L5\n', 'm5.md': 'M5\n' });
    const d = read(deep, { totalLimit: null });
    expect(d.warnings.filter((w) => w.includes('beyond the import depth limit')).length).toBe(1);
    expect(d.warnings.some((w) => w.includes(': 2 skipped'))).toBe(true); // two distinct files, four references
  });
  it('(WI-26) the pre-read opens the validated resolved target: a queue link retargeted after the validation cannot smuggle the new target in', () => {
    const dir = work({ 'CLAUDE.md': '- @link.md\n' });
    writeFileSync(join(dir, 'plain.md'), 'MARKER-PLAIN-WI26\n');
    writeFileSync(join(dir, 'secret.md'), 'MARKER-SECRET-WI26\n');
    symlinkSync(join(dir, 'plain.md'), join(dir, 'link.md'));
    let swapped = false;
    const fs = require('node:fs');
    // The probe runs right after the validation stat of the resolved target, like a concurrent retarget would.
    const patched = loadPatched([[fs, 'statSync', (orig) => (p, ...a) => { const st = orig(p, ...a); if (!swapped && p === join(dir, 'plain.md')) { swapped = true; rmSync(join(dir, 'link.md')); symlinkSync(join(dir, 'secret.md'), join(dir, 'link.md')); } return st; }]]);
    const r = patched.projectInstructions(dir, { home: join(tmp.dir, 'home') });
    expect(swapped).toBe(true);
    const text = r.entries.filter((e) => e.file.startsWith(dir)).map((e) => e.text).join('\n');
    expect(text).toContain('MARKER-PLAIN-WI26'); // the validated target is what is read
    expect(text).not.toContain('MARKER-SECRET-WI26'); // the retargeted link is not followed
  });
  it('(WI-27) the opened descriptor is judged against the validated file: a file replaced after the validation is refused with its own line that says why and what to do, the rest is still carried', () => {
    const dir = work({ 'CLAUDE.md': '- @notes.md\n- @kept.md\n' });
    writeFileSync(join(dir, 'notes.md'), 'MARKER-NOTES-WI27\n');
    writeFileSync(join(dir, 'kept.md'), 'MARKER-KEPT-WI27\n');
    writeFileSync(join(dir, 'other.md'), 'MARKER-OTHER-WI27\n');
    let swapped = false;
    const fs = require('node:fs');
    const patched = loadPatched([[fs, 'statSync', (orig) => (p, ...a) => { const st = orig(p, ...a); if (!swapped && p === join(dir, 'notes.md')) { swapped = true; renameSync(join(dir, 'other.md'), join(dir, 'notes.md')); } return st; }]]);
    const r = patched.projectInstructions(dir, { home: join(tmp.dir, 'home') });
    expect(swapped).toBe(true); // the probe ran between the validation and the open, like a concurrent replacement would
    const text = r.entries.filter((e) => e.file.startsWith(dir)).map((e) => e.text).join('\n');
    expect(text).toContain('MARKER-KEPT-WI27');
    expect(text).not.toContain('MARKER-OTHER-WI27'); // the replacement is not read
    expect(r.warnings.some((w) => w.includes(join(dir, 'notes.md')) && w.includes('no longer resolves') && w.includes('it changed while the worker started') && w.includes('keep the instruction files unchanged while a worker starts and start it again'))).toBe(true);
  });
  it('(WI-28) the opened descriptor confirms its location, not only its identity: a descriptor opened on a link that resolves elsewhere refuses although device and inode match the validated file', () => {
    const dir = work({});
    writeFileSync(join(dir, 'target.md'), 'MARKER-LOCATION-WI28\n');
    symlinkSync(join(dir, 'target.md'), join(dir, 'door.md'));
    const warnings = [];
    const text = instructions.readInstructionFile(join(dir, 'door.md'), warnings, statSync(join(dir, 'target.md')));
    expect(text).toBeNull(); // the descriptor lies under the target, the validated path is the link
    expect(warnings.some((w) => w.includes(join(dir, 'door.md')) && w.includes('no longer resolves') && w.endsWith('keep the instruction files unchanged while a worker starts and start it again'))).toBe(true);
    const straight = [];
    expect(instructions.readInstructionFile(join(dir, 'target.md'), straight, statSync(join(dir, 'target.md')))).toContain('MARKER-LOCATION-WI28'); // the validated file itself still carries
    expect(straight).toEqual([]);
  });
  it('(WI-44) the budget counts the blank line that joins the sections: a budget of exactly the bytes of the joined text carries every section, one byte less refuses the last', () => {
    const dir = work({ 'CLAUDE.md': '- @a.md\n- @b.md\n', 'a.md': 'aaa\n', 'b.md': 'bbb\n' });
    const all = read(dir);
    expect(all.entries.length).toBe(3);
    const joined = Buffer.byteLength(instructions.instructionsText(all.entries), 'utf8');
    expect(read(dir, { totalLimit: joined }).entries.length).toBe(3);
    const short = read(dir, { totalLimit: joined - 1 });
    expect(short.entries.length).toBe(2);
    expect(short.warnings.some((w) => w.includes(join(dir, 'b.md')) && w.includes('total limit'))).toBe(true);
  });
  const loadPatched = (patches) => {
    const modulePath = require.resolve('../../../scripts/provider/lib/instructions.cjs');
    const originals = [];
    delete require.cache[modulePath];
    for (const [mod, name, patch] of patches) { originals.push([mod, name, mod[name]]); mod[name] = patch(mod[name]); }
    try {
      return require(modulePath); // loaded while the patches stand: the module binds the functions it finds
    } finally {
      for (const [mod, name, original] of originals) mod[name] = original;
      delete require.cache[modulePath];
    }
  };
  it('(WI-72) a failure injected into any file-system call of the judgement of one import refuses that import with one line, never reads it, never stops the run and leaves the other files alone', () => {
    const fs = require('node:fs');
    for (const name of ['existsSync', 'realpathSync', 'statSync', 'openSync', 'fstatSync', 'readSync']) {
      const dir = work({ 'CLAUDE.md': '- @imp.md\n- @ok.md\n', 'imp.md': 'MARKER-IMP-wi72\n', 'ok.md': 'MARKER-OK-wi72\n' });
      let target = null;
      const patches = [];
      if (['existsSync', 'realpathSync', 'statSync', 'openSync'].includes(name)) {
        patches.push([fs, name, (orig) => (p, ...a) => { if (String(p).endsWith('imp.md')) throw new RangeError('injected'); return orig(p, ...a); }]);
      } else {
        patches.push([fs, 'openSync', (orig) => (p, ...a) => { const fd = orig(p, ...a); if (String(p).endsWith('imp.md')) target = fd; return fd; }]);
        patches.push([fs, name, (orig) => (fd, ...a) => { if (fd === target) throw new RangeError('injected'); return orig(fd, ...a); }]);
        patches.push([fs, 'closeSync', (orig) => (fd) => { if (fd === target) target = null; return orig(fd); }]); // a number is reused after the close
      }
      const patched = loadPatched(patches);
      let r = null;
      expect(() => { r = patched.projectInstructions(dir, { home: join(tmp.dir, 'home') }); }, name).not.toThrow();
      const files = r.entries.map((e) => e.file).filter((f) => f.startsWith(dir));
      expect(files, name).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'ok.md')]);
      expect(r.warnings.some((w) => w.includes(join(dir, 'imp.md'))), name).toBe(true);
      expect(JSON.stringify(r.warnings), name).not.toContain('MARKER-IMP-wi72');
      // Each line says why the import was refused and what to do instead.
      const line = r.warnings.find((w) => w.includes(join(dir, 'imp.md')));
      const messages = {
        existsSync: 'cannot be resolved (error); skipped; its path does not lead to a real file (a broken link or a missing permission), fix the link or the permission or remove the entry',
        realpathSync: 'cannot be resolved (error); skipped; its path does not lead to a real file (a broken link or a missing permission), fix the link or the permission or remove the entry',
        statSync: 'cannot be examined (error); skipped; fix the permissions of the file and its directories or remove it',
        openSync: 'cannot be read (error); skipped; make it readable for the worker user or remove it',
        fstatSync: 'could not be judged (error); not carried; check that the file and its directories are readable and start the worker again',
        readSync: 'could not be judged (error); not carried; check that the file and its directories are readable and start the worker again',
      };
      expect(line, name).toContain(messages[name]);
    }
  });
  it('(WI-73) a failure of the Markdown reading takes no import from the file, a failure of the home directory takes none either, and the file itself keeps its place', () => {
    const notes = [];
    expect(instructions.instructionImports({ replace() { throw new RangeError('injected'); } }, '/d', '/h', 'linux', notes)).toEqual([]);
    expect(notes).toEqual(['its Markdown structure could not be read, so no import was taken from it; simplify the nesting of the file or inline the imported text']);
    const patched = loadPatched([[require('node:os'), 'homedir', () => () => { throw new Error('no home'); }]]);
    const dir = work({ 'CLAUDE.md': '- @~/x.md\n- @a.md\n', 'a.md': 'MARKER-A-wi73\n' });
    const r = patched.projectInstructions(dir, { configDir: join(tmp.dir, 'cfg'), area: [dir], totalLimit: null });
    expect(r.entries.map((e) => e.file).filter((f) => f.startsWith(dir))).toEqual([join(dir, 'CLAUDE.md')]);
    expect(r.warnings.some((w) => w.includes(join(dir, 'CLAUDE.md')) && w.includes('imports could not be read'))).toBe(true);
  });
  // A Read rule as the worker hands it to the pre-read: its text and the file it comes from.
  const rule = (text, extra = {}) => ({ text, source: '/cfg/settings.json', ...extra });
  it('(WI-77) with a Read rule that cannot cover the chain files no import is read and one line per file that names an existing import says why and what to do; a value that is no list of rules covers everything; without a rule the imports are read as before', () => {
    const files = { 'CLAUDE.md': 'MARKER-CHAIN-wi77\n- @a.md\n- @sub/b.md\n- @missing.md\n', 'AGENTS.md': '- @a.md\n', 'a.md': 'MARKER-A-wi77\n', 'sub/b.md': 'MARKER-B-wi77\n- @../c.md\n', 'c.md': 'MARKER-C-wi77\n' };
    const why = 'a Read deny or ask rule is configured, so imports are not pre-read; inline the imported text in the instruction file or remove the rule';
    {
      const dir = work(files);
      const r = read(dir, { readRules: [rule('Read(./.env)')] });
      expect(carried(r)).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'AGENTS.md')]);
      expect(r.entries[0].text).toContain('MARKER-CHAIN-wi77');
      expect(r.warnings).toEqual([
        `instruction file ${join(dir, 'CLAUDE.md')}: 2 @path import(s) not read: ${why}`,
        `instruction file ${join(dir, 'AGENTS.md')}: 1 @path import(s) not read: ${why}`,
      ]);
    }
    // A value that is no list of rules, or a rule that is no text, is a rule it cannot rule out: no chain file, no import.
    for (const readRules of [true, 'yes', 1, {}, 'false', 0n]) {
      const dir = work(files);
      const r = read(dir, { readRules });
      expect(carried(r), String(readRules)).toEqual([]);
      expect(r.warnings, String(readRules)).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'AGENTS.md')].map((f) => `instruction file ${f} not carried: the Read rule (unreadable) from an unreadable source may cover it (the pre-read judges a rule by a conservative segment test, not by the matching of the host); narrow the Read rule so it cannot cover the instruction file, or remove it`));
    }
    {
      const dir = work(files);
      expect(carried(read(dir, { readRules: [{ text: 7, source: '/cfg/s.json' }] }))).toEqual([]);
    }
    for (const options of [{}, { readRules: false }, { readRules: null }, { readRules: undefined }, { readRules: [] }]) {
      const dir = work(files);
      const r = read(dir, options);
      expect(carried(r), JSON.stringify(options)).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'AGENTS.md'), join(dir, 'a.md'), join(dir, 'sub/b.md'), join(dir, 'c.md')]);
      expect(r.warnings.every((w) => !w.includes('not pre-read')), JSON.stringify(options)).toBe(true);
    }
    // A chain file without an import leaves no line, whatever the rule says.
    const plain = work({ 'CLAUDE.md': 'MARKER-PLAIN-wi77\n' });
    const quiet = read(plain, { readRules: [rule('Read(./.env)')] });
    expect(carried(quiet)).toEqual([join(plain, 'CLAUDE.md')]);
    expect(quiet.warnings).toEqual([]);
    // A failing existence check cannot rule an import out: it counts as one (fail closed).
    const dir = work({ 'CLAUDE.md': '- @only.md\n', 'only.md': 'MARKER-ONLY-wi77\n' });
    const patched = loadPatched([[require('node:fs'), 'existsSync', (orig) => (p, ...a) => { if (String(p).endsWith('only.md')) throw new RangeError('injected'); return orig(p, ...a); }]]);
    const r = patched.projectInstructions(dir, { home: join(tmp.dir, 'home'), readRules: [rule('Read(./.env)')] });
    expect(r.entries.map((e) => e.file).filter((f) => f.startsWith(dir))).toEqual([join(dir, 'CLAUDE.md')]);
    expect(r.warnings.filter((w) => w.includes(dir))).toEqual([`instruction file ${join(dir, 'CLAUDE.md')}: 1 @path import(s) not read: ${why}`]);
  });
  it('(WI-81) the segment test: a rule whose last component matches no segment of the path or the real path of a chain file leaves the file carried, every rule that may cover it refuses it, whatever the anchor of the pattern (whole-tool forms, a glob first, the last component, any depth, letter case, backslash, an unreadable shape)', () => {
    const dir = work({ 'CLAUDE.md': 'MARKER-ROOT-wi81\n', 'CLAUDE.local.md': 'MARKER-LOCAL-wi81\n', '.claude/CLAUDE.md': 'MARKER-NESTED-wi81\n' });
    const parent = work({ 'CLAUDE.md': 'MARKER-ANCESTOR-wi81\n', 'sub/CLAUDE.md': 'MARKER-SUB-wi81\n' });
    const sub = join(parent, 'sub');
    const abs = (d) => d.replace(/^\/+/, '');
    // [rule text, the files of `dir` that stay carried]
    const all = [join(dir, 'CLAUDE.md'), join(dir, 'CLAUDE.local.md'), join(dir, '.claude/CLAUDE.md')];
    const noLocal = [join(dir, 'CLAUDE.md'), join(dir, '.claude/CLAUDE.md')];
    const onlyLocal = [join(dir, 'CLAUDE.local.md')];
    const table = [
      // carried: the last component matches no segment
      ['Read(./.env)', all], ['Read(./.env.*)', all], ['Read(./secrets/**)', all], ['Read(.env)', all], ['Read(secrets/)', all], ['Read(/other/**)', all],
      ['Read(../private/**)', all], ['Read(//other/place/**)', all], [`Read(//${abs(dir)}/secrets/**)`, all], ['Read(~/notes/**)', all],
      ['Read(./docs/api.md)', all], ['Read(./**/x.md)', all], ['Read(.//.env)', all], ['Read(//c/Users/alice/other)', all], ['Read(~someone/qq-none-x)', all],
      // a name: the files with a segment that begins with it
      ['Read(CLAUDE.local.md)', noLocal], ['Read(./CLAUDE.local.md)', noLocal], ['Read(/CLAUDE.local.md)', noLocal], ['Read(.//CLAUDE.local.md)', noLocal],
      ['Read(./.claude/**)', [join(dir, 'CLAUDE.md'), join(dir, 'CLAUDE.local.md')]], ['Read(.claude)', [join(dir, 'CLAUDE.md'), join(dir, 'CLAUDE.local.md')]],
      ['Read(CLAUDE.md)', onlyLocal], ['Read(./claude.md)', onlyLocal], ['Read(CLAUDE.m*)', onlyLocal], ['Read(./sub/CLAUDE.md)', onlyLocal], ['Read(/CLAUDE.md)', onlyLocal],
      ['Read(.//CLAUDE.md)', onlyLocal], ['Read(/./CLAUDE.md)', onlyLocal], ['Read(sub//CLAUDE.md)', onlyLocal], [`Read(//${abs(dir)}/CLAUDE.m*)`, onlyLocal], [`Read(//${abs(dir)}/./CLAUDE.md)`, onlyLocal],
      [`Read(//${abs(dir)}/../${basename(dir)}/CLAUDE.md)`, onlyLocal], ['Read(CLAUDE*)', []],
      // a directory above the file: its name, whatever the anchor
      [`Read(//${abs(dir)})`, []], [`Read(//${abs(dir)}/)`, []], [`Read(//${abs(dir)}/**)`, []], [`Read(//${abs(dir)}/*)`, []], [`Read(/${abs(dir)}/**)`, []], [`Read(//${abs(dir)}/./**)`, []],
      [`Read(//c/${abs(dir)}/**)`, []], [`Read(//${basename(dirname(dir))}/${basename(dir)}/x/../**)`, []],
      // everything: whole-tool forms and patterns whose last component begins with a glob character, ., .. or ~
      ['Read', []], ['Read()', []], ['Read(*)', []], ['Read(**)', []], [' read ( * ) ', []], ['Read(', []], ['Readx(a)', []], ['Read(*.md)', []], ['Read(**/CLAUDE.md)', onlyLocal], ['Read({CLAUDE,x}.md)', []], ['Read(./[C]LAUDE.md)', []], ['Read(?LAUDE.md)', []], ['Read(!*)', []],
      ['Read(!x)', []], ['Read(!./.env)', []], ['Read(./@(a|b))', []], ['Read(./+(a))', []], ['Read(./)', []], ['Read(.)', []], ['Read(/)', []], ['Read(/**)', []], ['Read(//)', []], ['Read(//**)', []], ['Read(~)', []], ['Read(~/**)', []], ['Read(./..)', []],
      // a backslash
      ['Read(CLAUDE\\.md)', []], ['Read(.\\.env)', []],
      // an extglob in the middle of the component
      ['Read(CLAUDE@(.md|x))', []],
    ];
    for (const [text, kept] of table) {
      const r = read(dir, { readRules: [rule(text)], home: tmp.dir });
      expect(carried(r).filter((f) => f.startsWith(dir)), text).toEqual(all.filter((f) => kept.includes(f)));
      for (const f of all.filter((x) => !kept.includes(x))) expect(r.warnings, text).toContainEqual(expect.stringContaining(`instruction file ${f} not carried: the Read rule ${text} from /cfg/settings.json may cover it`));
    }
    // An ancestor file: the segments above the task directory count too.
    const ancestor = (text) => carried(read(sub, { readRules: [rule(text)] })).filter((f) => f.startsWith(parent));
    for (const text of ['Read(../)', 'Read(..)', 'Read(../CLAUDE.md)', 'Read(//x/CLAUDE.md)', 'Read', 'Read(*)', 'Read(**)', 'Read(*.md)', 'Read(**/CLAUDE.md)', 'Read(./[C]LAUDE.md)']) expect(ancestor(text), text).toEqual([]);
    expect(ancestor('Read(../.env)')).toEqual([join(parent, 'CLAUDE.md'), join(sub, 'CLAUDE.md')]);
    expect(ancestor('Read(./.env)')).toEqual([join(parent, 'CLAUDE.md'), join(sub, 'CLAUDE.md')]);
    expect(ancestor('Read(./**/x.md)')).toEqual([join(parent, 'CLAUDE.md'), join(sub, 'CLAUDE.md')]);
    // One rule among others is enough; the first that may cover names the line.
    const mixed = read(dir, { readRules: [rule('Read(./.env)'), rule('Read(./CLAUDE.local.md)', { source: '/cfg/second.json' }), rule('Read(*)', { source: '/cfg/third.json' })] });
    expect(mixed.warnings.find((w) => w.includes(join(dir, 'CLAUDE.local.md')))).toContain('from /cfg/second.json');
    expect(mixed.warnings.find((w) => w.includes(join(dir, 'CLAUDE.md')))).toContain('Read(*) from /cfg/third.json');
    // The rule text in the line is cut to 200 characters.
    const long = read(dir, { readRules: [rule(`Read(${'*'.repeat(8000)})`)] });
    expect(long.warnings[0]).toContain(`the Read rule ${`Read(${'*'.repeat(8000)})`.slice(0, 200)} from /cfg/settings.json may cover it`);
    expect(long.warnings[0].length).toBeLessThan(700);
    expect(long.warnings[0]).not.toContain('*'.repeat(201));
  });
  it('(WI-84) the segment test on the spellings of a path: a drive or UNC path with backslashes and another letter case, a link above the file, a managed or user rule whose anchor the test never looks at', () => {
    const covers = (text, file = 'C:\\Repo\\CLAUDE.md', real = file) => instructions.readRuleCovers([{ text, source: '/s.json' }], [file, real]) !== null;
    for (const text of ['Read(//c:/repo/**)', 'Read(//C:/REPO/CLAUDE.md)', 'Read(C:/repo/**)', 'Read(claude.md)', 'Read(CLAUDE.MD)', 'Read(*)', 'Read(repo)', 'Read(//c/Repo/**)', 'Read(//c/**)', 'Read(//C/repo/CLAUDE.md)', 'Read(//c/Repo)', 'Read(/c/Repo/**)']) expect(covers(text), text).toBe(true);
    for (const text of ['Read(//c:/other/**)', 'Read(C:/repository/x/**)', 'Read(.env)', 'Read(secrets/)', 'Read(//c/other/**)']) expect(covers(text), text).toBe(false);
    expect(covers('Read(//c/Users/alice/repo)', 'C:\\Users\\alice\\repo\\CLAUDE.md')).toBe(true);
    expect(covers('Read(//c/Users/alice/repo/**)', 'C:\\Users\\alice\\repo\\CLAUDE.md')).toBe(true);
    expect(covers('Read(//server/share/repo/**)', '\\\\server\\share\\repo\\CLAUDE.md')).toBe(true);
    expect(covers('Read(//server/share/other/**)', '\\\\server\\share\\repo\\CLAUDE.md')).toBe(false);
    // The anchor of a rule never decides: a managed or user rule in /path form, the forms with ./ and //.
    for (const text of ['Read(/CLAUDE.md)', 'Read(.//CLAUDE.md)', 'Read(/./CLAUDE.md)', 'Read(//home/u/./repo/**)', 'Read(//home/u/../u/repo/CLAUDE.md)', 'Read(//home/u/repo//CLAUDE.md)']) expect(covers(text, '/home/u/repo/CLAUDE.md'), text).toBe(true);
    // A rule that names the link to a directory above the file by its link name: the file is read by its physical path and the test does not see the rule (the one open case).
    expect(covers('Read(//home/via/repo/**)', '/home/phys/repo/CLAUDE.md')).toBe(true); // repo
    expect(covers('Read(//home/via/repo/CLAUDE.md)', '/home/phys/repo/CLAUDE.md')).toBe(true); // CLAUDE.md
    expect(covers('Read(//home/via)', '/home/phys/repo/CLAUDE.md')).toBe(false); // the link name only
    expect(covers('Read(//home/phys)', '/home/phys/repo/CLAUDE.md')).toBe(true);
    // A real path that differs from the queue path counts too.
    expect(covers('Read(//home/phys)', '/home/via/repo/CLAUDE.md', '/home/phys/repo/CLAUDE.md')).toBe(true);
  });
  it('(WI-85) the segment test on special characters, letter case folding and a leading blank: a rule with a brace, a group, a class, an alternative, a negation, a quote, a backslash or a control character anywhere covers everything, a case fold that equates the characters it equates, a name with a leading blank', () => {
    const covers = (text, file = '/home/u/repo/CLAUDE.md', real = file) => instructions.readRuleCovers([{ text, source: '/s.json' }], [file, real]) !== null;
    // a special character anywhere in the pattern covers everything: the host may expand it
    for (const text of ['Read(//home/u/{secrets,work/private}/**)', 'Read(//home/u/repo/{notes,y/CLAUDE.md})', 'Read(//home/u/@(secrets|work/private)/**)', 'Read(./(CLAUDE|AGENTS).md)', 'Read(//home/u/repo/CLAUDE.(md|txt))', 'Read(./a|b)', 'Read(./[a/b]/x)', 'Read(//home/u/Program Files (x86)/**)', 'Read(//home/u/x{a,b/c}y)']) expect(covers(text, '/home/u/secrets/proj/CLAUDE.md'), text).toBe(true);
    for (const text of ['Read(//home/u/repo/*".md")', 'Read(//home/u/repo/*.m""d)', 'Read(//home/u/repo/CLAUDE.md|qq/zz)', 'Read(./CLAUDE.md|qq/zz)', 'Read(//home/u/repo/"CLAUDE.md")', 'Read(//home/u/*.pem )', 'Read(!./.env)', "Read(//home/u/repo/'CLAUDE.md')", 'Read(//home/u/repo/`CLAUDE.md`)', 'Read(//home/u/repo/CLAUDE}x)', 'Read(//home/u/repo/CLAUDE)x)', 'Read(//home/u/repo/CLAUDE]x)', 'Read(//home/u/repo/CLAUDE@x)', 'Read(//home/u/repo/CLAUDE+x)', 'Read(//home/u/repo/CLAUDE!x)', 'Read(//home/u/repo/CLAUDE|x)']) expect(covers(text, '/home/u/keys.pem /repo/CLAUDE.md'), text).toBe(true);
    for (const text of ['Read(//home/u/repo/*".md")', 'Read(//home/u/repo/CLAUDE.md|qq/zz)', 'Read(//home/u/repo/"CLAUDE.md")', 'Read(!./.env)']) expect(covers(text), text).toBe(true);
    // a control character anywhere (a line break splits a pattern in two for the host, a NUL is dropped by it)
    for (const text of ['Read(./docs/x.md\nCLAUDE.md)', 'Read(./docs/x.md\r\nCLAUDE.md)', 'Read(./docs/x.md\rCLAUDE.md)', 'Read(//home/u/repo/CLAUDE\u0000.md)', 'Read(./docs/x.md\tCLAUDE.md)', 'Read(./docs/x.md\u007f)', 'Read(./docs/x.md\u001f)', 'Read(\n./docs/x.md)', 'Read(./docs/x.md\n)']) expect(covers(text), JSON.stringify(text)).toBe(true);
    expect(covers('Read(./docs/x.md CLAUDE.md)')).toBe(false); // the neighbor without the control character
    // the neighbors: no special character, the last component names no segment
    for (const text of ['Read(./secrets/**)', 'Read(//home/u/other/**)', 'Read(./docs/api.md)', 'Read(//home/u/secrets/CLAUDE.md.bak)', 'Read(./.env.*)', 'Read(./.env)', 'Read(./secrets/*.key)', 'Read(./config/*.pem)', 'Read(./**/*.pem)']) expect(covers(text), text).toBe(false);
    expect(covers('Read(//c/Users/alice/repo)')).toBe(true);
    // the literal prefix of the last component ends at the first * or ?
    expect(covers('Read(//home/u/repo/CLAUDE?x)')).toBe(true);
    expect(covers('Read(//home/u/repo/CLAUDEs*)')).toBe(false);
    expect(covers('Read(//home/u/repo/LAUDE.md)')).toBe(false); // the prefix must begin the segment, not lie inside it
    // the case fold: the pairs the test equates (the micro sign and the Greek mu, the final sigma, the Kelvin sign and k)
    expect(covers('Read(//home/u/\u03a0\u0391\u03a3*)', '/home/u/\u03c0\u03b1\u03c3\u03c7\u03b1/repo/CLAUDE.md')).toBe(true);
    expect(covers('Read(//home/u/\u00b5)', '/home/u/\u03bc/repo/CLAUDE.md')).toBe(true);
    expect(covers('Read(./\u03b1\u03c3)', '/home/u/\u0391\u03a3/CLAUDE.md')).toBe(true);
    expect(covers('Read(./\u03b1\u03c2)', '/home/u/\u0391\u03a3/CLAUDE.md')).toBe(true);
    expect(covers('Read(//home/u/\u212aey)', '/home/u/key/CLAUDE.md')).toBe(true);
    expect(covers('Read(//home/u/\u03b2\u03b2)', '/home/u/\u03b1\u03b1/CLAUDE.md')).toBe(false);
    // a leading blank of a segment is not looked at
    expect(covers('Read( tajne)', '/home/u/ tajne/repo/CLAUDE.md')).toBe(true);
    expect(covers('Read(tajne)', '/home/u/ tajne/repo/CLAUDE.md')).toBe(true);
    expect(covers('Read(./other)', '/home/u/ tajne/repo/CLAUDE.md')).toBe(false);
    // a component that begins with a glob character covers everything, a suffix included
    for (const text of ['Read(./secrets/*.md)', 'Read(**/*.MD)', 'Read(//home/u/repo/*E.md)', 'Read(*.md)', 'Read(./?x)']) expect(covers(text), text).toBe(true);
    expect(covers('Read(./*)')).toBe(true);
    // a *.ext rule covers a path only when a segment of the path ends with .ext
    expect(covers('Read(./secrets/*.key)', '/home/u/repo/secrets/a.key')).toBe(true);
    expect(covers('Read(./config/*.pem)', '/home/u/repo/config/b.pem')).toBe(true);
    expect(covers('Read(./**/*.pem)', '/home/u/repo/x/y/c.pem')).toBe(true);
  });
  it('(WI-82) with a Read rule a chain file whose real path differs from its path in the queue is refused whatever the rule says, a link in the name or in a directory; without a rule the link is followed as before; a refused link does not hide the file it points to', () => {
    const rules = () => [rule('Read(./.env)')];
    const why = (f, target) => `instruction file ${f} not carried: a Read deny or ask rule is configured and the file is reached through a link (it resolves to ${target}), which the pre-read does not judge against the rule; replace the link with the file itself or remove the Read rule`;
    const dir = work({ 'CLAUDE.md': 'MARKER-REAL-wi82\n', 'notes.md': 'MARKER-NOTES-wi82\n', 'AGENTS.md': 'MARKER-AGENTS-wi82\n', 'other/CLAUDE.md': 'MARKER-OTHERDIR-wi82\n' });
    symlinkSync(join(dir, 'notes.md'), join(dir, 'CLAUDE.local.md'));
    symlinkSync(join(dir, 'other'), join(dir, '.claude'));
    const open = read(dir);
    expect(carried(open)).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'CLAUDE.local.md'), join(dir, 'AGENTS.md'), join(dir, '.claude/CLAUDE.md')]);
    const r = read(dir, { readRules: rules() });
    expect(carried(r)).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'AGENTS.md')]);
    expect(r.warnings).toEqual([why(join(dir, 'CLAUDE.local.md'), join(dir, 'notes.md')), why(join(dir, '.claude/CLAUDE.md'), join(dir, 'other/CLAUDE.md'))]);
    // A link that comes first and points at a file of the chain: the link is refused, the file is carried by its own name.
    const dir2 = work({ 'AGENTS.md': 'MARKER-TARGET-wi82\n' });
    symlinkSync(join(dir2, 'AGENTS.md'), join(dir2, 'CLAUDE.local.md'));
    const r2 = read(dir2, { readRules: rules() });
    expect(carried(r2)).toEqual([join(dir2, 'AGENTS.md')]);
    expect(r2.warnings).toEqual([why(join(dir2, 'CLAUDE.local.md'), join(dir2, 'AGENTS.md'))]);
    // The refusal names no file content.
    expect(JSON.stringify(r.warnings)).not.toContain('MARKER');
  });
  it('(WI-83) a rule test that throws refuses the file with one line that says what to do, and the other files go on', () => {
    const dir = work({ 'CLAUDE.md': 'MARKER-ONE-wi83\n', 'AGENTS.md': 'MARKER-TWO-wi83\n' });
    // text that throws when it is read: the test throws while it reads the rule.
    const r = read(dir, { readRules: [{ get text() { throw new RangeError('injected'); }, source: '/cfg/s.json' }] });
    expect(carried(r)).toEqual([]);
    expect(r.warnings).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'AGENTS.md')].map((f) => `instruction file ${f} could not be judged (error); not carried; check that the file and its directories are readable and start the worker again`));
    // A null entry in the list is a rule that cannot be read: it covers.
    expect(carried(read(dir, { readRules: [null] }))).toEqual([]);
  });
  it('(WI-78) the inline Markdown of a paragraph or a heading is not read: a text with nothing that starts an inline construct is scanned as it stands, a text with one hides its tokens and says so, a list item text is scanned whole', () => {
    const imports = (text, notes = null) => instructions.instructionImports(text, '/d', '/h', 'linux', notes);
    // Plain text, an exclamation mark, a line break, an underscore between letters or digits and a backslash before a letter are plain.
    expect(imports('see @a.md and @b.md\n')).toEqual(['/d/a.md', '/d/b.md']);
    expect(imports('Done! @docs/my_file_v2.md snake_case_name\n')).toEqual(['/d/docs/my_file_v2.md']);
    expect(imports('x  \n@a.md\n')).toEqual(['/d/a.md']);
    expect(imports('# @a.md\n')).toEqual(['/d/a.md']);
    expect(imports('@C:\\n\\x.md\n')).toEqual(['/d/C:\\n\\x.md']);
    expect(imports('- `a @p.md x`\n- *x* @q.md\n')).toEqual(['/d/p.md', '/d/q.md']); // the text of a list item is scanned whole, as the host scans it
    const note = 'an @ token in a paragraph or heading with inline markup (a backtick, asterisk, underscore, bracket, angle bracket or backslash) was not followed; put the import in a paragraph or heading without such characters, or in a list item';
    for (const text of ['a `x` @p.md\n', '**x** @p.md\n', '*@p.md*\n', '_x_ @p.md\n', 'a [x] @p.md\n', 'a [@p.md](u)\n', 'x <b> @p.md\n', 'x \\* @p.md\n', 'x \\\n@p.md\n', '# `h` @p.md\n', '@a_.md\n', '@a.md _b\n']) {
      const notes = [];
      expect(imports(text, notes), text).toEqual([]);
      expect(notes, text).toEqual([note]);
    }
    for (const text of ['a `@p.md`\n', 'x \\@p.md\n']) { // what the host hides itself: nothing to say
      const notes = [];
      expect(imports(text, notes), text).toEqual([]);
      expect(notes, text).toEqual([]);
    }
    const dir = work({ 'CLAUDE.md': 'plain @a.md\n\nbold **x** @b.md\n', 'a.md': 'MARKER-A-wi78\n', 'b.md': 'MARKER-B-wi78\n' });
    const r = read(dir);
    expect(carried(r)).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'a.md')]);
    expect(r.warnings).toEqual([`instruction file ${join(dir, 'CLAUDE.md')}: ${note}`]);
  });
  it('(WI-79) every refusal line says why and what to do instead', () => {
    const lineOf = (r, name) => r.warnings.find((w) => w.includes(name));
    const dir = work({
      'CLAUDE.md': '- @safe/n.md\n- @secrets.md\n- @data.yaml\n- @../outside.md\n- @big.md\n- @nul.md\n',
      'safe/n.md': 'x\n', 'secrets.md': 'x\n', 'data.yaml': 'x\n', 'big.md': 'x'.repeat(instructions.FILE_LIMIT + 1), 'nul.md': 'a\0b',
    });
    writeFileSync(join(dir, '..', 'outside.md'), 'x\n');
    mkdirSync(join(dir, 'AGENTS.md'));
    const r = read(dir);
    expect(lineOf(r, join(dir, 'safe/n.md'))).toContain('lies inside a secrets directory; skipped; move the file out of the directory named safe or inline its text in an instruction file outside it');
    expect(lineOf(r, join(dir, 'secrets.md'))).toContain('its resolved name looks like a secret file; skipped; rename the file (or the target of the link) to an ordinary document name or inline its text');
    expect(lineOf(r, join(dir, 'data.yaml'))).toContain('is not a text document (the extensions .md, .markdown, .txt); skipped; use a file with one of these extensions or inline its text');
    expect(lineOf(r, join(dir, '..', 'outside.md'))).toContain('lies outside the task working directory and the config directory; skipped; move or copy the file into the working directory or inline its text');
    expect(lineOf(r, join(dir, 'big.md'))).toContain(`larger than ${instructions.FILE_LIMIT}; not carried; shorten the file below the limit`);
    expect(lineOf(r, join(dir, 'nul.md'))).toContain('contains a NUL byte; skipped; it is not a text file, remove the NUL byte');
    expect(lineOf(r, join(dir, 'AGENTS.md'))).toContain('is not a regular file; skipped; point the name at a plain text file, not a directory, pipe or device');
    const unreadable = [];
    expect(instructions.readInstructionFile('a\0b', unreadable)).toBeNull();
    expect(unreadable[0]).toMatch(/cannot be read \(\w+\); skipped; make it readable for the worker user or remove it$/);
    // The total budget: a section over what is left, and a budget that is already full.
    const budget = work({ 'CLAUDE.md': '- @a.md\n- @b.md\n', 'a.md': 'aaa\n', 'b.md': 'bbb\n' });
    const first = Buffer.byteLength(instructions.instructionsText([{ file: join(budget, 'CLAUDE.md'), text: '- @a.md\n- @b.md\n' }]), 'utf8');
    expect(lineOf(read(budget, { totalLimit: first + 2 }), join(budget, 'a.md'))).toContain('shorten this file or the others');
    expect(lineOf(read(budget, { totalLimit: first }), join(budget, 'a.md'))).toContain('of the carried instructions is full; shorten the instruction files');
    // The depth limit and the limits of the Markdown reading.
    const chain = work({ 'CLAUDE.md': '- @d1.md\n', 'd1.md': '- @d2.md\n', 'd2.md': '- @d3.md\n', 'd3.md': '- @d4.md\n', 'd4.md': '- @d5.md\n', 'd5.md': 'x\n' });
    expect(read(chain).warnings).toEqual([`instruction imports beyond the import depth limit ${instructions.IMPORT_DEPTH}: 1 skipped (first: ${join(chain, 'd5.md')}); flatten the imports so that no chain is deeper than ${instructions.IMPORT_DEPTH}`]);
    const patched = loadPatched([[require('node:fs'), 'existsSync', (orig) => (p, ...a) => { if (String(p).endsWith('d5.md')) throw new RangeError('injected'); return orig(p, ...a); }]]);
    const counted = patched.projectInstructions(chain, { home: join(tmp.dir, 'home') }).warnings.filter((w) => w.includes(chain));
    expect(counted).toEqual([`instruction file ${join(chain, 'd4.md')}: its imports beyond the depth limit could not be counted (error); none was followed; flatten the imports of this file`]);
    const notes = [];
    instructions.instructionImports(`${'>'.repeat(50000)}@nested.md\n`, '/d', '/h', 'linux', notes);
    expect(notes).toEqual(['a part of it lies beyond the nesting or work limit of the Markdown reading and was not read for imports; split the file or flatten the nesting so the imports are read']);
    // A failure of the import scan names what to do.
    const scanFails = loadPatched([[require('node:os'), 'homedir', () => () => { throw new Error('no home'); }]]);
    const home = work({ 'CLAUDE.md': '- @~/x.md\n' });
    expect(scanFails.projectInstructions(home, { configDir: join(tmp.dir, 'cfg'), area: [home], totalLimit: null }).warnings.filter((w) => w.includes(home))).toEqual([`instruction file ${join(home, 'CLAUDE.md')}: its imports could not be read (error), so none was taken from it; inline the imported text in the file`]);
  });
  it('(WI-80) the line of a failure of the whole pre-read in the worker says why and what to do instead', () => {
    const source = readFileSync(join(dirname(require.resolve('../../../scripts/provider/lib/instructions.cjs')), '..', 'provider-worker.cjs'), 'utf8');
    expect(source).toContain("none carried; check that the working directory and its instruction files are readable and start the worker again");
  });
});
// Platform-aware path judgments: the area containment, the secrets-directory segments and the team
// marker must read Windows paths (both separators, letter case no boundary) and POSIX paths alike,
// because native Windows workers are a supported layout (experimental, psmux) and realpath and
// resolve return backslash paths there. These cases judge string shapes through an explicit
// platform argument and touch no file system, so they run on every platform.
describe('provider worker project instructions: platform-aware path judgments', () => {
  it('(WI-32) the area containment reads Windows paths: a file of the task root is inside the area, a sibling whose name only extends the root is not, and letter case or mixed separators do not refuse', () => {
    expect(instructions.withinArea('C:\\repo\\CLAUDE.md', ['C:\\repo'], 'win32')).toBe(true);
    expect(instructions.withinArea('C:\\repo\\sub\\AGENTS.md', ['C:\\repo'], 'win32')).toBe(true);
    expect(instructions.withinArea('C:\\repository\\CLAUDE.md', ['C:\\repo'], 'win32')).toBe(false);
    expect(instructions.withinArea('c:\\repo\\CLAUDE.md', ['C:\\Repo'], 'win32')).toBe(true);
    expect(instructions.withinArea('C:/repo/notes.md', ['C:\\repo'], 'win32')).toBe(true);
    expect(instructions.withinArea('C:\\x.md', ['C:\\'], 'win32')).toBe(true);
    expect(instructions.withinArea('C:\\other\\CLAUDE.md', ['C:\\repo'], 'win32')).toBe(false);
    expect(instructions.withinArea('D:\\repo\\CLAUDE.md', ['C:\\repo'], 'win32')).toBe(false);
  });
  it('(WI-33) the POSIX containment is unchanged: a file inside passes, a sibling whose name only extends the root does not, and a non-array area contains nothing', () => {
    expect(instructions.withinArea('/t/notes.md', ['/t'], 'linux')).toBe(true);
    expect(instructions.withinArea('/t/sub/notes.md', ['/t'], 'linux')).toBe(true);
    expect(instructions.withinArea('/t2/notes.md', ['/t'], 'linux')).toBe(false);
    expect(instructions.withinArea('/t/notes.md', '/t', 'linux')).toBe(false);
  });
  it('(WI-34) the containment of one root judges through a separator boundary: a root equals its file area, a name that only extends the root is outside, on both platforms', () => {
    expect(instructions.pathWithin('C:\\repo\\n.md', 'C:\\repo', 'win32')).toBe(true);
    expect(instructions.pathWithin('C:\\repo', 'C:\\repo', 'win32')).toBe(true);
    expect(instructions.pathWithin('C:\\REPO\\n.md', 'C:\\repo', 'win32')).toBe(true);
    expect(instructions.pathWithin('C:\\REPO\\n.md', 'C:\\repo', 'win32', { caseInsensitive: false })).toBe(false);
    expect(instructions.pathWithin('C:\\rep\\n.md', 'C:\\repo', 'win32')).toBe(false);
    expect(instructions.pathWithin('C:\\repox\\n.md', 'C:\\repo', 'win32')).toBe(false);
    expect(instructions.pathWithin('/t/n.md', '/t', 'linux')).toBe(true);
    expect(instructions.pathWithin('/t/n.md', '/', 'linux')).toBe(true);
    expect(instructions.pathWithin('/', '/', 'linux')).toBe(true);
    expect(instructions.pathWithin('/t/n.md', '/t/', 'linux')).toBe(false); // the POSIX branch keeps its own spelling rules
    expect(instructions.pathWithin('/t2/n.md', '/t', 'linux')).toBe(false);
  });
  it('(WI-35) a secrets-directory segment is judged on Windows paths like on POSIX paths, at backslash separators too', () => {
    for (const segment of ['safe', 'Safe', '.safe', 'safe.bak', 'old-safe', '.safe2']) {
      expect(instructions.inVaultDirectory(`C:\\x\\${segment}\\n.md`, 'win32'), segment).toBe(true);
    }
    expect(instructions.inVaultDirectory('C:\\x\\safeguard\\n.md', 'win32')).toBe(false);
    expect(instructions.inVaultDirectory('C:\\x\\notes.md', 'win32')).toBe(false);
    expect(instructions.inVaultDirectory('/x/safeguard/n.md', 'linux')).toBe(false);
  });
  it('(WI-36) the task directory of a team worktree path is cut at the last team marker, at backslash separators too, and a path without the marker stays whole', () => {
    expect(instructions.taskDirectory('C:\\r\\.omc\\team\\outer\\worktrees\\w1\\.omc\\team\\inner\\worktrees\\w2', 'win32')).toBe('C:\\r\\.omc\\team\\outer\\worktrees\\w1');
    expect(instructions.taskDirectory('C:\\r\\.omc\\team\\outer\\worktrees\\w2', 'win32')).toBe('C:\\r');
    expect(instructions.taskDirectory('C:\\r\\plain\\w2', 'win32')).toBe('C:\\r\\plain\\w2');
    expect(instructions.taskDirectory('C:\\r\\.omc\\other\\w2', 'win32')).toBe('C:\\r\\.omc\\other\\w2');
    expect(instructions.taskDirectory('/r/.omc/team/outer/worktrees/w1/.omc/team/inner/worktrees/w2', 'linux')).toBe('/r/.omc/team/outer/worktrees/w1');
    expect(instructions.taskDirectory('/r/plain/w2', 'linux')).toBe('/r/plain/w2');
  });
  it('(WI-37) a secret-named segment of a Windows path is refused like a POSIX one, an ordinary document passes', () => {
    expect(instructions.hasSecretName('C:\\repo\\secrets.md')).toBe(true);
    expect(instructions.hasSecretName('C:\\x\\env\\credentials.md')).toBe(true);
    expect(instructions.hasSecretName('C:\\repo\\CLAUDE.md')).toBe(false);
    expect(instructions.hasSecretName('C:\\repo\\task-id-7.md')).toBe(false);
  });
  it('(WI-38) an import token is absolute the way the platform says: a Windows token with a drive letter is not joined under the directory of its file, a relative one still is', () => {
    expect(instructions.instructionImports('see @C:\\n\\x.md and @rel.md', 'C:\\r', 'C:\\h', 'win32')).toEqual(['C:\\n\\x.md', 'C:\\r\\rel.md']);
    expect(instructions.instructionImports('home @~/x.md', 'C:\\r', 'C:\\h', 'win32')).toEqual(['C:\\h\\x.md']);
    expect(instructions.instructionImports('see @/a/x.md and @rel.md', '/r', '/h', 'linux')).toEqual(['/a/x.md', '/r/rel.md']);
  });
  it('(WI-42) the anchoring writes one spelling for every directory shape of Windows: a trailing separator, a drive root, a parent step, a backslash relative pattern, a directory-only pattern', () => {
    const anchor = (rule, dir = 'C:\\repo') => settings.anchorProjectRulesFor('win32', rule, dir);
    expect(anchor('Read(.\\private\\**)')).toEqual(['Read(//C:/repo/private/**)', 'Read(//C:/repo/**/private/**)']);
    expect(anchor('Read(\\private\\**)')).toEqual(['Read(//C:/repo/private/**)']);
    expect(anchor('Read(private/**)', 'C:\\repo\\')).toEqual(['Read(//C:/repo/private/**)', 'Read(//C:/repo/**/private/**)']);
    expect(anchor('Read(../shared/x.md)')).toEqual(['Read(//C:/shared/x.md)']);
    expect(anchor('Read(../../shared/x.md)')).toEqual(['Read(//C:/shared/x.md)']); // above the drive root there is no parent
    expect(anchor('Read(/x.md)', 'C:\\')).toEqual(['Read(//C:/x.md)']);
    expect(anchor('Read(private\\)')).toEqual(['Read(//C:/repo/private/**)', 'Read(//C:/repo/**/private/**)']);
    expect(anchor('Read(private\\)', 'C:\\a[1]')).toEqual(['Read(//C:/a\\[1\\]/private/**)', 'Read(//C:/a\\[1\\]/**/private/**)']);
    expect(anchor('Read(//C:\\x\\**)')).toEqual(['Read(//C:\\x\\**)']); // an absolute rule passes through as written, the matcher reads it
    expect(settings.anchorProjectRulesFor('win32', 'Read(p/x.md)', '\\\\srv\\share\\d')).toEqual(['Read(///srv/share/d/p/x.md)']);
  });
  it('(WI-43) the canonical form is one spelling: slashes, no trailing separator, dot segments gone, the extended prefix off, drive paths led by a slash, a UNC path with two slashes; other platforms keep the path as given', () => {
    const canon = (p) => pathform.canonicalPath(p, 'win32');
    expect(canon('C:\\repo\\')).toBe('/C:/repo');
    expect(canon('C:\\')).toBe('/C:');
    expect(canon('C:/repo//a/./b/../c')).toBe('/C:/repo/a/c');
    expect(canon('\\\\?\\C:\\repo\\a')).toBe('/C:/repo/a');
    expect(canon('\\\\?\\UNC\\srv\\sh\\a')).toBe('//srv/sh/a');
    expect(canon('\\\\srv\\sh\\a')).toBe('//srv/sh/a');
    expect(pathform.canonicalPath('/r/a\\b/', 'linux')).toBe('/r/a\\b/');
    expect(pathform.canonicalPattern('private\\a\\*.md', 'win32')).toBe('private/a/*.md');
    expect(pathform.canonicalPattern('!//C:\\x', 'win32')).toBe('!//C:/x');
    expect(pathform.canonicalPattern('a\\b', 'linux')).toBe('a\\b');
  });
});
