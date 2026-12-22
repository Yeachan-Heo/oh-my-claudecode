import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { batchDeliver } from '../../../scripts/lib/batch-deliver.mjs';

// The batch child as the SessionStart hook sees it: a connected channel that records the messages sent to it.
class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.connected = true;
    this.sent = [];
  }

  send(message) {
    this.sent.push(message);
  }

  disconnect() {
    this.connected = false;
    this.emit('disconnect');
  }
}

describe('batchDeliver', () => {
  it('acks a line that reached the output, and the wait ends when the child exits', async () => {
    const child = new FakeChild();
    const delivered = batchDeliver(child, 10000, true);
    expect(child.sent).toEqual([{ ack: true }]);
    expect(child.connected).toBe(true);
    child.emit('exit');
    await delivered;
  });

  it('a line that did not reach the output is not acked: the child is disconnected and keeps its notice on the record', async () => {
    const child = new FakeChild();
    const delivered = batchDeliver(child, 10000, false);
    expect(child.sent).toEqual([]);
    expect(child.connected).toBe(false);
    await delivered;
  });
});
