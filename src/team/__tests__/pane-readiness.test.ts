import { describe, expect, it } from 'vitest';
import { paneShowsChoiceDialog } from '../pane-readiness.js';

const TYPED = '1. Fix the build';

describe('paneShowsChoiceDialog without typed text', () => {
  it('reads a focused numbered line as an open choice dialog', () => {
    expect(paneShowsChoiceDialog('❯ 1. Fix the build\n', 'claude')).toBe(true);
    expect(paneShowsChoiceDialog('› 1. Fix the build\n', 'codex')).toBe(true);
  });
});

describe('paneShowsChoiceDialog with the typed text on the input line', () => {
  it.each([
    ['Claude', 'claude', '❯ 1. Fix the build'],
    ['Codex', 'codex', '› 1. Fix the build'],
    ['a framed input line', undefined, '│ ❯ 1. Fix the build │'],
  ] as const)('does not read the %s echoing the typed text as a dialog', (_label, provider, screen) => {
    expect(paneShowsChoiceDialog(`${screen}\n`, provider, TYPED)).toBe(false);
  });

  it('accepts a wrapped echo that holds only the start of a long text', () => {
    const typed = '1. Fix the build, then run the whole suite and report every failing test name back here.';
    const screen = [
      '❯ 1. Fix the build, then run the',
      '  whole suite and report every',
      '  failing test name back here.',
    ].join('\n');
    expect(paneShowsChoiceDialog(screen, 'claude', typed)).toBe(false);
  });

  it('compares the echo with white space removed', () => {
    expect(paneShowsChoiceDialog('❯ 1. Fix the build\n', 'claude', '1.   Fix\tthe build')).toBe(false);
  });

  it('reads a focused line longer than the typed text as a dialog', () => {
    expect(paneShowsChoiceDialog('❯ 1. Fix the build\n', 'claude', '1. Fix')).toBe(true);
  });

  it('reads a focused line that does not start the typed text as a dialog', () => {
    expect(paneShowsChoiceDialog('❯ 1. Fix the build\n', 'claude', 'Fix the build')).toBe(true);
  });

  it('keeps another focused choice on screen as an open dialog', () => {
    const screen = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n';
    expect(paneShowsChoiceDialog(screen, 'claude', TYPED)).toBe(true);
  });

  it('keeps the footer of a choice dialog below the echo as an open dialog', () => {
    const screen = '❯ 1. Fix the build\n  2. No\nEsc to cancel\n';
    expect(paneShowsChoiceDialog(screen, 'claude', TYPED)).toBe(true);
  });

  it.each([
    ['Claude', 'claude', '❯ 1. Yes\n  2. No\n'],
    ['Codex', 'codex', '› 1. Yes\n  2. No\n'],
    ['a framed dialog', undefined, '│ ❯ 1. Yes │\n│   2. No │\n'],
  ] as const)('keeps a %s window open when the typed text starts with its focused choice', (_label, provider, screen) => {
    expect(paneShowsChoiceDialog(screen, provider, '1. Yes, please')).toBe(true);
  });

  it('keeps a window open when a numbered line under the echo is not in the typed text', () => {
    expect(paneShowsChoiceDialog('❯ 1. a\n  3. c\n', 'claude', '1. a\n2. b')).toBe(true);
  });

  it('reads a numbered text over several lines as the input, not as a dialog', () => {
    expect(paneShowsChoiceDialog('❯ 1. a\n  2. b\n', 'claude', '1. a\n2. b')).toBe(false);
    expect(paneShowsChoiceDialog('› 1. a\n  2. b\n', 'codex', '1. a\n2. b')).toBe(false);
  });

  it('accepts a wrapped echo that holds a dialog footer inside the typed text', () => {
    const typed = 'Update the dialog documentation: rename Esc to cancel to Esc to close.';
    const screen = [
      '❯ Update the dialog documentation: rename',
      '  Esc to cancel to Esc to close.',
    ].join('\n');
    expect(paneShowsChoiceDialog(screen, 'claude', typed)).toBe(false);
  });

  it('keeps a dialog footer below the wrapped echo as an open dialog', () => {
    const typed = 'Update the dialog documentation: rename Esc to cancel to Esc to close.';
    const screen = [
      '❯ Update the dialog documentation: rename',
      '  Esc to cancel to Esc to close.',
      'Esc to cancel',
    ].join('\n');
    expect(paneShowsChoiceDialog(screen, 'claude', typed)).toBe(true);
  });
});
