import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChatObserver, replayEvents, runSource } from '../observer.js';
import { claudeChildPath, extractNotes } from '../extract.js';
import { wikiHandler } from '../ingest.js';
import { ChatRegistry, slugify } from '../projects.js';
import { DEFAULT_WINDOW_OPTIONS, WindowCollector, type ChatWindow } from '../windows.js';
import { readReplayFile } from '../sources/replay.js';
import { getWikiDir, readAllPages, resolvePageFilename } from '../../../hooks/wiki/storage.js';
import { ingestKnowledge } from '../../../hooks/wiki/ingest.js';
import type { ChatEvent, ChatSource } from '../types.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/two-chats.jsonl', import.meta.url));
const T0 = Date.parse('2026-12-18T10:00:00Z');

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chat-observer-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function event(partial: Partial<ChatEvent> & Pick<ChatEvent, 'id' | 'ts'>): ChatEvent {
  return { chatId: 'chat-a', chatName: 'Weekend crew', author: '+15551230001', text: 'hi', kind: 'message', direct: false, ...partial };
}

function windowOf(lines: ChatEvent[]): ChatWindow {
  const collector = new WindowCollector(DEFAULT_WINDOW_OPTIONS);
  for (const line of lines) collector.add(line, line.ts);
  const [window] = collector.drain();
  if (!window) throw new Error('no window');
  return window;
}

function observerWith(handle: (window: ChatWindow) => Promise<void>, log: (message: string) => void = () => {}, includeDirect = false, onlyChats: string[] = []) {
  // A failed write waits before its next try; the tests do not wait for the real delay.
  return new ChatObserver({ sourceId: 'imessage', windows: DEFAULT_WINDOW_OPTIONS, includeDirect, onlyChats, handle, log, retryBaseMs: 1 });
}

describe('replay of the two-chat fixture', () => {
  it('turns the fixture into three windows: two of the group chat and one of the work chat', async () => {
    const handled: ChatWindow[] = [];
    const observer = observerWith(async window => {
      handled.push(window);
    });
    await replayEvents(readReplayFile(FIXTURE), observer);
    // The work chat has been quiet for 10 minutes at the 10:15 tick, so it is handed over before the group's second window.
    expect(handled.map(window => [window.chatName, window.lines.length])).toEqual([
      ['Weekend crew', 3],
      ['Work', 1],
      ['Weekend crew', 2],
    ]);
  });
});

describe('chat observer', () => {
  it('skips a chat without a known name and logs it', async () => {
    const logs: string[] = [];
    const handled: ChatWindow[] = [];
    const observer = observerWith(async window => {
      handled.push(window);
    }, message => logs.push(message));
    observer.accept(event({ id: 'm1', ts: T0, chatName: '' }), T0);
    observer.drain();
    await observer.settle();
    expect(handled).toEqual([]);
    expect(logs.some(message => message.includes('no known name'))).toBe(true);
  });

  it('keeps messages of direct chats out unless asked', async () => {
    const handled: ChatWindow[] = [];
    const observer = observerWith(async window => {
      handled.push(window);
    });
    observer.accept(event({ id: 'm1', ts: T0, direct: true, chatName: 'Alex' }), T0);
    observer.drain();
    await observer.settle();
    expect(handled).toEqual([]);
  });

  it('keeps only the chats named with onlyChats', async () => {
    const handled: ChatWindow[] = [];
    const observer = observerWith(async window => {
      handled.push(window);
    }, () => {}, false, ['chat-b']);
    observer.accept(event({ id: 'm1', ts: T0 }), T0);
    observer.accept(event({ id: 'm2', ts: T0, chatId: 'chat-b', chatName: 'Work' }), T0);
    observer.drain();
    await observer.settle();
    expect(handled.map(window => window.chatId)).toEqual(['chat-b']);
  });

  it('holds at most 20 windows for a slow worker and logs each refused one', async () => {
    const logs: string[] = [];
    const handled: ChatWindow[] = [];
    let open!: () => void;
    const gate = new Promise<void>(resolve => {
      open = resolve;
    });
    const observer = observerWith(async window => {
      handled.push(window);
      await gate;
    }, message => logs.push(message));
    for (let i = 0; i < 25; i += 1) {
      observer.accept(event({ id: `m${i}`, ts: T0, chatId: `chat-${i}`, chatName: `Chat ${i}` }), T0);
    }
    observer.drain();
    open();
    await observer.settle();
    expect(handled).toHaveLength(20);
    expect(logs.filter(message => message.includes('queue is full'))).toHaveLength(5);
  });
});

describe('thread replies in a history read', () => {
  it('a reply in a thread does not close the window of its channel', async () => {
    const handled: ChatWindow[] = [];
    const observer = observerWith(async window => {
      handled.push(window);
    });
    // The reply comes 30 minutes after the first message and before the second one, as Slack returns thread replies.
    await replayEvents(
      [event({ id: 'm1', ts: T0 }), event({ id: 'r1', ts: T0 + 30 * 60_000, thread: 'root' }), event({ id: 'm2', ts: T0 + 2 * 60_000 })],
      observer,
    );
    expect(handled.filter(window => window.thread === undefined).map(window => window.lines.length)).toEqual([2]);
    expect(handled.filter(window => window.thread === 'root').map(window => window.lines.length)).toEqual([1]);
  });
});

describe('retries of a failed write', () => {
  it('waits twice as long after each failed try, then gives up after the last one', async () => {
    const waits: number[] = [];
    let attempts = 0;
    const observer = new ChatObserver({
      sourceId: 'imessage',
      windows: DEFAULT_WINDOW_OPTIONS,
      includeDirect: false,
      onlyChats: [],
      handle: async () => {
        attempts += 1;
        throw new Error('the model call exited with code 1');
      },
      log: () => {},
      retryBaseMs: 30,
      wait: async ms => {
        waits.push(ms);
      },
    });
    observer.accept(event({ id: 'm1', ts: T0 }), T0);
    observer.drain();
    await observer.settle();
    expect(attempts).toBe(3);
    expect(waits).toEqual([30, 60]);
    expect(observer.abandoned).toBe(1);
  });
});

describe('replay keeps every window', () => {
  it('hands over all windows of a replay that spans hours, with more than 20 of them waiting', async () => {
    // Each chat speaks 15 minutes after the one before it, so every window closes at the next event: 30 windows over 7 hours.
    const events = Array.from({ length: 30 }, (_, i) => event({ id: `m${i}`, ts: T0 + i * 15 * 60_000, chatId: `chat-${i}`, chatName: `Chat ${i}` }));
    const logs: string[] = [];
    const handled: ChatWindow[] = [];
    const observer = new ChatObserver({
      sourceId: 'replay',
      windows: DEFAULT_WINDOW_OPTIONS,
      includeDirect: false,
      onlyChats: [],
      handle: async window => {
        handled.push(window);
      },
      log: message => logs.push(message),
      replay: true,
    });
    await replayEvents(events, observer);
    expect(handled).toHaveLength(30);
    expect(logs).toEqual([]);
  });
});

describe('live windows and history reads share the queue', () => {
  it('writes a live window of another chat ahead of a history read that outlasts the wait limit, and keeps the history in order', async () => {
    let now = T0;
    const written: string[] = [];
    const logs: string[] = [];
    const observer: ChatObserver = new ChatObserver({
      sourceId: 'slack',
      windows: { ...DEFAULT_WINDOW_OPTIONS, maxLines: 1 },
      includeDirect: false,
      onlyChats: [],
      now: () => now,
      log: message => logs.push(message),
      handle: async window => {
        // Each write takes 30 s on the clock, and the timer moves the observer's clock along with it.
        now += 30_000;
        observer.tick(now);
        written.push(window.lines[0].text);
      },
    });
    const backlog = Array.from({ length: 25 }, (_, i) => event({ id: `b${i}`, ts: T0 + i, chatId: 'chat-b', chatName: 'Backlog', thread: `t${i}`, text: `backlog ${i}` }));
    for (const line of backlog) observer.accept(line, T0, { replay: true });
    observer.accept(event({ id: 'a1', ts: T0, chatId: 'chat-a', chatName: 'Live', text: 'live a' }), T0);
    await observer.settle();
    // The 25 history windows take 12.5 minutes, longer than the 10-minute wait: the live window is written among them, not skipped.
    expect(written).toContain('live a');
    expect(written.filter(text => text !== 'live a')).toEqual(backlog.map(line => line.text));
    expect(logs).toEqual([]);
  });
});

describe('a history read does not move the live clock', () => {
  it('retries a live window with the time it was queued at, not with the time of a history event', async () => {
    let now = T0;
    const written: string[] = [];
    let failed = false;
    const observer: ChatObserver = new ChatObserver({
      sourceId: 'slack',
      windows: { ...DEFAULT_WINDOW_OPTIONS, maxLines: 1 },
      includeDirect: false,
      onlyChats: [],
      now: () => now,
      log: () => {},
      retryBaseMs: 1,
      wait: async ms => {
        // The retry waits on the clock, and the timer moves the observer's clock along with it.
        now += ms;
        observer.tick(now);
      },
      handle: async window => {
        if (window.chatId === 'chat-a' && !failed) {
          failed = true;
          throw new Error('model unreachable');
        }
        written.push(window.lines[0].text);
      },
    });
    observer.accept(event({ id: 'a1', ts: T0, chatId: 'chat-a', chatName: 'Live', text: 'live a' }), T0);
    // A history event from a day earlier arrives while the live window waits for its retry.
    const day = 24 * 60 * 60_000;
    observer.accept(event({ id: 'b1', ts: T0 - day, chatId: 'chat-b', chatName: 'Backlog', text: 'history b' }), T0 - day, { replay: true });
    await observer.settle();
    expect(written.sort()).toEqual(['history b', 'live a']);
  });
});

describe('model extraction', () => {
  it('sends the window with the secret masked and asks for a single answer', async () => {
    const prompts: string[] = [];
    const run = async (options: { prompt: string }) => {
      prompts.push(options.prompt);
      return { code: 0, signal: null, stdout: JSON.stringify({ result: 'NONE' }), stderr: '', timedOut: false, error: null };
    };
    const window = windowOf([event({ id: 'm1', ts: T0, text: 'deploy with sk-ant-api03-abcdefghijklmnop please' })]);
    await extractNotes(window, {}, run);
    expect(prompts).toHaveLength(1);
    // Nothing of the secret after its sk- prefix reaches the prompt, and the mask is there, whatever the prefix looks like.
    for (const part of ['ant-api03', 'abcdefghijklmnop']) expect(prompts[0]).not.toContain(part);
    expect(prompts[0]).toContain('****');
  });

  it('returns no notes when the model answers NONE', async () => {
    const run = async () => ({ code: 0, signal: null, stdout: JSON.stringify({ result: 'NONE' }), stderr: '', timedOut: false, error: null });
    const window = windowOf([event({ id: 'm1', ts: T0 })]);
    expect(await extractNotes(window, {}, run)).toBeNull();
  });

  it('writes a wiki page with the chat tag through an injected extractor', async () => {
    const registry = new ChatRegistry(join(root, 'observer', 'chats.json'));
    const observer = observerWith(wikiHandler({
      root,
      sourceId: 'imessage',
      registry,
      contacts: {},
      log: () => {},
      extract: async () => 'Decision: Saturday at 13:00 at Mala.',
    }));
    observer.accept(event({ id: 'm1', ts: T0, text: 'Lunch on Saturday at 13:00?' }), T0);
    observer.drain();
    await observer.settle();
    const project = registry.projectFor('imessage', 'chat-a', 'Weekend crew');
    const page = readAllPages(root).find(candidate => candidate.frontmatter.title === project.project);
    expect(page).toBeDefined();
    expect(page!.frontmatter.tags).toEqual(expect.arrayContaining(['chat', project.slug]));
    expect(page!.content).toContain('Decision: Saturday at 13:00 at Mala.');
  });

  it('logs the unreadable tags that a window replaces on an existing chat page', async () => {
    const registry = new ChatRegistry(join(root, 'observer', 'chats.json'));
    const chat = registry.projectFor('imessage', 'chat-a', 'Weekend crew');
    ingestKnowledge(root, { title: chat.project, content: 'Earlier notes.', tags: ['chat', chat.slug], category: 'reference' });
    const file = join(getWikiDir(root), resolvePageFilename(root, chat.project));
    writeFileSync(file, readFileSync(file, 'utf-8').replace(/^tags: .*$/m, 'tags:\n  key: value'));
    const logs: string[] = [];
    const observer = observerWith(wikiHandler({
      root,
      sourceId: 'imessage',
      registry,
      contacts: {},
      log: message => { logs.push(message); },
      extract: async () => 'Decision: Saturday at 13:00 at Mala.',
    }));
    observer.accept(event({ id: 'm1', ts: T0, text: 'Lunch on Saturday at 13:00?' }), T0);
    observer.drain();
    await observer.settle();
    expect(logs.join('\n')).toMatch(/Warning: \S+: unreadable tags replaced by this ingest/);
    expect(logs.join('\n')).toContain(JSON.stringify(['tags:', '  key: value']));
  });
});

describe('project names', () => {
  it('keeps the project of a chat when the group is renamed', () => {
    const registry = new ChatRegistry(join(root, 'chats.json'));
    const first = registry.projectFor('imessage', 'chat-a', 'Weekend crew');
    const renamed = registry.projectFor('imessage', 'chat-a', 'Weekend crew 2.0');
    expect(renamed.project).toBe(first.project);
    expect(first.project).toMatch(/^imessage-weekend-crew-[0-9a-f]{8}$/);
  });

  it('records the project in the chats file without any message text', () => {
    const file = join(root, 'chats.json');
    new ChatRegistry(file).projectFor('imessage', 'chat-a', 'Weekend crew');
    const stored = readFileSync(file, 'utf8');
    expect(stored).toContain('imessage-weekend-crew-');
    expect(stored).not.toContain('Lunch');
  });

  it('turns a group name into a short ascii slug', () => {
    expect(slugify('Weekend crew 🎉')).toBe('weekend-crew');
    expect(slugify('Łódź team')).toBe('odz-team');
    expect(slugify('🎉🎉')).toBe('chat');
  });
});

describe('history read of a source', () => {
  it('hands over every window, past the live queue limit, and reports each one once written', async () => {
    const handled: ChatWindow[] = [];
    const stored: string[] = [];
    const observer = observerWith(async window => {
      handled.push(window);
    });
    const source: ChatSource = {
      id: 'slack',
      start: async onEvent => {
        for (let i = 0; i < 25; i += 1) onEvent(event({ id: `m${i}`, ts: T0 + i, chatId: `chat-${i}`, chatName: `Chat ${i}` }));
      },
      stop: async () => {},
    };
    await runSource(source, observer, { replay: true, onStored: window => stored.push(window.chatId) });
    expect(handled).toHaveLength(25);
    expect(stored).toHaveLength(25);
  });

  it('closes conversations on the event time of a history read, so a day-long gap starts a new one', async () => {
    const handled: ChatWindow[] = [];
    const observer = observerWith(async window => {
      handled.push(window);
    });
    const day = 24 * 60 * 60_000;
    const source: ChatSource = {
      id: 'slack',
      start: async onEvent => {
        for (let i = 0; i < 3; i += 1) onEvent(event({ id: `m${i}`, ts: T0 + i * day }));
      },
      stop: async () => {},
    };
    await runSource(source, observer, { replay: true });
    expect(handled.map(window => window.conversation)).toEqual([1, 2, 3]);
  });

  it('tries a window again when its write failed, and reports it only once written', async () => {
    const logs: string[] = [];
    const stored: string[] = [];
    let attempts = 0;
    const observer = observerWith(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('the model call exited with code 1');
    }, message => logs.push(message));
    const source: ChatSource = {
      id: 'imessage',
      start: async onEvent => {
        onEvent(event({ id: 'm1', ts: T0 }));
      },
      stop: async () => {},
    };
    await runSource(source, observer, { replay: true, onStored: window => stored.push(window.chatId) });
    expect(attempts).toBe(2);
    expect(stored).toEqual(['chat-a']);
    expect(logs.some(message => message.includes('exited with code 1'))).toBe(true);
  });
});

describe('history read reaches the caught-up point', () => {
  it('hands over every quiet window at the caught-up, past the live queue limit, before the run turns live', async () => {
    let now = T0 + 60 * 60_000;
    const handled: ChatWindow[] = [];
    let allHanded!: () => void;
    const done = new Promise<void>(resolve => {
      allHanded = resolve;
    });
    const observer = new ChatObserver({
      sourceId: 'slack',
      windows: DEFAULT_WINDOW_OPTIONS,
      includeDirect: false,
      onlyChats: [],
      handle: async window => {
        handled.push(window);
        if (handled.length === 25) allHanded();
      },
      log: () => {},
      now: () => now,
    });
    const source: ChatSource = {
      id: 'slack',
      start: async (onEvent, onCaughtUp) => {
        for (let i = 0; i < 25; i += 1) onEvent(event({ id: `m${i}`, ts: T0 + i, thread: `root-${i}` }));
        onCaughtUp?.();
        await Promise.race([done, new Promise(resolve => setTimeout(resolve, 2_000))]);
      },
      stop: async () => {},
    };
    await runSource(source, observer, { replay: true, tickMs: 1 });
    expect(handled).toHaveLength(25);
  });

  it('keeps the history hand-over of a window still open at the caught-up, so the live limit does not refuse it', async () => {
    let now = T0 + 60_000;
    const handled: ChatWindow[] = [];
    const logs: string[] = [];
    let allHanded!: () => void;
    const done = new Promise<void>(resolve => {
      allHanded = resolve;
    });
    const observer = new ChatObserver({
      sourceId: 'slack',
      windows: DEFAULT_WINDOW_OPTIONS,
      includeDirect: false,
      onlyChats: [],
      handle: async window => {
        handled.push(window);
        if (handled.length === 21) allHanded();
      },
      log: message => logs.push(message),
      now: () => now,
    });
    const source: ChatSource = {
      id: 'slack',
      start: async (onEvent, onCaughtUp) => {
        // Recent by the wall clock, so its window is still open at the caught-up.
        onEvent(event({ id: 'h1', ts: T0, chatId: 'chat-h', chatName: 'History' }));
        onCaughtUp?.();
        // Twenty live windows fill the live limit; the history window is handed over in the same tick, before them.
        for (let i = 0; i < 20; i += 1) onEvent(event({ id: `l${i}`, ts: now, chatId: `chat-${i}`, chatName: `Chat ${i}` }));
        now = T0 + 60 * 60_000;
        await Promise.race([done, new Promise(resolve => setTimeout(resolve, 2_000))]);
      },
      stop: async () => {},
    };
    await runSource(source, observer, { replay: true, tickMs: 1 });
    expect(handled).toHaveLength(21);
    expect(logs.filter(message => message.includes('queue is full'))).toEqual([]);
  });
});

describe('model call failures and masking', () => {
  it('throws with the reason when the model call failed, instead of taking the window for NONE', async () => {
    const run = async () => ({ code: 1, signal: null, stdout: '', stderr: 'Not logged in', timedOut: false, error: null });
    await expect(extractNotes(windowOf([event({ id: 'm1', ts: T0 })]), {}, run)).rejects.toThrow('exited with code 1: Not logged in');
  });

  it('masks a secret that straddles the 200-character cut of the first stderr line', async () => {
    // The key starts at character 191, so it is cut inside its body at 200; written in parts so that this file holds no whole key.
    const run = async () => ({ code: 1, signal: null, stdout: '', stderr: `${'a'.repeat(190)} sk-${'Q'.repeat(24)}`, timedOut: false, error: null });
    const error = await extractNotes(windowOf([event({ id: 'm1', ts: T0 })]), {}, run).then(() => null, (failure: Error) => failure);
    expect(error?.message).toContain('exited with code 1');
    expect(error?.message).not.toContain('Q'.repeat(4));
  });

  it('throws when the call timed out, and when the answer reports an error', async () => {
    const timedOut = async () => ({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true, error: null });
    const failed = async () => ({ code: 0, signal: null, stdout: JSON.stringify({ result: 'Not logged in', is_error: true }), stderr: '', timedOut: false, error: null });
    const window = windowOf([event({ id: 'm1', ts: T0 })]);
    await expect(extractNotes(window, {}, timedOut)).rejects.toThrow('timed out');
    await expect(extractNotes(window, {}, failed)).rejects.toThrow('reported an error');
  });

  it('masks password assignments and provider keys in the prompt, with no switch', async () => {
    const prompts: string[] = [];
    const run = async (options: { prompt: string }) => {
      prompts.push(options.prompt);
      return { code: 0, signal: null, stdout: JSON.stringify({ result: 'NONE' }), stderr: '', timedOut: false, error: null };
    };
    const window = windowOf([event({ id: 'm1', ts: T0, text: 'DB_PASSWORD=hunter2hunter2 and sk-proj-abcdefghijklmnopqrstu' })]);
    await extractNotes(window, {}, run);
    expect(prompts[0]).not.toContain('hunter2hunter2');
    expect(prompts[0]).not.toContain('abcdefghijklmnopqrstu');
  });

  it('masks secrets in the answer the model gives, before the notes are kept', async () => {
    const run = async () => ({ code: 0, signal: null, stdout: JSON.stringify({ result: 'Decision: DB_PASSWORD=hunter2hunter2, key sk-proj-abcdefghijklmnopqrstu' }), stderr: '', timedOut: false, error: null });
    const notes = await extractNotes(windowOf([event({ id: 'm1', ts: T0 })]), {}, run);
    expect(notes).toContain('Decision:');
    expect(notes).not.toContain('hunter2hunter2');
    expect(notes).not.toContain('abcdefghijklmnopqrstu');
  });
});

describe('claude child script', () => {
  it('is found from the source tree, from dist and from the CJS bundle in bridge/', () => {
    const pkg = mkdtempSync(join(root, 'pkg-'));
    const script = join(pkg, 'scripts', 'provider', 'lib', 'claude-child.cjs');
    mkdirSync(join(pkg, 'scripts', 'provider', 'lib'), { recursive: true });
    mkdirSync(join(pkg, 'bridge'), { recursive: true });
    writeFileSync(script, '');
    expect(claudeChildPath(join(pkg, 'bridge'))).toBe(script);
    expect(claudeChildPath(join(pkg, 'src', 'features', 'chat-observer'))).toBe(script);
    expect(claudeChildPath(join(pkg, 'dist', 'features', 'chat-observer'))).toBe(script);
  });

  it('exists in this source tree at the default location', () => {
    expect(existsSync(claudeChildPath())).toBe(true);
  });
});
