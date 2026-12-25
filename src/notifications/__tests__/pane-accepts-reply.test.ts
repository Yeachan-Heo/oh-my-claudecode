import { describe, expect, it } from 'vitest';
import { paneAcceptsReply } from '../../team/pane-readiness.js';

// The agent's input field as Claude Code draws it: the prompt sits between two horizontal rules.
const RULE = '─'.repeat(40);
const framed = (above: string) => `${above}\n${RULE}\n❯ \n${RULE}\n  [OMC] status\n`;

describe('paneAcceptsReply', () => {
  it('accepts a reply at an idle agent input field', () => {
    expect(paneAcceptsReply(framed('Done.'), false)).toBe(true);
  });

  it('accepts a reply at an input field drawn inside a box', () => {
    expect(paneAcceptsReply('╭────────────╮\n│ ❯          │\n╰────────────╯\n', false)).toBe(true);
  });

  it('refuses a shell prompt that has no agent frame', () => {
    expect(paneAcceptsReply('Done.\n❯ \n', false)).toBe(false);
    expect(paneAcceptsReply('user@host ~/project $ \n', false)).toBe(false);
    expect(paneAcceptsReply('user@host ~/project % \n', false)).toBe(false);
    expect(paneAcceptsReply('root@host:~# \n', false)).toBe(false);
  });

  it('refuses a choice dialog unless the reply answers an ask-user-question dialog', () => {
    const dialog = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel';
    expect(paneAcceptsReply(dialog, false)).toBe(false);
    expect(paneAcceptsReply(dialog, true)).toBe(true);
  });

  it('does not count the word loading in conversation text', () => {
    expect(paneAcceptsReply(framed('Fixed the loading spinner'), false)).toBe(true);
  });

  it('refuses a pane whose status line is still loading', () => {
    expect(paneAcceptsReply(framed('✻ Loading…'), false)).toBe(false);
  });

  it('does not count an old prompt line above the last eight lines', () => {
    const stale = ['> old', ...Array.from({ length: 9 }, (_, i) => `output ${i}`)].join('\n');
    expect(paneAcceptsReply(stale, false)).toBe(false);
  });
});
