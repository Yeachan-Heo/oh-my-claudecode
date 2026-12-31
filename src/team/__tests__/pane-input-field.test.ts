import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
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

  it('reports a choice dialog as unknown', () => {
    expect(readPaneInputField(`${RULE}\n❯ 1. Yes\n  2. No\n${RULE}\nEnter to select · Esc to cancel`))
      .toEqual({ kind: 'unknown' });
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

  it('keeps blank lines inside a Codex draft and does not match only the first line', () => {
    const field = readPaneInputField('› first\n  \n  second');
    expect(field).toEqual({ kind: 'text', agent: 'codex', shell: false, text: 'first\n\n  second', styled: false });
    expect(inputFieldIsExactly(field, 'first')).toBe(false);
    expect(inputFieldHolds(field, 'firstsecond')).toBe(true);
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

  it('keeps the text below a divider row in a Claude draft', () => {
    const field = readPaneInputField(`${RULE}\n❯ first\n  ${RULE}\n  second\n${RULE}\n  status line`);
    expect(field).toMatchObject({ kind: 'text', agent: 'claude', text: `first\n  ${RULE}\n  second` });
    expect(inputFieldIsExactly(field, 'first')).toBe(false);
  });

  it('reports a Claude draft with a quoted line below a divider row as unknown', () => {
    expect(readPaneInputField(`${RULE}\n❯ first\n  ${RULE}\n  > quoted\n${RULE}`)).toEqual({ kind: 'unknown' });
  });

  it('reports a plain shell line as unknown', () => {
    expect(readPaneInputField('user@host:~$ ls')).toEqual({ kind: 'unknown' });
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

  it('reads a Codex composer with a queued message above it as empty', () => {
    expect(readPaneInputField(input('codex', '0.178.0', 'queued.txt')))
      .toEqual({ kind: 'empty', agent: 'codex', shell: false });
  });
});
