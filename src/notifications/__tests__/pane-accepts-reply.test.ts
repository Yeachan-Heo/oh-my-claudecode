import { describe, expect, it } from 'vitest';
import { paneAcceptsReply } from '../../team/pane-readiness.js';

describe('paneAcceptsReply', () => {
  it('accepts a reply at an idle agent input field', () => {
    expect(paneAcceptsReply('Done.\n\n❯ \n', false)).toBe(true);
  });

  it('refuses a choice dialog unless the reply answers an ask-user-question dialog', () => {
    const dialog = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel';
    expect(paneAcceptsReply(dialog, false)).toBe(false);
    expect(paneAcceptsReply(dialog, true)).toBe(true);
  });

  it('does not count the word loading in conversation text', () => {
    expect(paneAcceptsReply('Fixed the loading spinner\n\n❯ \n', false)).toBe(true);
  });

  it('refuses a pane whose status line is still loading', () => {
    expect(paneAcceptsReply('✻ Loading…\n❯ \n', false)).toBe(false);
  });

  it('does not count an old prompt line above the last eight lines', () => {
    const stale = ['> old', ...Array.from({ length: 9 }, (_, i) => `output ${i}`)].join('\n');
    expect(paneAcceptsReply(stale, false)).toBe(false);
  });
});
