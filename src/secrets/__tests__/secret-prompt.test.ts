import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { readHiddenValue } from '../prompt.js';

// readHiddenValue reads one line from a terminal without echo. These tests drive it with a fake terminal: the keys a person
// presses arrive as data events, and the terminal may end, close or fail before the line ends.
class FakeTty extends EventEmitter {
  isTTY = true;
  isRaw = false;
  setRawMode(flag: boolean): this {
    this.isRaw = flag;
    return this;
  }
  resume(): this {
    return this;
  }
  pause(): this {
    return this;
  }
  type(text: string): void {
    this.emit('data', Buffer.from(text, 'utf8'));
  }
}

const asStream = (tty: FakeTty): NodeJS.ReadStream => tty as unknown as NodeJS.ReadStream;
const output = { write: () => true } as unknown as NodeJS.WriteStream;

/** Whether the promise has settled after a turn of the event loop. */
async function stateOf(promise: Promise<string>): Promise<'resolved' | 'rejected' | 'pending'> {
  let state: 'resolved' | 'rejected' | 'pending' = 'pending';
  promise.then(() => { state = 'resolved'; }, () => { state = 'rejected'; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  return state;
}

describe('readHiddenValue with keys that are not text', () => {
  it('keeps the characters typed before Enter', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('sk-123\r');
    await expect(pending).resolves.toBe('sk-123');
  });

  it('drops an arrow key typed before Enter', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('sk-123\x1b[D\r');
    await expect(pending).resolves.toBe('sk-123');
  });

  it('drops the Delete key sequence', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('sk-123\x1b[3~\r');
    await expect(pending).resolves.toBe('sk-123');
  });

  it('drops the bracketed paste markers and keeps the pasted text', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('\x1b[200~sk-123\x1b[201~\r');
    await expect(pending).resolves.toBe('sk-123');
  });

  it('keeps a one-line value whose Enter is pasted inside the bracketed paste', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('\x1b[200~sk-123\r\x1b[201~');
    await expect(pending).resolves.toBe('sk-123');
  });

  it('drops a key sequence that arrives split across two data events', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('sk-1\x1b');
    tty.type('[D2\r');
    await expect(pending).resolves.toBe('sk-12');
  });

  it('ends the line on Enter after a lone Escape', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('sk-1\x1b\r');
    await expect(pending).resolves.toBe('sk-1');
  });
});

describe('readHiddenValue with a value pasted over several lines', () => {
  it('refuses the paste and says to pass a multi-line value with --value-file, instead of keeping its first line', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('-----BEGIN PRIVATE KEY-----\rMIIEvQ\r');
    await expect(pending).rejects.toThrow('--value-file');
  });

  it('accepts a line end that arrives as CR and LF in one data event', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('sk-123\r\n');
    await expect(pending).resolves.toBe('sk-123');
  });
});

describe('readHiddenValue with a character split across data events', () => {
  it('keeps multibyte characters whose bytes arrive one data event at a time', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    // 'ż' is two bytes and '€' is three; every byte arrives in its own data event.
    for (const byte of Buffer.from('zż€\r', 'utf8')) tty.emit('data', Buffer.from([byte]));
    await expect(pending).resolves.toBe('zż€');
  });
});

describe('readHiddenValue when the terminal goes away', () => {
  it('rejects when the terminal ends before the line does, and restores the terminal mode', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('sk-1');
    tty.emit('end');
    expect(await stateOf(pending)).toBe('rejected');
    expect(tty.isRaw).toBe(false);
  });

  it('rejects when the terminal closes before the line ends', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.emit('close');
    expect(await stateOf(pending)).toBe('rejected');
  });

  it('rejects when the terminal reports an error, without an error listener of its own', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.emit('error', Object.assign(new Error('EIO: input/output error'), { code: 'EIO' }));
    expect(await stateOf(pending)).toBe('rejected');
  });
});

/** The output of a fake terminal: the escape sequences and label written to it. */
function recordingOutput(written: string[]): NodeJS.WriteStream {
  return { write: (text: string) => { written.push(text); return true; } } as unknown as NodeJS.WriteStream;
}

describe('readHiddenValue with bracketed paste', () => {
  it('turns bracketed paste on while the value is read, and off once it is read', async () => {
    const tty = new FakeTty();
    const written: string[] = [];
    const pending = readHiddenValue('Value', asStream(tty), recordingOutput(written));
    expect(written.join('')).toContain('\x1b[?2004h');
    tty.type('sk-123\r');
    await expect(pending).resolves.toBe('sk-123');
    expect(written.join('')).toContain('\x1b[?2004l');
  });

  it('refuses a paste of several lines whose reads are split, instead of keeping its first line', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('\x1b[200~line1\r');
    tty.type('line2\r\x1b[201~');
    await expect(pending).rejects.toThrow('--value-file');
  });

  it('refuses a paste of several lines whose start marker is split over two reads', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('\x1b[2');
    tty.type('00~line1\r');
    tty.type('line2\r\x1b[201~');
    await expect(pending).rejects.toThrow('--value-file');
  });

  it('keeps a one-line paste whose end marker is split over two reads', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('\x1b[200~sk-123\r\x1b[2');
    tty.type('01~');
    await expect(pending).resolves.toBe('sk-123');
  });

  it('takes a plain Enter after a one-line paste as the end of the value', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('\x1b[200~sk-123\x1b[201~');
    tty.type('\r');
    await expect(pending).resolves.toBe('sk-123');
  });

  it.each([
    ['the terminal ends', (tty: FakeTty) => tty.emit('end')],
    ['the terminal fails', (tty: FakeTty) => tty.emit('error', new Error('EIO: input/output error'))],
    ['Ctrl-C is pressed', (tty: FakeTty) => tty.type('\x1b[200~sk-1\x03')],
  ])('turns bracketed paste off when %s before the value ends', async (_name, stop) => {
    const tty = new FakeTty();
    const written: string[] = [];
    const pending = readHiddenValue('Value', asStream(tty), recordingOutput(written));
    stop(tty);
    await expect(pending).rejects.toThrow();
    expect(written.join('')).toContain('\x1b[?2004h');
    expect(written.join('')).toContain('\x1b[?2004l');
  });

  it('reads a refused paste to its end marker, so no part of it is left for the shell', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('\x1b[200~line1\rline2\r');
    expect(await stateOf(pending)).toBe('pending');
    tty.type('line3\r');
    expect(await stateOf(pending)).toBe('pending');
    expect(tty.listenerCount('data')).toBe(1);
    tty.type('\x1b[201~');
    await expect(pending).rejects.toThrow('--value-file');
    expect(tty.listenerCount('data')).toBe(0);
  });

  it('refuses a paste whose end marker is split over two reads, and keeps the read open until the marker is complete', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('\x1b[200~line1\r');
    tty.type('line2\r\x1b[2');
    expect(await stateOf(pending)).toBe('pending');
    tty.type('01~');
    await expect(pending).rejects.toThrow('--value-file');
  });

  it('ends at once on Ctrl-C while a refused paste is read', async () => {
    const tty = new FakeTty();
    const pending = readHiddenValue('Value', asStream(tty), output);
    tty.type('\x1b[200~line1\rline2');
    tty.type('\x03');
    expect(await stateOf(pending)).toBe('rejected');
    await expect(pending).rejects.toThrow('cancelled');
    expect(tty.listenerCount('data')).toBe(0);
  });

  it('refuses a paste whose end marker never comes, once the terminal has been silent for a second', async () => {
    vi.useFakeTimers();
    try {
      const tty = new FakeTty();
      const pending = readHiddenValue('Value', asStream(tty), output);
      tty.type('\x1b[200~line1\rline2\r');
      vi.advanceTimersByTime(900);
      tty.type('line3\r');
      vi.advanceTimersByTime(900);
      expect(tty.listenerCount('data')).toBe(1);
      vi.advanceTimersByTime(100);
      expect(tty.listenerCount('data')).toBe(0);
      await expect(pending).rejects.toThrow('--value-file');
    } finally {
      vi.useRealTimers();
    }
  });
});
