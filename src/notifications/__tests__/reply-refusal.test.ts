import { describe, expect, it } from 'vitest';
import { replyRefusalText } from '../reply-listener.js';

describe('replyRefusalText', () => {
  it('asks the sender to send the reply again when nothing was typed', () => {
    expect(replyRefusalText('not_attempted')).toBe(
      'Your reply was not delivered to the agent. Send it again when the agent is idle.',
    );
  });

  it('asks the sender to check the panel first when part of the reply may have been typed', () => {
    const text = replyRefusalText('unconfirmed');
    expect(text).toContain("Check the agent's panel before sending it again");
    expect(text).not.toContain('Send it again');
  });
});
