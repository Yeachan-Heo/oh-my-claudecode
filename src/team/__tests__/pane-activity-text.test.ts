import { describe, expect, it } from 'vitest';
import { paneActivityText } from '../pane-readiness.js';

describe('paneActivityText', () => {
  it('ignores the elapsed timer, spinner glyph and the HUD below the input box', () => {
    const early = paneActivityText('✻ Thinking… (12m 3s · esc to interrupt)\n❯ \nHUD 41%');
    const later = paneActivityText('✶ Thinking… (14m 9s · esc to interrupt)\n❯ \nHUD 57%');
    expect(later).toBe(early);
  });

  it('ignores a HUD below an idle prompt with no output above it', () => {
    const early = paneActivityText('❯ \nHUD 41%');
    const later = paneActivityText('❯ \nHUD 57%');
    expect(later).toBe(early);
  });

  it('keeps the token counter, which grows while the worker makes progress', () => {
    expect(paneActivityText('↓ 3.9k tokens')).not.toBe(paneActivityText('↓ 3.2k tokens'));
  });
});
