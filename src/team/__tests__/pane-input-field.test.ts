import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { PaneInputField } from '../pane-input-field.js';
import { inputFieldHolds, inputFieldIsExactly, readPaneInputField } from '../pane-input-field.js';

const FRAMES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pane-frames');
const PANE_INPUT = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pane-input');
const frame = (...parts: string[]): string => readFileSync(join(FRAMES, ...parts), 'utf8');
const RULE = '─'.repeat(40);

describe('readPaneInputField', () => {
  it('reads a recorded idle Claude field as empty', () => {
    expect(readPaneInputField(frame('claude', '2.1.325', 'idle-hud.txt')))
      .toEqual({ kind: 'empty', agent: 'claude', shell: false });
  });

  it('does not read a transcript line above the field as typed text', () => {
    const field = readPaneInputField(frame('claude', '2.1.325', 'busy-spinner.txt'));
    expect(field).toEqual({ kind: 'empty', agent: 'claude', shell: false });
    expect(inputFieldHolds(field, 'Reply with exactly the word OK and nothing else.')).toBe(false);
  });

  it('reads recorded unsubmitted Codex text', () => {
    const field = readPaneInputField(frame('codex', '0.167.0', 'prompt-typed-unsubmitted.txt'));
    expect(field).toMatchObject({ kind: 'text', agent: 'codex', shell: false });
    expect(inputFieldIsExactly(field, 'Reply with exactly the word OK and nothing else.')).toBe(true);
  });

  it('treats text after a styled cursor as a placeholder', () => {
    expect(readPaneInputField(`${RULE}\n❯ \x1b[7mT\x1b[0m\x1b[2mry a test\x1b[0m\n${RULE}`))
      .toEqual({ kind: 'empty', agent: 'claude', shell: false });
  });

  it('reads faint text after typed text as not part of the field', () => {
    expect(readPaneInputField(`${RULE}\n❯ hello\x1b[2m world\x1b[0m\n${RULE}`))
      .toEqual({ kind: 'text', agent: 'claude', shell: false, text: 'hello', styled: true });
  });

  it('reads the shell mode marker', () => {
    expect(readPaneInputField(`${RULE}\n! \n${RULE}`))
      .toEqual({ kind: 'empty', agent: 'claude', shell: true });
  });

  it('reads a standalone indented Claude field whose rows above the divider are blank or indented', () => {
    const captured = ['  ', `  ${RULE}`, '  ❯ hello', `  ${RULE}`].join('\n');
    expect(readPaneInputField(captured))
      .toEqual({ kind: 'text', agent: 'claude', shell: false, text: 'hello', styled: false });
  });

  it('reports a choice dialog as unknown', () => {
    expect(readPaneInputField(`${RULE}\n❯ 1. Yes\n  2. No\n${RULE}\nEnter to select · Esc to cancel`))
      .toEqual({ kind: 'unknown' });
  });

  it('reports a choice dialog whose footer follows other hints as unknown', () => {
    expect(readPaneInputField(`${RULE}\n❯ 1. Yes\n  2. No\n${RULE}\n↑/↓ to navigate · Esc to cancel`))
      .toEqual({ kind: 'unknown' });
  });

  it('reads draft text that mentions the dialog keys below the divider as text, not as a footer', () => {
    expect(readPaneInputField(`${RULE}\n❯ hello\n${RULE}\nPress Esc to cancel the run`))
      .toEqual({ kind: 'text', agent: 'claude', shell: false, text: 'hello', styled: false });
  });

  it('reads an empty Claude field with a status row below it as empty', () => {
    expect(readPaneInputField(`${RULE}\n❯ \n${RULE}\n  ? for shortcuts`))
      .toEqual({ kind: 'empty', agent: 'claude', shell: false });
  });

  it('does not read a quoted numbered option above an empty Claude field as a choice', () => {
    expect(readPaneInputField(`  > 1. Yes\n  2. No\n${RULE}\n❯ \n${RULE}`))
      .toEqual({ kind: 'empty', agent: 'claude', shell: false });
  });

  it('reads a Codex composer whose footer names a model other than GPT', () => {
    const captured = ['› ', ' ', '  o4-mini high · /private/tmp/work', '  ← for agents · ? for shortcuts'].join('\n');
    expect(readPaneInputField(captured)).toEqual({ kind: 'empty', agent: 'codex', shell: false });
    expect(readPaneInputField('› first\n  second\n\n  o4-mini high · /private/tmp/work'))
      .toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'first\n  second', styled: false });
  });

  it('reads a Codex draft above a GPT footer that has a status segment before the directory', () => {
    expect(readPaneInputField('› first\n  second\n\n  gpt-5.3-codex high · 80% left · ~/proj'))
      .toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'first\n  second', styled: false });
  });

  it('reads a Codex draft above a non-GPT footer that has a status segment before the directory', () => {
    expect(readPaneInputField('› first\n  second\n\n  sonnet high · 80% left · ~/proj'))
      .toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'first\n  second', styled: false });
  });

  it('reads the recorded Codex draft with its footer model swapped for a non-GPT one', () => {
    // The recorded frame is reused; only the model name in its footer row changes.
    const recorded = frame('codex', '0.167.0', 'prompt-typed-unsubmitted.txt');
    const model = 'GPT-6-Astra medium';
    expect(recorded).toContain(model);
    const plain = recorded.replace(model, 'sonnet high');
    expect(inputFieldIsExactly(readPaneInputField(plain), 'Reply with exactly the word OK and nothing else.')).toBe(true);
    const status = recorded.replace(model, 'sonnet high · 80% left');
    expect(inputFieldIsExactly(readPaneInputField(status), 'Reply with exactly the word OK and nothing else.')).toBe(true);
  });

  it('does not take a two-word conversation row with a directory for a footer', () => {
    // `Run tests · ~/work` has the shape of a footer row, but `tests` is not a Codex effort level.
    expect(readPaneInputField('› look here\n\n  Run tests · ~/work')).toEqual({ kind: 'unknown' });
  });

  it('reports Codex chooser screens as unknown instead of reading the selected row as text', () => {
    const frames: string[][] = [
      ['codex', '0.167.0', 'trust.txt'],
      ['codex', '0.177.3', 'trust.txt'],
      ['codex', '0.177.3', 'resume-picker.txt'],
      ['codex', '0.177.3', 'resume-picker-with-earlier-prompt.txt'],
      ['codex', '0.177.3', 'resume-picker-no-prompt.txt'],
      ['codex', 'unversioned', 'hooks-review.txt'],
      ['codex', 'unversioned', 'hooks-review-short.txt'],
    ];
    for (const path of frames) {
      expect(readPaneInputField(frame(...path)), path.join('/')).toEqual({ kind: 'unknown' });
    }
  });

  it('reads numbered text in a Codex composer when no chooser is on screen', () => {
    expect(readPaneInputField('› 1. Fix the build\n'))
      .toEqual({ kind: 'text', agent: 'codex', shell: false, text: '1. Fix the build', styled: false });
  });

  it('keeps a multiline numbered Codex draft when no dialog footer is shown', () => {
    expect(readPaneInputField('› 1. Fix the build\n  2. Run the tests'))
      .toEqual({ kind: 'text', agent: 'codex', shell: false, text: '1. Fix the build\n  2. Run the tests', styled: false });
  });

  it('rejects a confirmed non-trust Codex selection dialog', () => {
    const field = readPaneInputField('Update available\n› 1. Update now\n  2. Skip\nPress enter to continue');
    expect(field).toEqual({ kind: 'unknown' });
    expect(inputFieldHolds(field, '2. Skip')).toBe(false);
  });

  it('reads a numbered Codex draft with an Esc to cancel continuation row as text', () => {
    expect(readPaneInputField('› 1. Fix the build\n  Esc to cancel'))
      .toEqual({ kind: 'text', agent: 'codex', shell: false, text: '1. Fix the build\n  Esc to cancel', styled: false });
  });

  it('keeps a Codex selection with its options and an Esc to cancel footer as unknown', () => {
    const field = readPaneInputField('Update available\n› 1. Update now\n  2. Skip\n  Esc to cancel');
    expect(field).toEqual({ kind: 'unknown' });
    expect(inputFieldHolds(field, '1. Update now')).toBe(false);
  });

  it('keeps a numbered Codex draft with two options and an Esc to cancel row as unknown', () => {
    expect(readPaneInputField('› 1. Fix the build\n  2. Run the tests\n  Esc to cancel')).toEqual({ kind: 'unknown' });
  });

  it('keeps blank lines inside a Codex draft and does not match only the first line', () => {
    const field = readPaneInputField('› first\n  \n  second');
    expect(field).toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'first\n\n  second', styled: false });
    expect(inputFieldIsExactly(field, 'first')).toBe(false);
    expect(inputFieldHolds(field, 'firstsecond')).toBe(true);
  });

  it('reads an empty Codex composer only with a footer on screen', () => {
    const captured = [
      '› ',
      ' ',
      '  GPT-6-Astra medium · /private/tmp/work',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    expect(readPaneInputField(captured)).toEqual({ kind: 'empty', agent: 'codex', shell: false });
    expect(readPaneInputField('› ')).toEqual({ kind: 'unknown' });
  });

  it('reads a Codex draft whose leading rows are blank as text', () => {
    expect(readPaneInputField('› \n  \n  second'))
      .toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'second', styled: false });
  });

  it('stops a Codex draft at the composer footer even across blank lines', () => {
    const captured = [
      '› first',
      '  ',
      '  second',
      ' ',
      '  GPT-6-Astra medium · /private/tmp/work',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    const field = readPaneInputField(captured);
    expect(field).toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'first\n\n  second', styled: false });
    expect(inputFieldIsExactly(field, 'firstsecond')).toBe(true);
  });

  it('keeps a Codex draft row that looks like the footer', () => {
    const field = readPaneInputField('› look here\n  build · ~/work\n  second\n\n  GPT-6-Astra medium · /private/tmp/work');
    expect(field).toMatchObject({ kind: 'text', agent: 'codex', text: 'look here\n  build · ~/work\n  second' });
    expect(inputFieldIsExactly(field, 'look here')).toBe(false);
  });

  it('does not take an indented continuation chevron as the Codex composer start', () => {
    const captured = [
      '› first',
      '  › quoted',
      ' ',
      '  GPT-6-Astra medium · /private/tmp/work',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    const field = readPaneInputField(captured);
    expect(field).toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'first\n  › quoted', styled: false });
    expect(inputFieldIsExactly(field, 'quoted')).toBe(false);
  });

  it('keeps a footer-shaped final Codex draft row before the footer separator', () => {
    const lines = [
      '› look here',
      '  build · ~/work',
      ' ',
      '  GPT-6-Astra medium · /private/tmp/work',
      '  ← for agents · ? for shortcuts',
    ];
    const plain = readPaneInputField(lines.join('\n'));
    expect(plain).toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'look here\n  build · ~/work', styled: false });
    expect(inputFieldIsExactly(plain, 'look here')).toBe(false);

    const styledFooter = [
      ...lines.slice(0, 3),
      `\x1b[2m${lines[3]}\x1b[0m`,
      `\x1b[2m${lines[4]}\x1b[0m`,
    ].join('\n');
    expect(readPaneInputField(styledFooter))
      .toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'look here\n  build · ~/work', styled: true });
  });

  it('reports a Codex draft ending in an unconfirmed footer-shaped row as unknown', () => {
    expect(readPaneInputField('› look here\n  build · ~/work')).toEqual({ kind: 'unknown' });
  });

  it('reads a Codex draft of exactly six rows below the marker row', () => {
    // The row limit counts draft rows below the marker row; the blank separator and footer are not drafts.
    const captured = [
      '› one',
      '  two',
      '  three',
      '  four',
      '  five',
      '  six',
      '  seven',
      ' ',
      '  GPT-6-Astra medium · /private/tmp/work',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    expect(readPaneInputField(captured)).toEqual({
      kind: 'text',
      agent: 'codex',
      shell: false,
      text: 'one\n  two\n  three\n  four\n  five\n  six\n  seven',
      styled: false,
    });
  });

  it('reports a Codex draft of seven rows below the marker row as unknown', () => {
    const captured = [
      '› one',
      '  two',
      '  three',
      '  four',
      '  five',
      '  six',
      '  seven',
      '  eight',
      ' ',
      '  GPT-6-Astra medium · /private/tmp/work',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    expect(readPaneInputField(captured)).toEqual({ kind: 'unknown' });
  });

  it('reports a Codex footer block with a generic top row touching the draft as unknown', () => {
    // Without a blank row, the generic "build · ~/work" row may be the last draft row.
    const captured = [
      '› look here',
      '  build · ~/work',
      '  GPT-6-Astra medium · /private/tmp/work',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    expect(readPaneInputField(captured)).toEqual({ kind: 'unknown' });
  });

  it('closes a Codex draft at the flush divider above the footer', () => {
    expect(readPaneInputField(`› first\n  second\n${RULE}\n  GPT-6-Astra medium · /private/tmp/work`))
      .toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'first\n  second', styled: false });
    expect(readPaneInputField(`› first\nsecond\n${RULE}\n  GPT-6-Astra medium · /private/tmp/work`))
      .toEqual({ kind: 'unknown' });
  });

  it('reports an anchor-shaped Codex draft row touching the footer as unknown', () => {
    const captured = [
      '› look here',
      '  GPT-6-Astra medium · /path',
      '  GPT-6-Astra medium · /private/tmp/work',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    expect(readPaneInputField(captured)).toEqual({ kind: 'unknown' });
  });

  it('keeps an anchor-shaped Codex draft row separated from the footer by a blank row', () => {
    const captured = [
      '› look here',
      '  GPT-6-Astra medium · /path',
      ' ',
      '  GPT-6-Astra medium · /private/tmp/work',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    expect(readPaneInputField(captured)).toEqual({
      kind: 'text',
      agent: 'codex',
      shell: false,
      text: 'look here\n  GPT-6-Astra medium · /path',
      styled: false,
    });
  });

  it('reads the same Codex screen as text when a blank row separates the draft from the footer block', () => {
    const captured = [
      '› look here',
      ' ',
      '  build · ~/work',
      '  GPT-6-Astra medium · /private/tmp/work',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    expect(readPaneInputField(captured))
      .toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'look here', styled: false });
  });

  it('cuts the reconnect footer that ends with the quit hint', () => {
    const field = readPaneInputField(frame('codex', '0.167.0', 'done-reconnecting.txt'));
    expect(field).toMatchObject({ kind: 'text', agent: 'codex', shell: false });
    expect(inputFieldHolds(field, 'Reply with OK')).toBe(false);
  });

  it('keeps the recorded interrupt hint out of Codex draft text', () => {
    const field = readPaneInputField(frame('codex', 'unversioned', 'busy-esc.txt'));
    expect(field).toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'Read inbox.md', styled: false });
    expect(inputFieldHolds(field, 'esc to interrupt')).toBe(false);
  });

  it('reports the Codex shell prompt after exit as unknown instead of an empty composer', () => {
    expect(readPaneInputField(frame('codex', 'synthetic', 'shell-prompt-after-exit-single-angle.txt')))
      .toEqual({ kind: 'unknown' });
  });

  it('keeps the text below a divider row in a Claude draft', () => {
    const field = readPaneInputField(`${RULE}\n❯ first\n  ${RULE}\n  second\n${RULE}\n  status line`);
    expect(field).toMatchObject({ kind: 'text', agent: 'claude', text: `first\n  ${RULE}\n  second` });
    expect(inputFieldIsExactly(field, 'first')).toBe(false);
  });

  it('reports a Claude draft with a quoted line below a divider row as unknown', () => {
    expect(readPaneInputField(`${RULE}\n❯ first\n  ${RULE}\n  > quoted\n${RULE}`)).toEqual({ kind: 'unknown' });
  });

  it('selects the lower live Codex composer over a Claude-shaped example above it', () => {
    const captured = [
      RULE,
      '❯ stale',
      RULE,
      '› fresh',
      ' ',
      '  GPT-6-Astra medium · /private/tmp/work',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    const field = readPaneInputField(captured);
    expect(field).toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'fresh', styled: false });
    expect(inputFieldHolds(field, 'stale')).toBe(false);
  });

  it('keeps a divider in the live Codex draft from closing a Claude example above it', () => {
    const captured = [
      RULE,
      '❯ stale',
      RULE,
      '› first',
      `  ${RULE}`,
      '  second',
      ' ',
      '  GPT-6-Astra medium · /private/tmp/work',
      '  ← for agents · ? for shortcuts',
    ].join('\n');
    const field = readPaneInputField(captured);
    expect(field).toEqual({
      kind: 'text',
      agent: 'codex',
      shell: false,
      text: `first\n  ${RULE}\n  second`,
      styled: false,
    });
    expect(inputFieldHolds(field, 'stale')).toBe(false);
  });

  it('reads a Claude field below a Codex-shaped transcript row that sits above a footer', () => {
    const captured = [
      '› old question',
      'line one',
      'line two',
      'line three',
      'line four',
      'line five',
      'line six',
      'line seven',
      'line eight',
      RULE,
      '❯ hello',
      RULE,
      '? for shortcuts',
    ].join('\n');
    expect(readPaneInputField(captured))
      .toEqual({ kind: 'text', agent: 'claude', shell: false, text: 'hello', styled: false });
  });

  it('keeps a Codex-shaped row inside a Claude draft as draft text', () => {
    expect(readPaneInputField(`${RULE}\n❯ first\n› quoted\n  second\n${RULE}`))
      .toEqual({ kind: 'text', agent: 'claude', shell: false, text: 'first\n› quoted\n  second', styled: false });
  });

  const CODEX_SCREEN_FOOTER = ' \n  GPT-6-Astra medium · /private/tmp/work\n  ← for agents · ? for shortcuts';

  it.each([
    ['with a > row', `› first\n  ${RULE}\n  > quoted\n  ${RULE}\n${CODEX_SCREEN_FOOTER}`],
    ['with a ❯ row below a blank row', `› Explain this example:\n\n  ${RULE}\n  ❯ quoted\n  ${RULE}\n${CODEX_SCREEN_FOOTER}`],
    ['without a footer', `› first\n  ${RULE}\n  ❯ quoted\n  ${RULE}`],
  ])('does not read a Claude-shaped example inside a Codex draft as the field, %s', (_name, captured) => {
    expect(readPaneInputField(captured)).toEqual({ kind: 'unknown' });
  });

  it('reads an indented Claude field when other output separates it from a Codex-shaped row', () => {
    expect(readPaneInputField(`› old question\nanswer\n  ${RULE}\n  ❯ hello\n  ${RULE}`))
      .toEqual({ kind: 'text', agent: 'claude', shell: false, text: 'hello', styled: false });
  });

  it.each([
    ['directly below', '› first\n  esc to interrupt the test runner', 'first\n  esc to interrupt the test runner'],
    ['below a blank row', '› first\n\n  ⌃c quit the runner', 'first\n\n  ⌃c quit the runner'],
  ])('keeps a last Codex draft row that only starts like a status hint, %s', (_name, captured, text) => {
    const field = readPaneInputField(captured);
    expect(field).toEqual({ kind: 'text', agent: 'codex', shell: false, text, styled: false });
    expect(inputFieldIsExactly(field, 'first')).toBe(false);
  });

  it('cuts a status hint that is followed by a gap and more status text', () => {
    expect(readPaneInputField('› first\n  ? for shortcuts      98% context left'))
      .toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'first', styled: false });
  });

  it('reports a Claude prompt below a divider but without a lower one as unknown', () => {
    expect(readPaneInputField(`output\n${RULE}\n❯ quoted`)).toEqual({ kind: 'unknown' });
  });

  it('reports an incomplete Claude field as unknown instead of reading a Codex-shaped draft row', () => {
    const field = readPaneInputField(`${RULE}\n❯ first\n› quoted`);
    expect(field).toEqual({ kind: 'unknown' });
    expect(inputFieldIsExactly(field, 'quoted')).toBe(false);
  });

  it.each(['❯', '>'])('reads a bare %s marker with no space after it as an empty field', (marker) => {
    expect(readPaneInputField(`${RULE}\n${marker}\n${RULE}`)).toEqual({ kind: 'empty', agent: 'claude', shell: false });
  });

  it('reports a plain shell line as unknown', () => {
    expect(readPaneInputField('user@host:~$ ls')).toEqual({ kind: 'unknown' });
  });
});

describe('inputFieldHolds and inputFieldIsExactly', () => {
  it.each(['', '   ', '\t\n'])('rejects an empty or whitespace-only message %j', (message) => {
    const field = readPaneInputField(`${RULE}\n❯ hello\n${RULE}`);
    expect(inputFieldHolds(field, message)).toBe(false);
    expect(inputFieldIsExactly(field, message)).toBe(false);
  });

  it('rejects an empty field for a nonempty message', () => {
    const field: PaneInputField = { kind: 'empty', agent: 'claude', shell: false };
    expect(inputFieldHolds(field, 'hello')).toBe(false);
    expect(inputFieldIsExactly(field, 'hello')).toBe(false);
  });

  it('rejects an unknown field for a nonempty message', () => {
    const field: PaneInputField = { kind: 'unknown' };
    expect(inputFieldHolds(field, 'hello')).toBe(false);
    expect(inputFieldIsExactly(field, 'hello')).toBe(false);
  });
});

/**
 * Grey-hint SGR cases. `text` is the expected field text, or null when the whole field is a placeholder (empty).
 */
const GREY_CASES: [name: string, sgr: string, text: string | null][] = [
  // parseRows/applySgr: code 90 sets grey
  ['90 is a hint', '\x1b[90mtry this\x1b[0m', null],
  ['0;90 in one sequence is a hint', '\x1b[0;90mtry this\x1b[0m', null],
  ['grey hint after typed text is dropped', 'hello\x1b[90m try this\x1b[0m', 'hello'],
  ['inverse cursor before a grey hint is dropped with it', 'hello\x1b[7mt\x1b[0m\x1b[90mry this\x1b[0m', 'hello'],

  // code 39, 30-37 and 91-97 clear grey; 29, 40 and 98 leave it on
  ['39 clears grey', '\x1b[90mtry\x1b[39m hello', 'hello'],
  ['30 clears grey', '\x1b[90mtry\x1b[30m hello', 'hello'],
  ['37 clears grey', '\x1b[90mtry\x1b[37m hello', 'hello'],
  ['91 clears grey', '\x1b[90mtry\x1b[91m hello', 'hello'],
  ['97 clears grey', '\x1b[90mtry\x1b[97m hello', 'hello'],
  ['29 does not clear grey', '\x1b[90mtry\x1b[29m hello', null],
  ['98 does not clear grey', '\x1b[90mtry\x1b[98m hello', null],
  ['background color 40 does not end the grey style', '\x1b[90mtry\x1b[40m hello', null],
  ['ordinary colour 31 keeps text', '\x1b[31mhello', 'hello'],

  // code 0 (and an empty SGR, which reads as 0) clears grey
  ['0 clears grey', '\x1b[90mtry\x1b[0m hello', 'hello'],
  ['empty SGR clears grey', '\x1b[90mtry\x1b[m hello', 'hello'],
  ['0 clears grey set by 38;5', '\x1b[38;5;244mtry\x1b[0m hello', 'hello'],
  ['0 clears grey set by 38;2', '\x1b[38;2;100;100;100mtry\x1b[0m hello', 'hello'],

  // 38;5 grey: index 8 or 238-250
  ['38;5;8 is a hint', '\x1b[38;5;8mtry this\x1b[0m', null],
  ['38;5;7 is kept, one below 8', '\x1b[38;5;7mhello', 'hello'],
  ['38;5;9 is kept, one above 8', '\x1b[38;5;9mhello', 'hello'],
  ['38;5;237 is kept, one below 238', '\x1b[38;5;237mhello', 'hello'],
  ['38;5;238 is a hint, lower edge', '\x1b[38;5;238mtry this\x1b[0m', null],
  ['38;5;250 is a hint, upper edge', '\x1b[38;5;250mtry this\x1b[0m', null],
  ['38;5;251 is kept, one above 250', '\x1b[38;5;251mhello', 'hello'],
  ['38:5:244 colon form is a hint', '\x1b[38:5:244mtry this\x1b[0m', null],
  ['38;5 grey then non-grey keeps the text', '\x1b[38;5;244mtry\x1b[38;5;208m hello', 'hello'],
  ['1;38;5;n grey index is a hint', '\x1b[1;38;5;244mtry this\x1b[0m', null],
  ['1;38;5;n non-grey index is kept', '\x1b[1;38;5;208mhello', 'hello'],
  ['grey 38;5 text after typed text is dropped', 'hello\x1b[38;5;244m try this\x1b[0m', 'hello'],

  // 48;5;n is skipped and never makes text grey
  ['48;5;8 background is not grey', '\x1b[48;5;8mhello', 'hello'],
  ['48;5;244 background is not grey', '\x1b[48;5;244mhello', 'hello'],
  ['48;5;8 does not swallow a following grey 38;5', '\x1b[48;5;8;38;5;244mtry this\x1b[0m', null],
  ['background does not clear grey foreground', '\x1b[38;5;244mtry\x1b[48;5;244m hello', null],

  // 38:2::r:g:b with the empty colour-space slot
  ['38:2:: colon form at grey edge is a hint', '\x1b[38:2::60:60:60mtry this\x1b[0m', null],
  ['38:2:: colon form one below grey edge is kept', '\x1b[38:2::59:59:59mhello', 'hello'],
  // 38:2:<colour-space>:r:g:b with a written colour-space id reads the channels after it
  ['38:2:0 colon form at grey edge is a hint', '\x1b[38:2:0:60:60:60mtry this\x1b[0m', null],
  ['38:2:0 colon form one below grey edge is kept', '\x1b[38:2:0:59:59:59mhello', 'hello'],

  // 58 is an underline colour: its subparameters are skipped, so they neither fade nor clear the text
  ['58;2 underline colour does not fade the text', '\x1b[58;2;60;60;60mhello', 'hello'],
  ['58;5 underline colour does not make text grey', '\x1b[58;5;8mhello', 'hello'],
  ['58:2:: colon underline colour does not fade the text', '\x1b[58:2::60:60:60mhello', 'hello'],
  ['38;5 grey is kept after an underline colour', '\x1b[58;2;0;0;0m\x1b[38;5;244mtry this\x1b[0m', null],

  // 38;2 grey: high channel in 60-190 and max-min <= 12 (isGrey)
  ['38;2 low edge 60 is a hint', '\x1b[38;2;60;60;60mtry this\x1b[0m', null],
  ['38;2 one below low edge is kept', '\x1b[38;2;59;59;59mhello', 'hello'],
  ['38;2 high edge 190 is a hint', '\x1b[38;2;190;190;190mtry this\x1b[0m', null],
  ['38;2 one above high edge is kept', '\x1b[38;2;191;191;191mhello', 'hello'],
  ['38;2 spread 12 is a hint', '\x1b[38;2;100;100;112mtry this\x1b[0m', null],
  ['38;2 spread 13 is kept', '\x1b[38;2;100;100;113mhello', 'hello'],
  ['38;2 spread 12 at high edge is a hint', '\x1b[38;2;178;190;190mtry this\x1b[0m', null],
  ['38;2 spread 13 at high edge is kept', '\x1b[38;2;177;190;190mhello', 'hello'],
  ['38;2 coloured text is kept', '\x1b[38;2;200;40;40mhello', 'hello'],
  ['38;2 grey then coloured keeps the text', '\x1b[38;2;100;100;100mtry\x1b[38;2;200;40;40m hello', 'hello'],
  ['1;38;2 grey is a hint', '\x1b[1;38;2;100;100;100mtry this\x1b[0m', null],
  ['grey 38;2 text after typed text is dropped', 'hello\x1b[38;2;100;100;100m try this\x1b[0m', 'hello'],

  // 48;2 is skipped and never makes text grey
  ['48;2 background is not grey', '\x1b[48;2;100;100;100mhello', 'hello'],
  ['48;2 does not swallow a following grey 38;2', '\x1b[48;2;1;2;3;38;2;100;100;100mtry this\x1b[0m', null],
];

/** Escapes other than colours. `text` is the expected field text, or null when the field is empty. */
const ESCAPE_CASES: [name: string, content: string, text: string | null][] = [
  ['22 ends faint', '\x1b[2mhint\x1b[22m hello', 'hello'],
  ['27 does not end faint', '\x1b[2mhint\x1b[27m hello', null],
  ['27 ends inverse, so a cell before a hint stays', '\x1b[7mh\x1b[27mi\x1b[2m hint\x1b[0m', 'hi'],
  ['22 does not end inverse, so the cursor before a hint is dropped', 'hello \x1b[7m\x1b[22mt\x1b[2mry\x1b[0m', 'hello'],
  ['an inverse cursor on the last typed character stays', 'hel\x1b[7ml\x1b[0m', 'hell'],
  ['an inverse cursor on the last typed character stays before padding', 'hel\x1b[7ml\x1b[0m   ', 'hell'],
  ['an OSC title ended by BEL is skipped', 'he\x1b]0;title\x07llo', 'hello'],
  ['an OSC link ended by ESC \\ is skipped', '\x1b]8;;https://example.com\x1b\\hello\x1b]8;;\x1b\\', 'hello'],
  ['a charset designation takes one more character', '\x1b(Bhello\x1b)0', 'hello'],
  ['a two-character escape takes no more', '\x1b=hello', 'hello'],
  ['a CSI sequence that is not SGR is skipped', 'hel\x1b[Klo', 'hello'],
  ['SGR colon subparameters on underline do not hide typed text', 'hello\x1b[4:2m world\x1b[0m', 'hello world'],
];

describe('readPaneInputField other escapes', () => {
  it.each(['', '   '])('does not take a draft with the cursor on its last character for the draft without it (padding "%s")', (padding) => {
    const field = readPaneInputField(`${RULE}\n❯ hel\x1b[7ml\x1b[0m${padding}\n${RULE}`);
    expect(inputFieldIsExactly(field, 'hel')).toBe(false);
    expect(inputFieldIsExactly(field, 'hell')).toBe(true);
  });

  it.each(ESCAPE_CASES)('%s', (_name, content, text) => {
    const field = readPaneInputField(`${RULE}\n❯ ${content}\n${RULE}`);
    expect(field).toEqual(text === null
      ? { kind: 'empty', agent: 'claude', shell: false }
      : { kind: 'text', agent: 'claude', shell: false, text, styled: true });
  });

  it('does not match a field as exactly shorter text when a double-underline SGR follows it', () => {
    const field = readPaneInputField(`${RULE}\n❯ hello\x1b[4:2m world\x1b[0m\n${RULE}`);
    expect(inputFieldIsExactly(field, 'hello')).toBe(false);
    expect(inputFieldIsExactly(field, 'hello world')).toBe(true);
  });

  it.each([
    ['ESC alone', '\x1b'],
    ['a CSI sequence', '\x1b[38;5'],
    ['an OSC sequence', '\x1b]0;title'],
  ])('drops an escape cut off at the end of the capture: %s', (_name, tail) => {
    expect(readPaneInputField(`${RULE}\n❯ hello\n${RULE}\n${tail}`))
      .toEqual({ kind: 'text', agent: 'claude', shell: false, text: 'hello', styled: true });
    expect(readPaneInputField(`› hello${tail}`))
      .toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'hello', styled: true });
  });
});

describe('readPaneInputField on a capture that ends before the live Codex input box', () => {
  it('reads an earlier request with output below it as unknown', () => {
    const rows = frame('codex', '0.167.0', 'done.txt').split('\n').slice(0, 11);
    expect(rows.some(row => row.includes('• OK'))).toBe(true);
    const field = readPaneInputField(rows.join('\n'));
    expect(field).toEqual({ kind: 'unknown' });
    expect(inputFieldHolds(field, 'OK')).toBe(false);
    expect(inputFieldHolds(field, 'Reply with exactly the word OK')).toBe(false);
  });

  it('still reads a draft whose further rows are indented', () => {
    expect(readPaneInputField('› first row\n\n  second row')).toMatchObject({ kind: 'text', agent: 'codex' });
    expect(readPaneInputField('› first row\nsecond row')).toEqual({ kind: 'unknown' });
  });
});

describe('readPaneInputField grey placeholder SGR', () => {
  it.each(GREY_CASES)('%s', (_name, sgr, text) => {
    const field = readPaneInputField(`${RULE}\n❯ ${sgr}\n${RULE}`);
    expect(field).toEqual(text === null
      ? { kind: 'empty', agent: 'claude', shell: false }
      : { kind: 'text', agent: 'claude', shell: false, text, styled: true });
  });
});

/**
 * Frames recorded from Claude Code 2.1.358 and Codex 0.178.0 (see fixtures/pane-input/manifest.json).
 * There is no claude/placeholder frame: this Claude Code version draws no hint in an empty REPL field.
 */
describe('readPaneInputField on recorded pane-input frames', () => {
  const input = (...parts: string[]): string => readFileSync(join(PANE_INPUT, ...parts), 'utf8');

  it('reads the idle Claude field as empty', () => {
    expect(readPaneInputField(input('claude', '2.1.358', 'empty.txt')))
      .toEqual({ kind: 'empty', agent: 'claude', shell: false });
  });

  it('reads a typed Claude draft as text', () => {
    const field = readPaneInputField(input('claude', '2.1.358', 'typed.txt'));
    expect(field).toEqual({ kind: 'text', agent: 'claude', shell: false, text: 'my draft', styled: true });
    expect(inputFieldHolds(field, 'my draft')).toBe(true);
  });

  it('reads a two-line Claude draft as one message', () => {
    const field = readPaneInputField(input('claude', '2.1.358', 'two-lines.txt'));
    expect(field).toEqual({ kind: 'text', agent: 'claude', shell: false, text: 'first\n  second', styled: true });
    expect(inputFieldIsExactly(field, 'first second')).toBe(true);
  });

  it('reads a Claude field with a queued message as empty', () => {
    expect(readPaneInputField(input('claude', '2.1.358', 'queued.txt')))
      .toEqual({ kind: 'empty', agent: 'claude', shell: false });
  });

  it('reads a Codex composer holding one space as empty', () => {
    expect(readPaneInputField(input('codex', '0.178.0', 'empty.txt')))
      .toEqual({ kind: 'empty', agent: 'codex', shell: false });
  });

  it('reads the Codex placeholder as empty', () => {
    expect(readPaneInputField(input('codex', '0.178.0', 'placeholder.txt')))
      .toEqual({ kind: 'empty', agent: 'codex', shell: false });
  });

  it('reads a typed Codex draft as text', () => {
    const field = readPaneInputField(input('codex', '0.178.0', 'typed.txt'));
    expect(field).toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'my draft', styled: true });
    expect(inputFieldHolds(field, 'my draft')).toBe(true);
  });

  it('reads a two-line Codex draft as one message', () => {
    const field = readPaneInputField(input('codex', '0.178.0', 'two-lines.txt'));
    expect(field).toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'first\n  second', styled: true });
    expect(inputFieldIsExactly(field, 'first second')).toBe(true);
  });

  it('reads a Codex composer with sent messages above it as empty', () => {
    expect(readPaneInputField(input('codex', '0.178.0', 'queued.txt')))
      .toEqual({ kind: 'empty', agent: 'codex', shell: false });
  });
});
