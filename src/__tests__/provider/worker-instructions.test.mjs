/* global process, Buffer */
// Project instructions of a provider worker: the chain of CLAUDE.md / CLAUDE.local.md / AGENTS.md
// files the host would load with the project source on, the @path imports, the resolved-path
// filters (document extensions, secret names, secrets directories, the task-area boundary, a
// carried project deny rule) and the per-file and total byte budgets.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

  it('(WI-3) a chain file of a directory above the task directory needs no area; an import target outside the task directory and the config directory is refused with one line', () => {
    const task = work({ 'task/CLAUDE.md': 'MARKER-TASK-wi3\n' });
    const dir = join(task, 'task');
    writeFileSync(join(task, 'above.md'), 'MARKER-ABOVE-wi3\n');
    writeFileSync(join(task, 'task', 'AGENTS.md'), '- @../above.md\n');
    const r = read(dir);
    expect(carried(r)).toContain(join(task, 'task', 'CLAUDE.md'));
    // The chain file of the task directory imports ../above.md: outside the task directory, refused.
    expect(carried(r)).not.toContain(join(task, 'above.md'));
    expect(r.warnings.some((w) => w.includes(join(task, 'above.md')) && w.includes('outside the task working directory'))).toBe(true);
    // A chain file above the task directory is the machine rules chain and passes without the area.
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

  it('(WI-9) a resolved path covered by a carried project deny rule is refused; a negated rule carves nothing out of the anchored rules; classes and braces are judged like the host judges them at tool time', () => {
    const deny = ['Read(//private/**)', 'Read(~/secrets/**)', 'Read(!//private/open/**)', 'Read(//w/dir/[a-z].md)', 'Read(//w/dir/{old,new}.md)', 'Bash(npm:*)'];
    const covered = (p) => instructions.coveredByDeny(p, deny, { home: join(tmp.dir, 'home') });
    expect(covered('/private/a.md')).toBe(true);
    expect(covered('/private/open/b.md')).toBe(true); // the host reads a ! pattern relative to the working directory, so the anchored negation carves nothing out
    expect(covered(join(tmp.dir, 'home', 'secrets', 'c.md'))).toBe(true);
    expect(covered('/w/dir/x.md')).toBe(true); // the class matches one character of the range
    expect(covered('/w/dir/[a-z].md')).toBe(false); // the class no longer matches its own spelling
    expect(covered('/w/dir/old.md')).toBe(true); // the brace group matches an alternative
    expect(covered('/w/dir/middle.md')).toBe(false);
    expect(covered('/x/d.md')).toBe(false); // a non-path rule covers nothing
    const dir = work({ 'CLAUDE.md': '- @denied.md\n- @kept.md\n' });
    writeFileSync(join(dir, 'denied.md'), 'x\n');
    writeFileSync(join(dir, 'kept.md'), 'x\n');
    const r = read(dir, { denyFn: (p) => covered(p) || p === join(dir, 'denied.md') });
    expect(carried(r)).toContain(join(dir, 'kept.md'));
    expect(carried(r)).not.toContain(join(dir, 'denied.md'));
    expect(r.warnings.some((w) => w.includes(join(dir, 'denied.md')) && w.includes('carried project deny rule'))).toBe(true);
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

  it('(WI-15) empty and missing files add nothing; the config directory is an allowed area root for imports', () => {
    const dir = work({ 'CLAUDE.md': '- @empty.md\n- @~/.claude/config-rules.md\n' });
    writeFileSync(join(dir, 'empty.md'), '   \n');
    const home = join(tmp.dir, `home${++counter}`);
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'config-rules.md'), 'MARKER-CONFIG-wi15\n');
    const r = read(dir, { home });
    expect(carried(r)).not.toContain(join(dir, 'empty.md'));
    expect(carried(r)).toContain(join(home, '.claude', 'config-rules.md'));
  });
  it('(WI-16) a deny pattern judges classes and braces like the host: ranges, a leading ! as the union of both readings, nested alternatives; an unclosed class or brace group matches only its own spelling', () => {
    const covered = (rule, p) => instructions.coveredByDeny(p, [rule], { home: join(tmp.dir, 'home') });
    expect(covered('Read(//d/n[0-9].md)', '/d/n0.md')).toBe(true);
    expect(covered('Read(//d/n[0-9].md)', '/d/n9.md')).toBe(true);
    expect(covered('Read(//d/n[0-9].md)', '/d/na.md')).toBe(false);
    expect(covered('Read(//d/n[!0-9].md)', '/d/na.md')).toBe(true);
    expect(covered('Read(//d/n[!0-9].md)', '/d/n5.md')).toBe(true); // the host reads the ! as a member, the gitignore text as a negation: the rule covers both
    expect(covered('Read(//d/n?.md)', '/d/nx.md')).toBe(true);
    expect(covered('Read(//d/n?.md)', '/d/n/x.md')).toBe(false); // ? is one character, no separator
    expect(covered('Read(//d/{a,b?}/x.md)', '/d/a/x.md')).toBe(true);
    expect(covered('Read(//d/{a,b?}/x.md)', '/d/bz/x.md')).toBe(true);
    expect(covered('Read(//d/{a,b?}/x.md)', '/d/c/x.md')).toBe(false);
    expect(covered('Read(//d/{a,{b,c}}/x.md)', '/d/b/x.md')).toBe(true);
    expect(covered('Read(//d/{a,{b,c}}/x.md)', '/d/a/x.md')).toBe(true);
    expect(covered('Read(//d/{a,{b,c}}/x.md)', '/d/d/x.md')).toBe(false);
    expect(covered('Read(//w/a\\{b\\}/x.md)', '/w/a{b}/x.md')).toBe(true); // braces escaped by the anchoring match the directory literally
    expect(covered('Read(//d/notes[.md)', '/d/notes[.md')).toBe(true); // an unclosed class matches its own spelling only
    expect(covered('Read(//d/notes[.md)', '/d/notes0.md')).toBe(false);
    expect(covered('Read(//d/notes{.md)', '/d/notes{.md')).toBe(true); // an unclosed brace group matches its own spelling only
    expect(covered('Read(//d/notes{.md)', '/d/notesa.md')).toBe(false);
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

  it('(WI-20) a resolved path covered by a carried project ask rule is skipped in the pre-read like a deny-covered one, with its own line', () => {
    const dir = work({ 'CLAUDE.md': '- @asked.md\n- @denied.md\n- @kept.md\n' });
    writeFileSync(join(dir, 'asked.md'), 'MARKER-ASKED-wi20\n');
    writeFileSync(join(dir, 'denied.md'), 'MARKER-DENIED-wi20\n');
    writeFileSync(join(dir, 'kept.md'), 'MARKER-KEPT-wi20\n');
    const r = read(dir, {
      denyFn: (p) => p === join(dir, 'denied.md'),
      askFn: (p) => p === join(dir, 'asked.md'),
    });
    expect(carried(r)).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'kept.md')]);
    expect(r.warnings.some((w) => w.includes(join(dir, 'asked.md')) && w.includes('carried project ask rule'))).toBe(true);
    expect(r.warnings.some((w) => w.includes(join(dir, 'denied.md')) && w.includes('carried project deny rule'))).toBe(true);
    expect(r.entries.every((e) => !e.text.includes('MARKER-ASKED'))).toBe(true);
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

  it('(WI-22) a bare Read (and a Read(*)) covers every path before the pre-read, a bare Edit, Write or MultiEdit protects no read and a negated rule never releases, last match never moved by it', () => {
    const home = join(tmp.dir, 'home');
    const covered = (rule, p) => instructions.coveredByDeny(p, [rule], { home });
    expect(covered('Read', '/d/x.md')).toBe(true);
    expect(covered('Read(*)', '/d/x.md')).toBe(true); // the host reads a * specifier like no specifier (Tool(*) == Tool)
    expect(covered('Edit', '/d/x.md')).toBe(false); // a bare Edit covers only edits, which protect no read of the pre-read
    expect(covered('Write', '/d/x.md')).toBe(false);
    expect(covered('MultiEdit', '/d/x.md')).toBe(false);
    expect(covered('Write(*)', '/d/x.md')).toBe(false);
    expect(covered('WebFetch', '/d/x.md')).toBe(false);
    expect(covered('Bash', '/d/x.md')).toBe(false);
    expect(covered('Read(!//d/open/**)', '/d/open/x.md')).toBe(false); // a negation alone covers nothing either
    expect(instructions.coveredByDeny('/d/open/x.md', ['Read', 'Read(!//d/open/**)'], { home })).toBe(true); // the negation carves nothing out
    expect(instructions.coveredByDeny('/d/open/x.md', ['Read', 'Read(!//d/open/**)', 'Read'], { home })).toBe(true);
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
  it('(WI-25) an inline code span stays inert across lines: a span opened on an earlier line hides the import until the same run closes it, the prose behind the closer is scanned again, and a blank line ends the span with its paragraph', () => {
    const dir = work({ 'CLAUDE.md': ['`', '@crossed.md', '` prose @real.md', '- @listed.md', '', '`', '', '@after-blank.md', '', '`', '@reopened.md', '', 'later prose', '` @closed-line.md', ''].join('\n') });
    for (const name of ['crossed.md', 'real.md', 'listed.md', 'after-blank.md', 'reopened.md', 'closed-line.md']) writeFileSync(join(dir, name), `MARKER-${name}\n`);
    const r = read(dir);
    expect(carried(r)).not.toContain(join(dir, 'crossed.md')); // the span crosses the lines and hides the token like a span on one line does
    expect(carried(r)).toContain(join(dir, 'real.md')); // the prose behind the closer is scanned again
    expect(carried(r)).toContain(join(dir, 'listed.md'));
    expect(carried(r)).toContain(join(dir, 'after-blank.md')); // the blank line ended the span with its paragraph: the opener stayed an ordinary character
    expect(carried(r)).toContain(join(dir, 'reopened.md')); // a span of the second paragraph: the blank line ended the first one before it
    expect(carried(r)).toContain(join(dir, 'closed-line.md')); // the prose behind that span's closer on its own line is scanned again
    expect(r.warnings.every((w) => !w.includes('crossed.md'))).toBe(true); // hidden, so not refused either
  });
  it('(WI-45) a code span closes only on a backtick run of exactly the length of its opener: a longer or a shorter run inside does not close it, on one line and across lines, and an opener without such a closer stays an ordinary character', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    expect(imports('`` a ``` @hidden.md `` @shown.md')).toEqual(['/d/shown.md']); // the three-tick run inside a two-tick span is content
    expect(imports('` a `` @hidden.md ` @shown.md')).toEqual(['/d/shown.md']); // so is a two-tick run inside a one-tick span
    expect(imports('x ``` a `` @hidden.md ` @inner.md ``` @shown.md')).toEqual(['/d/shown.md']); // shorter runs inside a three-tick span
    expect(imports('`` @open.md ```')).toEqual(['/d/open.md']); // no run of two closes it: the opener is an ordinary character
    expect(imports('x ``` @open.md ``')).toEqual(['/d/open.md']);
    expect(imports('`` a `` @shown.md')).toEqual(['/d/shown.md']); // equal runs still close
    expect(imports(['``', 'x ``` @hidden.md', 'y `` @shown.md', ''].join('\n'))).toEqual(['/d/shown.md']); // across lines: the longer run on the second line is content
    expect(imports(['x ```', 'x `` @hidden.md', 'y ` @hidden2.md', 'z ``` @shown.md', ''].join('\n'))).toEqual(['/d/shown.md']); // shorter runs on the lines in between
    expect(imports(['``', 'x ``` @open.md', ''].join('\n'))).toEqual(['/d/open.md']); // the text ends inside the span: it never closed
    const dir = work({ 'CLAUDE.md': ['`` a ``` @hidden.md `` @shown.md', '', '``', 'x ``` @hidden2.md', 'y `` @shown2.md', ''].join('\n') });
    for (const name of ['hidden.md', 'hidden2.md', 'shown.md', 'shown2.md']) writeFileSync(join(dir, name), `MARKER-${name}\n`);
    const r = read(dir);
    expect(carried(r)).toContain(join(dir, 'shown.md'));
    expect(carried(r)).toContain(join(dir, 'shown2.md'));
    expect(carried(r)).not.toContain(join(dir, 'hidden.md'));
    expect(carried(r)).not.toContain(join(dir, 'hidden2.md'));
  });
  it('(WI-46) an escaped class member is the literal character: [\\d] is d, not a digit, and an escaped dash, caret, bracket or backslash is a member, not a range or a negation', () => {
    const covered = (rule, p) => instructions.coveredByDeny(p, [rule], { home: join(tmp.dir, 'home') });
    expect(covered('Read(//r/[\\d].md)', '/r/d.md')).toBe(true);
    expect(covered('Read(//r/[\\d].md)', '/r/5.md')).toBe(false);
    expect(covered('Read(//r/[\\w].md)', '/r/w.md')).toBe(true);
    expect(covered('Read(//r/[\\w].md)', '/r/a.md')).toBe(false);
    expect(covered('Read(//r/[\\s].md)', '/r/s.md')).toBe(true);
    expect(covered('Read(//r/[\\s].md)', '/r/ .md')).toBe(false);
    expect(covered('Read(//r/[a\\-c].md)', '/r/-.md')).toBe(true);
    expect(covered('Read(//r/[a\\-c].md)', '/r/b.md')).toBe(false); // an escaped dash is no range
    expect(covered('Read(//r/[\\^a].md)', '/r/^.md')).toBe(true);
    expect(covered('Read(//r/[\\^a].md)', '/r/b.md')).toBe(false);
    expect(covered('Read(//r/[\\]].md)', '/r/].md')).toBe(true);
    expect(covered('Read(//r/[\\\\].md)', '/r/\\.md')).toBe(true);
    expect(covered('Read(//r/[a-c\\d].md)', '/r/d.md')).toBe(true); // next to a range
    expect(covered('Read(//r/[a-c\\d].md)', '/r/b.md')).toBe(true);
    expect(covered('Read(//r/[a-c\\d].md)', '/r/7.md')).toBe(false);
    const dir = work({ 'CLAUDE.md': '- @d.md\n- @5.md\n' });
    for (const name of ['d.md', '5.md']) writeFileSync(join(dir, name), `MARKER-${name}\n`);
    const rule = `Read(/${join(dir, '[\\d].md')})`; // //abs form of the anchored project rule
    const r = read(dir, { denyFn: (p) => instructions.coveredByDeny(p, [rule], { home: join(tmp.dir, 'home') }) });
    expect(carried(r)).not.toContain(join(dir, 'd.md')); // the denied file never reaches the prompt
    expect(carried(r)).toContain(join(dir, '5.md'));
  });
  it('(WI-47) a span opened on a line stays open across later pairs: a matched pair of another length behind the opener does not close it, and the whole opener line from the opener on is inside the span until its closer', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    expect(imports(['x ` a `` b `` @hidden.md', 'c ` @shown.md', ''].join('\n'))).toEqual(['/d/shown.md']); // the pair of two does not clear the open one
    expect(imports(['x ` a ``` b ``` @hidden.md', 'c ` @shown.md', ''].join('\n'))).toEqual(['/d/shown.md']);
    expect(imports(['x ``` a ` b ` @hidden.md', 'c ``` @shown.md', ''].join('\n'))).toEqual(['/d/shown.md']);
    expect(imports(['x ` @hidden.md `` @alsohidden.md', 'c ` @shown.md', ''].join('\n'))).toEqual(['/d/shown.md']); // of two unmatched runs of different length the first holds the span
    expect(imports(['x ` @hidden.md', 'c ` @shown.md', ''].join('\n'))).toEqual(['/d/shown.md']); // the tail of the opener line itself
    expect(imports(['x @before.md ` @hidden.md', 'c ` @shown.md', ''].join('\n'))).toEqual(['/d/before.md', '/d/shown.md']); // the text before the opener stays prose
    expect(imports(['x ` a `` b `` @a.md', 'c `` @b.md `` d ` @c.md', ''].join('\n'))).toEqual(['/d/c.md']); // a second span opened on the closer line holds the same way
    expect(imports(['x ` a `` b `` @open.md', 'c', ''].join('\n'))).toEqual(['/d/open.md']); // never closed: the opener is an ordinary character and the pair is a span again
    expect(imports(['x ` a `` @hidden.md `` @shown.md', '', 'y'].join('\n'))).toEqual(['/d/shown.md']); // a blank line ends the paragraph: the line is scanned again without the span
    const dir = work({ 'CLAUDE.md': ['see ` a `` b `` @private.md', 'and ` @shown.md', ''].join('\n') });
    for (const name of ['private.md', 'shown.md']) writeFileSync(join(dir, name), `MARKER-${name}\n`);
    const r = read(dir);
    expect(carried(r)).not.toContain(join(dir, 'private.md'));
    expect(carried(r)).toContain(join(dir, 'shown.md'));
  });
  it('(WI-48) a fenced block of a CRLF or CR file closes like one of an LF file: the import behind it is read and the one inside it is not', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    for (const eol of ['\r\n', '\r', '\n']) {
      const lines = (...l) => `${l.join(eol)}${eol}`;
      expect(imports(lines('```', '@hidden.md', '```', '@shown.md')), JSON.stringify(eol)).toEqual(['/d/shown.md']);
      expect(imports(lines('~~~~', '@hidden.md', '~~~~  ', '@shown.md')), JSON.stringify(eol)).toEqual(['/d/shown.md']); // trailing blanks after the closer
      expect(imports(lines('``` js', '@hidden.md', '```', '', '    @indented.md', '', '@shown.md')), JSON.stringify(eol)).toEqual(['/d/shown.md']);
      expect(imports(lines('`` a', 'b @hidden.md ``', '@shown.md')), JSON.stringify(eol)).toEqual(['/d/shown.md']); // a span across a CRLF line break
      expect(imports(lines('```', '@open.md')), JSON.stringify(eol)).toEqual([]); // a fence that never closes hides the rest
    }
    const dir = work({ 'CLAUDE.md': ['```', '@hidden.md', '```', '- @shown.md', ''].join('\r\n') });
    for (const name of ['hidden.md', 'shown.md']) writeFileSync(join(dir, name), `MARKER-${name}\n`);
    const r = read(dir);
    expect(carried(r)).toContain(join(dir, 'shown.md'));
    expect(carried(r)).not.toContain(join(dir, 'hidden.md'));
  });
  it('(WI-49) repeated ** and **/ in a rule are matched in bounded time, and the matching is the same as before: any number of directories, a run, a brace group with ** inside', () => {
    const covered = (rule, p) => instructions.coveredByDeny(p, [rule], { home: join(tmp.dir, 'home') });
    const deep = `/${'a/'.repeat(30)}c.md`;
    const timed = (rule, p) => { const t = Date.now(); const v = covered(rule, p); return { v, ms: Date.now() - t }; };
    const stress = timed(`Read(//${'**/a/'.repeat(10)}b)`, deep); // no match at the end: every split of the 30 directories fails
    expect(stress.v).toBe(false);
    expect(stress.ms).toBeLessThan(500);
    const braced = timed(`Read(//{${'**/a/'.repeat(10)}x,y}b)`, deep);
    expect(braced.v).toBe(false);
    expect(braced.ms).toBeLessThan(500);
    const mixed = timed(`Read(//${'**/a*/**'.repeat(8)}/b)`, deep);
    expect(mixed.v).toBe(false);
    expect(mixed.ms).toBeLessThan(500);
    expect(covered(`Read(//${'**/a/'.repeat(10)}c.md)`, deep)).toBe(true); // the same shape that matches
    expect(covered('Read(//a/**/b.md)', '/a/b.md')).toBe(true); // zero directories
    expect(covered('Read(//a/**/b.md)', '/a/x/y/b.md')).toBe(true);
    expect(covered('Read(//a/**/b.md)', '/a/xb.md')).toBe(false); // whole directories only
    expect(covered('Read(//a/**/**/b.md)', '/a/b.md')).toBe(true);
    expect(covered('Read(//**/b.md)', '/b.md')).toBe(true);
    expect(covered('Read(//a/*/b.md)', '/a/x/y/b.md')).toBe(false); // * stops at a separator
    expect(covered('Read(//a/**)', '/a/x/y')).toBe(true);
    expect(covered('Read(//a/x**y)', '/a/x/q/y')).toBe(true); // ** is any run, separators included
    expect(covered('Read(//a/{p/**/q,r}/s.md)', '/a/p/m/n/q/s.md')).toBe(true);
    expect(covered('Read(//a/{p/**/q,r}/s.md)', '/a/r/s.md')).toBe(true);
    expect(covered('Read(//a/{p/**/q,r}/s.md)', '/a/p/m/s.md')).toBe(false);
  });
  it('(WI-50) a comma, a brace or an escape inside a class or an escaped brace splits and closes nothing in a brace group; a group without a top-level comma and a {1..3} range are literal; the literal reading of a group is covered too', () => {
    const covered = (rule, p) => instructions.coveredByDeny(p, [rule], { home: join(tmp.dir, 'home') });
    // the reported shape: the comma belongs to the class
    for (const name of ['a', 'b', ',', 'c']) expect(covered('Read(//repo/{[a,b],c}.md)', `/repo/${name}.md`), name).toBe(true);
    expect(covered('Read(//repo/{[a,b],c}.md)', '/repo/d.md')).toBe(false);
    expect(covered('Read(//repo/{c,[a,b]}.md)', '/repo/b.md')).toBe(true); // the class last
    expect(covered('Read(//repo/{c,[a,b]}.md)', '/repo/,.md')).toBe(true);
    expect(covered('Read(//repo/{c,[a,b]}.md)', '/repo/d.md')).toBe(false);
    // a closing brace and an opening brace inside a class
    expect(covered('Read(//repo/{[a}],c}.md)', '/repo/}.md')).toBe(true);
    expect(covered('Read(//repo/{[a}],c}.md)', '/repo/a.md')).toBe(true);
    expect(covered('Read(//repo/{[a}],c}.md)', '/repo/c.md')).toBe(true);
    expect(covered('Read(//repo/{[a}],c}.md)', '/repo/d.md')).toBe(false);
    expect(covered('Read(//repo/{[a{],c}.md)', '/repo/{.md')).toBe(true);
    expect(covered('Read(//repo/{[a{],c}.md)', '/repo/c.md')).toBe(true);
    // a ] first in the class, a leading ! or ^, a range and an escape inside the class
    expect(covered('Read(//repo/{[],x],c}.md)', '/repo/].md')).toBe(true);
    expect(covered('Read(//repo/{[],x],c}.md)', '/repo/x.md')).toBe(true);
    expect(covered('Read(//repo/{[],x],c}.md)', '/repo/,.md')).toBe(true);
    expect(covered('Read(//repo/{[!a,b],c}.md)', '/repo/a.md')).toBe(true); // the host reads the ! as a member
    expect(covered('Read(//repo/{[!a,b],c}.md)', '/repo/z.md')).toBe(true); // the gitignore text negates it
    expect(covered('Read(//repo/{[^a,b],c}.md)', '/repo/,.md')).toBe(true);
    expect(covered('Read(//repo/{[^a,b],c}.md)', '/repo/z.md')).toBe(true);
    expect(covered('Read(//repo/{[^a,b],c}.md)', '/repo/c.md')).toBe(true);
    expect(covered('Read(//repo/{[a-c,x],q}.md)', '/repo/b.md')).toBe(true);
    expect(covered('Read(//repo/{[a-c,x],q}.md)', '/repo/,.md')).toBe(true);
    expect(covered('Read(//repo/{[a-c,x],q}.md)', '/repo/d.md')).toBe(false);
    expect(covered('Read(//repo/{[a\\,b],c}.md)', '/repo/,.md')).toBe(true);
    expect(covered('Read(//repo/{[a\\,b],c}.md)', '/repo/b.md')).toBe(true);
    expect(covered('Read(//repo/{[a\\}b],c}.md)', '/repo/}.md')).toBe(true);
    expect(covered('Read(//repo/{[a\\}b],c}.md)', '/repo/c.md')).toBe(true);
    // an escaped comma or brace outside a class belongs to the alternative
    expect(covered('Read(//repo/{a\\,b,c}.md)', '/repo/a,b.md')).toBe(true);
    expect(covered('Read(//repo/{a\\,b,c}.md)', '/repo/a.md')).toBe(false);
    expect(covered('Read(//repo/{a\\,b,c}.md)', '/repo/b.md')).toBe(false);
    expect(covered('Read(//repo/{a\\,b,c}.md)', '/repo/c.md')).toBe(true);
    expect(covered('Read(//repo/{a\\}b,c}.md)', '/repo/a}b.md')).toBe(true);
    expect(covered('Read(//repo/{a\\}b,c}.md)', '/repo/c.md')).toBe(true);
    expect(covered('Read(//repo/{a\\{b,c}.md)', '/repo/a{b.md')).toBe(true);
    expect(covered('Read(//repo/{a\\{b,c}.md)', '/repo/c.md')).toBe(true);
    // nested groups with classes at every level
    expect(covered('Read(//repo/{x,{[a,b],c}}.md)', '/repo/,.md')).toBe(true);
    expect(covered('Read(//repo/{x,{[a,b],c}}.md)', '/repo/b.md')).toBe(true);
    expect(covered('Read(//repo/{x,{[a,b],c}}.md)', '/repo/c.md')).toBe(true);
    expect(covered('Read(//repo/{x,{[a,b],c}}.md)', '/repo/x.md')).toBe(true);
    expect(covered('Read(//repo/{x,{[a,b],c}}.md)', '/repo/d.md')).toBe(false);
    expect(covered('Read(//repo/{{[a,b]},c}.md)', '/repo/a.md')).toBe(false); // a comma-less inner group is literal braces: {a} is not a
    expect(covered('Read(//repo/{{[a,b]},c}.md)', '/repo/{a}.md')).toBe(true);
    expect(covered('Read(//repo/{{[a,b]},c}.md)', '/repo/c.md')).toBe(true);
    // a group without a top-level comma is literal, a range too
    expect(covered('Read(//repo/{a}.md)', '/repo/{a}.md')).toBe(true);
    expect(covered('Read(//repo/{a}.md)', '/repo/a.md')).toBe(false);
    expect(covered('Read(//repo/{[a,b]}.md)', '/repo/{a}.md')).toBe(true);
    expect(covered('Read(//repo/{[a,b]}.md)', '/repo/{,}.md')).toBe(true);
    expect(covered('Read(//repo/{[a,b]}.md)', '/repo/a.md')).toBe(false);
    expect(covered('Read(//repo/{1..3}.md)', '/repo/{1..3}.md')).toBe(true);
    expect(covered('Read(//repo/{1..3}.md)', '/repo/2.md')).toBe(false);
    // the host takes braces literally: the literal spelling of a group with commas is covered too
    expect(covered('Read(//repo/{a,b}.md)', '/repo/{a,b}.md')).toBe(true);
    expect(covered('Read(//repo/{a,b}.md)', '/repo/a.md')).toBe(true);
    expect(covered('Read(//repo/{a,b}.md)', '/repo/{a.md')).toBe(false);
    expect(covered('Read(//repo/{[a,b],c}.md)', '/repo/{b,c}.md')).toBe(true); // the class stays a class in the literal reading
    // an unclosed group keeps matching its own spelling; a class that swallows the closing brace leaves the group open
    expect(covered('Read(//repo/{a,[b}.md)', '/repo/{a,[b}.md')).toBe(true);
    expect(covered('Read(//repo/{a,[b}.md)', '/repo/[b.md')).toBe(true); // an unclosed class is a literal [ of its alternative
    expect(covered('Read(//repo/{a,[b}.md)', '/repo/c.md')).toBe(false);
    expect(covered('Read(//repo/{a,[b}c].md)', '/repo/{a,b}c].md')).toBe(false);
    expect(covered('Read(//repo/{a,[b}c].md)', '/repo/{a,}.md')).toBe(true);
    expect(covered('Read(//repo/{a,b.md)', '/repo/{a,b.md')).toBe(true);
    // the real pre-read: an import the combined rule covers never reaches the prompt
    const dir = work({ 'CLAUDE.md': '- @a.md\n- @b.md\n- @c.md\n- @d.md\n' });
    for (const name of ['a.md', 'b.md', 'c.md', 'd.md']) writeFileSync(join(dir, name), `MARKER-${name}\n`);
    const rule = `Read(/${join(dir, '{[a,b],c}.md')})`; // //abs form of the anchored project rule
    const r = read(dir, { denyFn: (p) => instructions.coveredByDeny(p, [rule], { home: join(tmp.dir, 'home') }) });
    expect(carried(r)).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'd.md')]);
    // bounded work: many nested groups with classes parse and match in bounded time
    const t0 = Date.now();
    const nested = `{${'x,{[a,b],'.repeat(20)}q${'}'.repeat(20)}}`;
    expect(covered(`Read(//repo/${nested}.md)`, '/repo/zzz.md')).toBe(false);
    expect(Date.now() - t0).toBeLessThan(500);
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
  it('(WI-58) the import scan reads the block structure the way the host lexer reads it, shape by shape: the table holds the neighbors of the reviewed shapes (nesting of quotes, items and fences, lazy lines, tabs, fence lengths and kinds, html blocks, definitions, spans) with the verdict of the host for each', () => {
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
      ['fence opener with a backtick in the info', '``` a`b\n@p.md\n', true],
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
    // is the machine rules chain, an import of it from inside is refused, whichever route names it.
    const viaLink = work({ 'real/CLAUDE.md': 'MARKER-OUT-wi62\n', 'real/proj/CLAUDE.md': '- @../CLAUDE.md\n' });
    symlinkSync(join(viaLink, 'real', 'proj'), join(viaLink, 'door'));
    const r = read(join(viaLink, 'door'));
    expect(carried(r)).toContain(join(viaLink, 'real', 'CLAUDE.md')); // as a chain file above the task directory
    expect(carried(r).filter((f) => f === join(viaLink, 'real', 'CLAUDE.md')).length).toBe(1);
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
  it('(WI-65) a deny rule covers the ancestor directories of a candidate like the host judges them: a one-star rule, a directory with and without the slash, case, the home and the double-slash forms, a symlink spelling, and every settings source', () => {
    const home = join(tmp.dir, 'home');
    const anchored = (rule, dir) => settings.anchorProjectRulesFor('linux', rule, dir);
    const covered = (rule, p, dir = '/w') => instructions.coveredByDeny(p, anchored(rule, dir), { home, platform: 'linux' });
    expect(covered('Read(private/*)', '/w/private/sub/notes.md')).toBe(true);
    expect(covered('Read(private/*)', '/w/private/a/b/c/notes.md')).toBe(true);
    expect(covered('Read(private/*)', '/w/private/n.md')).toBe(true);
    expect(covered('Read(private/*)', '/w/privatex/sub/notes.md')).toBe(false);
    expect(covered('Read(private/*)', '/w/other/sub/notes.md')).toBe(false);
    expect(covered('Read(/private/*)', '/w/private/sub/notes.md')).toBe(true);
    expect(covered('Read(./private/*)', '/w/private/sub/notes.md')).toBe(true);
    expect(covered('Read(private/sub/*)', '/w/private/sub/deep/notes.md')).toBe(true);
    expect(covered('Read(private/sub/*)', '/w/private/other/deep/notes.md')).toBe(false);
    expect(covered('Read(private/)', '/w/private/sub/notes.md')).toBe(true);
    expect(covered('Read(private)', '/w/private/sub/notes.md')).toBe(true);
    expect(covered('Read(private/**)', '/w/private/sub/notes.md')).toBe(true);
    expect(covered('Read(private/**)', '/w/private')).toBe(true);
    expect(covered('Read(Private/*)', '/w/private/sub/notes.md')).toBe(true); // the host judges the letter case loosely
    expect(covered('Read(private/*)', '/w/PRIVATE/Sub/notes.md')).toBe(true);
    expect(covered('Read(//w/private/*)', '/w/private/sub/notes.md')).toBe(true);
    expect(covered('Read(//w/private/*)', '/w/other/private/sub/notes.md')).toBe(false);
    expect(covered('Read(//w/private)', '/w/private/sub/notes.md')).toBe(true);
    expect(covered('Read(~/vault/*)', `${home}/vault/sub/notes.md`)).toBe(true);
    expect(covered('Read(~/vault/*)', `${home}/other/sub/notes.md`)).toBe(false);
    expect(covered('Read(secrets)', '/w/a/b/secrets/sub/notes.md')).toBe(true); // a bare name matches at any depth
    expect(covered('Read(//secrets)', '/w/a/b/secrets/sub/notes.md')).toBe(true); // so does a double-slash rule of one name: the host reads it like gitignore
    expect(covered('Read(//secrets/**)', '/w/a/secrets/notes.md')).toBe(true);
    expect(covered('Read(//secrets)', '/w/a/secretsx/notes.md')).toBe(false);
    expect(covered('Read(secrets/*)', '/w/a/secrets/sub/notes.md')).toBe(true); // a single directory segment before the star is carried in the any-depth form too
    expect(covered('Read(a/secrets/*)', '/w/x/a/secrets/sub/notes.md')).toBe(false); // a longer relative rule is anchored
    // The whole pre-read: the import is dropped for each spelling of the rule, in every settings source.
    for (const rule of ['Read(private/*)', 'Read(private/)', 'Read(private)', 'Read(private/**)', 'Read(./private/*)', 'Read(Private/*)']) {
      const dir = work({ 'CLAUDE.md': '- @private/sub/notes.md\n- @pub/notes.md\n', 'private/sub/notes.md': 'MARKER-PRIV-wi65\n', 'pub/notes.md': 'MARKER-PUB-wi65\n' });
      const r = read(dir, { denyFn: (p) => instructions.coveredByDeny(p, anchored(rule, dir), { home }) });
      expect(carried(r), rule).not.toContain(join(dir, 'private/sub/notes.md'));
      expect(carried(r), rule).toContain(join(dir, 'pub/notes.md'));
    }
    const dir = work({ 'CLAUDE.md': '- @private/sub/notes.md\n- @pub/notes.md\n', 'private/sub/notes.md': 'MARKER-PRIV-wi65\n', 'pub/notes.md': 'MARKER-PUB-wi65\n' });
    for (const name of ['settings.json', 'settings.local.json']) {
      const file = join(dir, name);
      writeFileSync(file, JSON.stringify({ permissions: { deny: ['Read(private/*)'], ask: ['Read(private/*)'] } }));
      const lists = {
        project: settings.projectRestrictions([{ file, dirs: [dir] }], dir, 'linux'),
        user: settings.userRestrictions(file, dir, 'linux'),
        managed: settings.managedRestrictions(file, dir, 'linux'),
      };
      for (const [source, list] of Object.entries(lists)) {
        for (const kind of ['deny', 'ask']) {
          expect(instructions.coveredByDeny(join(dir, 'private/sub/notes.md'), list[kind], { home }), `${name} ${source} ${kind}`).toBe(true);
          expect(instructions.coveredByDeny(join(dir, 'pub/notes.md'), list[kind], { home }), `${name} ${source} ${kind}`).toBe(false);
        }
      }
    }
    // A symlink spelling: the link to a denied directory is judged by its logical and its physical path.
    const linked = work({ 'CLAUDE.md': '- @via/sub/notes.md\n', 'private/sub/notes.md': 'MARKER-VIA-wi65\n' });
    symlinkSync(join(linked, 'private'), join(linked, 'via'));
    const byPhysical = read(linked, { denyFn: (p) => instructions.coveredByDeny(p, anchored('Read(private/*)', linked), { home }) });
    expect(carried(byPhysical)).not.toContain(join(linked, 'private/sub/notes.md'));
    expect(carried(byPhysical).filter((f) => f.endsWith('notes.md'))).toEqual([]);
    const byLogical = read(linked, { denyFn: (p) => instructions.coveredByDeny(p, anchored('Read(via/*)', linked), { home }) });
    expect(carried(byLogical).filter((f) => f.endsWith('notes.md'))).toEqual([]);
  });
  it('(WI-66) an inline code span is read like the Markdown lexer of the host reads it: an escaped backtick is no opener, runs pair by length, a span hides its token, and the other inline constructs hide or keep a token as the lexer does', () => {
    const imports = (text) => instructions.instructionImports(text, '/d', '/h');
    // An escaped backtick opens nothing: the real span after it hides its token, the one after the span is prose.
    expect(imports('x \\` literal ` @hidden.md ` @shown.md\n')).toEqual(['/d/shown.md']);
    expect(imports('x \\` @shown.md\n')).toEqual(['/d/shown.md']);
    expect(imports('`a` @shown.md `b`\n')).toEqual(['/d/shown.md']);
    expect(imports('`` a ` @hidden.md `` @shown.md\n')).toEqual(['/d/shown.md']); // the run of two closes on a run of two
    expect(imports('` a `` @shown.md `\n')).toEqual([]); // a run of two does not close a run of one
    expect(imports('`` @hidden.md `\n')).toEqual(['/d/hidden.md']); // no closing run of two: the backticks are text
    expect(imports('\\\\` @hidden.md ` @shown.md\n')).toEqual(['/d/shown.md']); // an escaped backslash leaves the backtick an opener
    expect(imports('\\\\\\` @shown.md ` @also.md\n')).toEqual(['/d/shown.md', '/d/also.md']);
    expect(imports('`a\\` @shown.md` @other.md\n')).toEqual(['/d/shown.md`', '/d/other.md']); // a backslash inside a span is no escape: the span ends at the next backtick
    // A span stays inside its paragraph: a blank line ends the search for the closing run.
    expect(imports('` @a.md\n\n@b.md `\n')).toEqual(['/d/a.md', '/d/b.md']);
    expect(imports('` @hidden.md\n@hidden2.md `\n')).toEqual([]);
    // Other inline constructs.
    expect(imports('x <!-- @hidden.md --> @shown.md\n')).toEqual(['/d/shown.md']);
    expect(imports('x <a href="@hidden.md"> @shown.md\n')).toEqual(['/d/shown.md']);
    expect(imports('x <https://x.example/@hidden.md> @shown.md\n')).toEqual(['/d/shown.md']);
    expect(imports('x [label](@hidden.md) @shown.md\n')).toEqual(['/d/shown.md']);
    expect(imports('x [label](x.md "@hidden.md") @shown.md\n')).toEqual(['/d/shown.md']);
    expect(imports('**@a.md** and _@b.md_\n')).toEqual(['/d/a.md', '/d/b.md']);
    expect(imports('[x][ref] @a.md\n\n[ref]: r.md\n')).toEqual(['/d/a.md']);
    expect(imports('\\@a.md @b.md\n')).toEqual(['/d/b.md']);
    expect(imports('a\\*b @c.md\n')).toEqual(['/d/c.md']);
  });
  it('(WI-67) the inline reading stays bounded on text that offers a link at every step: many paragraphs of unclosed link openers are read in bounded time and import nothing past the work budget', () => {
    const paragraph = '[a]('.repeat(2000);
    const body = `${Array.from({ length: 40 }, () => paragraph).join('\n\n')}\n\n@tail.md\n`; // about 320 KB
    const t0 = Date.now();
    const found = instructions.instructionImports(body, '/d', '/h');
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(found.length).toBeLessThanOrEqual(1);
    expect(instructions.instructionImports('[a](x.md) @b.md\n', '/d', '/h')).toEqual(['/d/b.md']); // a well-formed link is read as before
  });
  it('(WI-26) the pre-read opens the validated resolved target: a queue link retargeted after the validation cannot smuggle the new target in', () => {
    const dir = work({ 'CLAUDE.md': '- @link.md\n' });
    writeFileSync(join(dir, 'plain.md'), 'MARKER-PLAIN-WI26\n');
    writeFileSync(join(dir, 'secret.md'), 'MARKER-SECRET-WI26\n');
    symlinkSync(join(dir, 'plain.md'), join(dir, 'link.md'));
    let swapped = false;
    const r = read(dir, { askFn: (p) => { if (!swapped && p === join(dir, 'plain.md')) { swapped = true; rmSync(join(dir, 'link.md')); symlinkSync(join(dir, 'secret.md'), join(dir, 'link.md')); } return false; } });
    expect(swapped).toBe(true); // the probe ran between the validation and the open, like a concurrent retarget would
    const text = r.entries.map((e) => e.text).join('\n');
    expect(text).toContain('MARKER-PLAIN-WI26'); // the validated target is what is read
    expect(text).not.toContain('MARKER-SECRET-WI26'); // the retargeted link is not followed
  });
  it('(WI-27) the opened descriptor is judged against the validated file: a file replaced after the validation is refused with its own line, the rest is still carried', () => {
    const dir = work({ 'CLAUDE.md': '- @notes.md\n- @kept.md\n' });
    writeFileSync(join(dir, 'notes.md'), 'MARKER-NOTES-WI27\n');
    writeFileSync(join(dir, 'kept.md'), 'MARKER-KEPT-WI27\n');
    writeFileSync(join(dir, 'other.md'), 'MARKER-OTHER-WI27\n');
    let swapped = false;
    const r = read(dir, { denyFn: (p) => { if (!swapped && p === join(dir, 'notes.md')) { swapped = true; renameSync(join(dir, 'other.md'), join(dir, 'notes.md')); } return false; } });
    expect(swapped).toBe(true); // the probe ran between the validation and the open, like a concurrent replacement would
    const text = r.entries.map((e) => e.text).join('\n');
    expect(text).toContain('MARKER-KEPT-WI27');
    expect(text).not.toContain('MARKER-OTHER-WI27'); // the replacement is not read
    expect(r.warnings.some((w) => w.includes(join(dir, 'notes.md')) && w.includes('no longer resolves'))).toBe(true);
  });
  it('(WI-28) the opened descriptor confirms its location, not only its identity: a descriptor opened on a link that resolves elsewhere refuses although device and inode match the validated file', () => {
    const dir = work({});
    writeFileSync(join(dir, 'target.md'), 'MARKER-LOCATION-WI28\n');
    symlinkSync(join(dir, 'target.md'), join(dir, 'door.md'));
    const warnings = [];
    const text = instructions.readInstructionFile(join(dir, 'door.md'), warnings, statSync(join(dir, 'target.md')));
    expect(text).toBeNull(); // the descriptor lies under the target, the validated path is the link
    expect(warnings.some((w) => w.includes(join(dir, 'door.md')) && w.includes('no longer resolves'))).toBe(true);
    const straight = [];
    expect(instructions.readInstructionFile(join(dir, 'target.md'), straight, statSync(join(dir, 'target.md')))).toContain('MARKER-LOCATION-WI28'); // the validated file itself still carries
    expect(straight).toEqual([]);
  });
  it('(WI-29) a line that closes an open span and opens a second one behind it keeps the closed part hidden when the second span never closes: the tokens of the closed span surface neither at once nor on the re-scan', () => {
    expect(instructions.instructionImports(['`', 'x', '@inside.md ` tail `', ''].join('\n'), '/d', '/h')).toEqual([]);
    expect(instructions.instructionImports(['`', 'x', '@inside.md ` tail `', '@after.md', ''].join('\n'), '/d', '/h')).toEqual(['/d/after.md']);
    expect(instructions.instructionImports(['`', 'x', '@inside.md ` tail', ''].join('\n'), '/d', '/h')).toEqual([]); // no closer: the whole line stays inside the span
  });
  it('(WI-30) a deny or ask rule is judged on the requested path as well as on the resolved one: an import whose queue name a user deny covers is refused although the resolved name is not', () => {
    const dir = work({ 'CLAUDE.md': '- @door.md\n' });
    writeFileSync(join(dir, 'plain.md'), 'MARKER-PLAIN-WI30\n');
    symlinkSync(join(dir, 'plain.md'), join(dir, 'door.md'));
    const deny = [`Read(//${join(dir, 'door.md').replace(/^\/+/, '')})`];
    const r = read(dir, { userDenyFn: (p) => instructions.coveredByDeny(p, deny, { home: join(tmp.dir, 'home') }) });
    expect(carried(r)).toEqual([join(dir, 'CLAUDE.md')]);
    expect(r.warnings.some((w) => w.includes(join(dir, 'door.md')) && w.includes('user deny rule'))).toBe(true);
  });
  it('(WI-31) only a Read rule with a path covers a read of the pre-read: an Edit or Write path rule protects no read (the host judges an Edit rule at edit time and a Write path rule matches nothing), a bare Read and Read(*) still cover everything', () => {
    expect(instructions.coveredByDeny('/h/.claude/rules/x.md', ['Edit(~/.claude/**)'], { home: '/h' })).toBe(false);
    expect(instructions.coveredByDeny('/w/docs/a.md', ['Write(/docs/**)'])).toBe(false);
    expect(instructions.coveredByDeny('/w/docs/a.md', ['MultiEdit(/docs/**)'])).toBe(false);
    expect(instructions.coveredByDeny('/anywhere/x.md', ['Read'])).toBe(true);
    expect(instructions.coveredByDeny('/anywhere/x.md', ['Read(*)'])).toBe(true);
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
  it('(WI-68) a rule of thousands of stars is matched without recursion: the import it names is refused for the project, user and managed lists, deny and ask alike, and a path it does not name still passes', () => {
    const home = join(tmp.dir, 'home');
    for (const rule of [`Read(//${'*'.repeat(8000)}private/x.md)`, `Read(//${'**/'.repeat(8000)}private/x.md)`, `Read(//w/pri${'*'.repeat(8000)}vate/x.md)`]) {
      expect(instructions.coveredByDeny('/w/private/x.md', [rule], { home, platform: 'linux' }), rule.slice(0, 20)).toBe(true);
      expect(instructions.coveredByDeny('/w/public/y.md', [rule], { home, platform: 'linux' }), rule.slice(0, 20)).toBe(false);
    }
    const rule = `Read(//${'*'.repeat(8000)}private/x.md)`;
    for (const name of ['denyFn', 'askFn', 'userDenyFn', 'userAskFn', 'managedDenyFn', 'managedAskFn']) {
      const dir = work({ 'CLAUDE.md': '- @private/x.md\n- @pub/x.md\n', 'private/x.md': 'MARKER-PRIV-wi68\n', 'pub/x.md': 'MARKER-PUB-wi68\n' });
      const r = read(dir, { [name]: (p) => instructions.coveredByDeny(p, [rule], { home }) });
      expect(carried(r), name).not.toContain(join(dir, 'private/x.md'));
      expect(carried(r), name).toContain(join(dir, 'pub/x.md'));
    }
  });
  it('(WI-69) the patterns that make a backtracking matcher blow up are judged in one pass with the exact answer: star-letter runs, repeated double-star directories, long runs of classes, many brace groups, nesting up to the limit, and a rule beyond the step budget counts as covered', () => {
    const judge = (pattern, path) => instructions.coveredByDeny(path, [`Read(//${pattern})`], { platform: 'linux', home: '/h' });
    const started = Date.now();
    expect(judge(`w/${'*a'.repeat(30)}b`, `/w/${'a'.repeat(50)}`)).toBe(false);
    expect(judge(`w/${'*a'.repeat(30)}b`, `/w/${'a'.repeat(50)}b`)).toBe(true);
    expect(judge(`w/${'**/'.repeat(500)}x.md`, '/w/a/b/c/x.md')).toBe(true);
    expect(judge(`w/${'**/'.repeat(500)}x.md`, '/w/a/b/c/y.md')).toBe(false);
    expect(judge(`w/${'**/'.repeat(6000)}x.md`, '/w/a/b/c/x.md')).toBe(true);
    expect(judge(`w/${'**/'.repeat(6000)}x.md`, '/w/a/b/c/y.md')).toBe(false);
    expect(judge(`w/${'*/**/'.repeat(300)}x.md`, `/w/${'a/'.repeat(400)}x.md`)).toBe(true);
    expect(judge(`w/${'*/**/'.repeat(300)}x.md`, `/w/${'a/'.repeat(200)}x.md`)).toBe(false);
    expect(judge(`w/${'[ab]'.repeat(8000)}`, `/w/${'a'.repeat(8000)}`)).toBe(true);
    expect(judge(`w/${'[ab]'.repeat(8000)}`, `/w/${'a'.repeat(7999)}c`)).toBe(false);
    expect(judge(`w/[${'abcdefghij'.repeat(800)}]q`, '/w/aq')).toBe(true);
    expect(judge(`w/[${'abcdefghij'.repeat(800)}]q`, '/w/zq')).toBe(false);
    expect(judge(`w/${'{a,b}'.repeat(500)}`, `/w/${'ab'.repeat(250)}`)).toBe(true);
    expect(judge(`w/${'{a,b}'.repeat(500)}`, `/w/${'ab'.repeat(250)}c`)).toBe(false);
    expect(judge(`w/${'{a,'.repeat(10)}z${'}'.repeat(10)}`, '/w/z')).toBe(true);
    expect(judge(`w/${'{a,'.repeat(10)}z${'}'.repeat(10)}`, '/w/q')).toBe(false);
    expect(judge(`w/${'{a,'.repeat(65)}z${'}'.repeat(65)}`, '/w/q')).toBe(true); // nesting beyond the limit cannot be read: covered
    expect(judge(`w/${'{a,'.repeat(3000)}z${'}'.repeat(3000)}`, '/w/q')).toBe(true);
    expect(judge(`w/${'*a'.repeat(3000)}b`, `/w/${'a'.repeat(4000)}`)).toBe(true); // beyond the step budget: covered, not guessed
    expect(judge(`w/${'['.repeat(20000)}`, '/w/q')).toBe(true); // a rule too large to read
    expect(Date.now() - started).toBeLessThan(20000);
  });
  it('(WI-70) whatever the rule list holds that cannot be judged covers the path: a list that is no list, a rule that is no text, a Read rule that does not parse, a failing option, while a class out of order and the rules of other tools cover nothing', () => {
    const home = join(tmp.dir, 'home');
    const covered = (rules, p = '/w/a/x.md') => instructions.coveredByDeny(p, rules, { home, platform: 'linux' });
    expect(covered(undefined)).toBe(true);
    expect(covered(null)).toBe(true);
    expect(covered('Read(//w/**)')).toBe(true);
    expect(covered({ length: 0 })).toBe(true);
    expect(covered([42])).toBe(true);
    expect(covered([null])).toBe(true);
    expect(covered([{ rule: 'Read' }])).toBe(true);
    expect(covered(['Read(//w/other/**)', 7])).toBe(true);
    expect(covered(['Read(//w/other/**'])).toBe(true);
    expect(covered(['Read (//w/other/**)'])).toBe(true);
    expect(covered([' Read(//w/a/**) '])).toBe(true); // surrounding blanks do not hide the rule
    expect(covered(['Read(//w/a/\n**)'])).toBe(false);
    expect(covered(['Read(//w/[z-a]/x.md)'])).toBe(false); // a class out of order never matches (the host reading)
    expect(covered(['Read(//w/[z-a]/x.md)', 'Read(//w/a/x.md)'])).toBe(true);
    expect(covered(['Bash(git push:*)', 'WebFetch', 'Edit(//w/a/**)', 'ReadMcpResource'])).toBe(false); // other tools: nothing to judge
    expect(covered([])).toBe(false);
    expect(covered(['Read(~/vault/**)'], '/w/a/x.md')).toBe(false);
    expect(instructions.coveredByDeny('/w/a/x.md', ['Read(//w/other/**)'], { get home() { throw new Error('injected'); } })).toBe(true); // an option that fails
    expect(instructions.coveredByDeny({ toString() { throw new Error('injected'); } }, ['Read(//w/other/**)'], { home })).toBe(true); // a path that cannot be read
    const hostile = [];
    Object.defineProperty(hostile, 0, { get() { throw new Error('injected'); } });
    expect(instructions.coveredByDeny('/w/a/x.md', hostile, { home })).toBe(true); // a list that fails when it is read
  });
  it('(WI-71) a rule predicate of the caller that throws, answers with no plain false or is no function covers the path: every file is refused, with one line, and a predicate that throws for one file refuses that file only', () => {
    const names = ['denyFn', 'askFn', 'userDenyFn', 'userAskFn', 'managedDenyFn', 'managedAskFn'];
    for (const name of names) {
      for (const [label, predicate] of [['throws', () => { throw new RangeError('injected'); }], ['undefined', () => undefined], ['truthy text', () => 'no'], ['not a function', 'deny everything']]) {
        const dir = work({ 'CLAUDE.md': '- @imp.md\n', 'imp.md': 'MARKER-IMP-wi71\n' });
        const r = read(dir, { [name]: predicate });
        expect(carried(r), `${name} ${label}`).toEqual([]);
        expect(r.warnings.some((w) => w.includes(join(dir, 'CLAUDE.md'))), `${name} ${label}`).toBe(true);
      }
      const dir = work({ 'CLAUDE.md': '- @imp.md\n- @ok.md\n', 'imp.md': 'MARKER-IMP-wi71\n', 'ok.md': 'MARKER-OK-wi71\n' });
      const only = read(dir, { [name]: (p) => { if (p.endsWith('imp.md')) throw new RangeError('injected'); return false; } });
      expect(carried(only), name).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'ok.md')]);
      expect(only.warnings.some((w) => w.includes(join(dir, 'imp.md'))), name).toBe(true);
      const none = read(dir, { [name]: null });
      expect(carried(none), name).toEqual([join(dir, 'CLAUDE.md'), join(dir, 'imp.md'), join(dir, 'ok.md')]); // no predicate: no rule of that source
    }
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
    }
  });
  it('(WI-73) a failure of the Markdown reading takes no import from the file, a failure of the home directory takes none either and refuses a rule that names it, and the file itself keeps its place', () => {
    const notes = [];
    expect(instructions.instructionImports({ replace() { throw new RangeError('injected'); } }, '/d', '/h', 'linux', notes)).toEqual([]);
    expect(notes.length).toBe(1);
    const patched = loadPatched([[require('node:os'), 'homedir', () => () => { throw new Error('no home'); }]]);
    const dir = work({ 'CLAUDE.md': '- @~/x.md\n- @a.md\n', 'a.md': 'MARKER-A-wi73\n' });
    const r = patched.projectInstructions(dir, { configDir: join(tmp.dir, 'cfg'), area: [dir], totalLimit: null });
    expect(r.entries.map((e) => e.file).filter((f) => f.startsWith(dir))).toEqual([join(dir, 'CLAUDE.md')]);
    expect(r.warnings.some((w) => w.includes(join(dir, 'CLAUDE.md')) && w.includes('imports could not be read'))).toBe(true);
    expect(patched.coveredByDeny('/w/a.md', ['Read(~/vault/**)'], { platform: 'linux' })).toBe(true); // a rule that needs the home, without one
    expect(patched.coveredByDeny('/w/a.md', ['Read(//w/z/**)'], { platform: 'linux' })).toBe(false); // a rule that does not
  });
  it('(WI-74) a settings file whose permissions block, list or rule has a shape that cannot be judged refuses the start for the project, user and managed source; a blank rule and an allow list of any shape do not', () => {
    const dir = work({});
    const sources = (file) => [
      ['project', () => settings.projectRestrictions([{ file, dirs: [dir] }], dir, 'linux')],
      ['user', () => settings.userRestrictions(file, dir, 'linux')],
      ['managed', () => settings.managedRestrictions(file, dir, 'linux')],
    ];
    const bad = [{ permissions: 'x' }, { permissions: [] }, { permissions: null }, { permissions: { deny: {} } }, { permissions: { deny: [1] } }, { permissions: { ask: [null] } }, { permissions: { deny: ['Read(a)', {}] } }, { permissions: { ask: 5 } }, { permissions: { deny: true } }, { permissions: { ask: [['Read(a)']] } }];
    for (const body of bad) {
      const file = join(dir, 'settings.json');
      writeFileSync(file, JSON.stringify(body));
      for (const [source, load] of sources(file)) expect(load, `${source} ${JSON.stringify(body)}`).toThrow(/settings file .* (permissions block|deny|ask)/);
    }
    for (const body of [{}, { permissions: {} }, { permissions: { deny: ' ' } }, { permissions: { deny: ['  ', 'Read(/a/**)'] } }, { permissions: { allow: [1, {}] } }, { permissions: { allow: 'WebFetch', deny: 'Read(/a/**)' } }]) {
      const file = join(dir, 'settings.json');
      writeFileSync(file, JSON.stringify(body));
      for (const [source, load] of sources(file)) expect(load, `${source} ${JSON.stringify(body)}`).not.toThrow();
    }
  });
  it('(WI-75) a rule with a line break is anchored like any other, and a relative rule is anchored on the physical path of a directory that does not exist yet behind a link', () => {
    const rules = settings.anchorProjectRulesFor('linux', 'Read(a\nb)', '/w');
    expect(rules).toEqual(['Read(//w/a\nb)', 'Read(//w/**/a\nb)']);
    expect(instructions.coveredByDeny('/w/a\nb', rules, { platform: 'linux' })).toBe(true);
    expect(instructions.coveredByDeny('/w/c', rules, { platform: 'linux' })).toBe(false);
    const base = work({});
    const link = join(tmp.dir, `link-wi75-${counter}`);
    symlinkSync(base, link);
    const anchored = settings.anchorProjectRulesFor('linux', 'Read(/private/*)', join(link, 'missing'));
    expect(anchored).toEqual([`Read(//${join(realpathSync(base), 'missing', 'private', '*').slice(1)})`]);
    const covered = (p) => instructions.coveredByDeny(p, anchored, { platform: 'linux' });
    expect(covered(join(realpathSync(base), 'missing', 'private', 'sub', 'n.md'))).toBe(true);
    // A tilde that is not followed by a slash is no home form: the rule is relative like any other, so it is anchored and not left to be skipped.
    const tilde = settings.anchorProjectRulesFor('linux', 'Read(~x.md)', '/w');
    expect(tilde).toEqual(['Read(//w/~x.md)', 'Read(//w/**/~x.md)']);
    expect(instructions.coveredByDeny('/w/sub/~x.md', tilde, { platform: 'linux' })).toBe(true);
    expect(instructions.coveredByDeny('/w/sub/x.md', tilde, { platform: 'linux' })).toBe(false);
  });
  it('(WI-76) the automaton judges like a plain regular expression of the same rule: 6000 random rules of stars, double stars, directory runs, single characters and classes against random paths, the path and every directory above it', () => {
    let seed = 20261206;
    const rnd = (n) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
    const atoms = ['a', 'b', '/', '/', '*', '**', '**/', '?', '[ab]', '*', 'a', '/**'];
    // The reference reads the rule text itself: **/ any number of whole directories, ** any run, * a run without a separator.
    const toRegex = (rule) => {
      let source = '';
      for (let i = 0; i < rule.length; i++) {
        if (rule.startsWith('**/', i)) { source += '(?:[^/]*/)*'; i += 2; } else if (rule.startsWith('**', i)) { source += '.*'; i += 1; } else if (rule[i] === '*') source += '[^/]*';
        else if (rule[i] === '?') source += '[^/]';
        else if (rule[i] === '[') { source += '[ab]'; i += 3; } else source += rule[i].replace(/[.+^${}()|\\]/g, '\\$&');
      }
      return new RegExp(`^${source}$`, 's');
    };
    const directories = (path) => {
      const all = [path];
      for (let i = 1; i < path.length; i++) if (path[i] === '/' && /[^/]/.test(path.slice(0, i))) all.push(path.slice(0, i));
      return all;
    };
    let agreed = 0;
    let covered = 0;
    for (let n = 0; n < 6000; n++) {
      let rule = 'w/';
      for (let k = 1 + rnd(7); k > 0; k--) rule += atoms[rnd(atoms.length)];
      let path = '/w';
      for (let k = 1 + rnd(5); k > 0; k--) path += `/${['a', 'b', 'ab', 'ba', '', 'aab'][rnd(6)]}`;
      const rules = rule.length > 3 && rule.endsWith('/**') ? [rule, rule.slice(0, -3)] : [rule];
      const expected = rules.some((r) => directories(path).some((d) => toRegex(`/${r}`).test(d)));
      const actual = instructions.coveredByDeny(path, [`Read(//${rule})`], { platform: 'linux', home: '/h' });
      expect(actual, `${rule} ${path}`).toBe(expected);
      agreed += 1;
      if (expected) covered += 1;
    }
    expect(agreed).toBe(6000);
    expect(covered).toBeGreaterThan(300); // both answers are exercised
    expect(covered).toBeLessThan(5700);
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
    expect(instructions.pathWithin('C:\\rep\\n.md', 'C:\\repo', 'win32')).toBe(false);
    expect(instructions.pathWithin('C:\\repox\\n.md', 'C:\\repo', 'win32')).toBe(false);
    expect(instructions.pathWithin('/t/n.md', '/t', 'linux')).toBe(true);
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
  // The carried rules a Windows worker anchors, judged against the backslash paths the pre-read
  // resolves (the platform is passed, so Linux can judge the Windows spelling).
  const winRules = (...rules) => rules.flatMap((rule) => settings.anchorProjectRulesFor('win32', rule, 'C:\\repo'));
  const winCovered = (path, rules, extra = {}) => instructions.coveredByDeny(path, rules, { platform: 'win32', home: 'C:\\Users\\me', ...extra });
  it('(WI-39) a deny rule anchored on a Windows worker covers the resolved backslash path: the anchor and the judged path meet in one spelling, letter case and separator style do not matter, a sibling directory does not match', () => {
    const rules = winRules('Read(private/**)', 'Read(/vault/*.md)');
    expect(rules).toContain('Read(//C:/repo/private/**)');
    for (const path of ['C:\\repo\\private\\notes.md', 'c:\\REPO\\Private\\notes.md', 'C:/repo/private/notes.md', 'C:\\repo\\private\\a\\b\\c.md', 'C:\\repo\\.\\x\\..\\private\\n.md', '\\\\?\\C:\\repo\\private\\n.md', 'C:\\repo\\vault\\n.md']) {
      expect(winCovered(path, rules), path).toBe(true);
    }
    for (const path of ['C:\\repo\\public\\notes.md', 'C:\\repository\\private\\notes.md', 'D:\\repo\\private\\notes.md', 'C:\\repo\\vault\\sub\\n.md']) {
      expect(winCovered(path, rules), path).toBe(false);
    }
  });
  it('(WI-40) the any-depth forms, the home form and hand-written backslash rules of a Windows worker cover the backslash paths too, in the ask list as well', () => {
    expect(winCovered('C:\\repo\\a\\secrets\\k.md', winRules('Read(secrets/**)'))).toBe(true);
    expect(winCovered('C:\\repo\\a\\b\\.env.md', winRules('Read(*.env.md)'))).toBe(true);
    expect(winCovered('C:\\Users\\me\\.ssh\\id.md', ['Read(~/.ssh/**)'])).toBe(true);
    expect(winCovered('C:\\Users\\other\\.ssh\\id.md', ['Read(~/.ssh/**)'])).toBe(false);
    expect(winCovered('C:\\Users\\me\\.ssh\\id.md', ['Read(~\\.ssh\\**)'])).toBe(true);
    expect(winCovered('C:\\repo\\private\\n.md', ['Read(//C:\\repo\\private\\**)'])).toBe(true);
    expect(winCovered('C:\\repo\\private\\n.md', ['Read(//c:/repo/private/**)'])).toBe(true);
    expect(winCovered('\\\\srv\\share\\priv\\n.md', ['Read(//srv/share/priv/**)'])).toBe(true);
    expect(winCovered('\\\\srv\\share\\priv\\n.md', ['Read(\\\\srv\\share\\priv\\**)'])).toBe(true);
    expect(winCovered('C:\\repo\\private\\n.md', ['Read'])).toBe(true);
    expect(winCovered('C:\\repo\\a.md', ['Edit(//C:/repo/**)'])).toBe(false);
    expect(winCovered('C:\\repo\\private\\n.md', ['Read(!//C:/repo/private/**)'])).toBe(false);
    expect(winCovered('C:\\repo\\a{1}.md', ['Read(//C:/repo/a\\{1\\}.md)'])).toBe(true); // a backslash before a glob character stays an escape
  });
  it('(WI-41) the POSIX matching: the host judges the path case-insensitively, a backslash is the escape, the home and the anchored forms match as before', () => {
    expect(instructions.coveredByDeny('/w/private/n.md', ['Read(//w/private/**)'], { platform: 'linux' })).toBe(true);
    expect(instructions.coveredByDeny('/w/Private/n.md', ['Read(//w/private/**)'], { platform: 'linux' })).toBe(true);
    expect(instructions.coveredByDeny('/w/a*b', ['Read(//w/a\\*b)'], { platform: 'linux' })).toBe(true);
    expect(instructions.coveredByDeny('/w/axb', ['Read(//w/a\\*b)'], { platform: 'linux' })).toBe(false);
    expect(instructions.coveredByDeny('/h/.ssh/id.md', ['Read(~/.ssh/**)'], { platform: 'linux', home: '/h' })).toBe(true);
    expect(settings.anchorProjectRulesFor('linux', 'Read(private/**)', '/w')).toEqual(['Read(//w/private/**)', 'Read(//w/**/private/**)']);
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
