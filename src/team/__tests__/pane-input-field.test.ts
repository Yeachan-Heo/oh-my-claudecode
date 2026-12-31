import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { inputFieldHolds, inputFieldIsExactly, readPaneInputField } from '../pane-input-field.js';

const FRAMES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pane-frames');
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

  it('reports a plain shell line as unknown', () => {
    expect(readPaneInputField('user@host:~$ ls')).toEqual({ kind: 'unknown' });
  });
});
