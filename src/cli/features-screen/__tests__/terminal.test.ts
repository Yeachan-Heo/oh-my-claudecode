import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { Change, ChangeResult, FeatureView, PanelModel, ScreenDeps } from '../../../features/feature-panel/types.js';
import { stringWidth } from '../../../utils/string-width.js';
import { canShowScreen, runFeaturesScreen, type ScreenIo } from '../terminal.js';

// runFeaturesScreen on a fake terminal: keys arrive as bytes, and what it writes is replayed on a small model of a screen.
// Signals are events on a fake process, so no test sends a real one.

class FakeInput extends EventEmitter {
  isTTY = true;
  isRaw = false;
  paused = true;
  setRawMode(flag: boolean): this {
    this.isRaw = flag;
    return this;
  }
  resume(): this {
    this.paused = false;
    return this;
  }
  pause(): this {
    this.paused = true;
    return this;
  }
}

class FakeOutput extends EventEmitter {
  isTTY = true;
  written = '';
  /** Makes a write of a frame fail, as a drawing error would. */
  failNext = false;
  constructor(
    public columns = 80,
    public rows = 24,
  ) {
    super();
  }
  hasColors(): boolean {
    return true;
  }
  write(text: string): boolean {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('write failed');
    }
    this.written += text;
    return true;
  }

  /** The rows of the screen after everything that was written since the last clear. */
  screen(): string[] {
    const rows: string[] = Array.from({ length: this.rows }, () => '');
    const since = this.written.slice(this.written.lastIndexOf('\u001b[2J'));
    for (const [, row, text] of since.matchAll(/\u001b\[(\d+);1H([^]*?)\u001b\[K/g)) rows[Number(row) - 1] = text;
    return rows;
  }
}

function feature(id: string, title: string, overrides: Partial<FeatureView> = {}): FeatureView {
  return {
    state: 'off',
    source: 'default',
    whenUnset: { state: 'off' },
    effects: [],
    canToggle: true,
    canReset: true,
    offByUser: false,
    revision: `rev-${id}`,
    id,
    title,
    summary: `What ${title} gives you.`,
    group: 'memory',
    offeredByHand: false,
    requires: [],
    appliesAfter: 'restart',
    settings: [],
    searchNames: [id],
    docs: 'docs/FEATURES.md',
    ...overrides,
    missing: overrides.missing ?? [],
    gaps: (overrides.missing ?? []).map((text) => ({ kind: 'missing' as const, text })),
  };
}

const MODEL: PanelModel = {
  groups: [{ id: 'memory', title: 'Memory and knowledge' }],
  features: [
    feature('first', 'First feature', { effects: [{ kind: 'costs-money', when: 'on', text: 'Every call is billed.' }], missing: ['Set SAMPLE_API_KEY.'] }),
    feature('second', 'Second feature'),
    feature('third', 'Third feature'),
  ],
};

const DOWN = '\u001b[B';
/** Opens the group, marks the three features and opens the confirmation. */
const MARK_ALL = [DOWN, DOWN, '\r', ' ', 'j', ' ', 'j', ' ', 's'];
const CTRL_C = '\u0003';
const RESTORED = '\u001b[?2004l\u001b[?25h\u001b[?1049l';

const changed = (change: Change): ChangeResult => ({ target: change.target, status: 'changed', message: '' });

/** One turn of the event loop, so that promises settle. */
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Session {
  input: FakeInput;
  output: FakeOutput;
  process: EventEmitter;
  /** The batches that reached `apply`. */
  applied: Change[][];
  ended: Promise<number>;
  type(...keys: string[]): Promise<void>;
}

const NODE_WITH_PASTE = '22.12.0';

function start(
  options: { deps?: Partial<ScreenDeps>; env?: NodeJS.ProcessEnv; output?: FakeOutput; input?: FakeInput; nodeVersion?: string } = {},
): Session {
  const { deps = {}, env = {}, output = new FakeOutput(), input = new FakeInput(), nodeVersion = NODE_WITH_PASTE } = options;
  const fakeProcess = new EventEmitter();
  const applied: Change[][] = [];
  const all: ScreenDeps = {
    model: MODEL,
    catalog: { bundles: [], standalone: [], conflicts: [], guides: { bundles: {}, features: {}, options: {} } },
    reload: () => MODEL,
    apply: async (changes, onResult) => {
      applied.push(changes);
      return changes.map((change) => {
        const result = changed(change);
        onResult(result);
        return result;
      });
    },
    diagnose: async () => [{ status: 'ok', message: 'All good.' }],
    ...deps,
  };
  const io: ScreenIo = {
    input: input as unknown as NodeJS.ReadStream,
    output: output as unknown as NodeJS.WriteStream,
    env,
    nodeVersion,
    process: fakeProcess,
  };
  const ended = runFeaturesScreen(all, io);
  return {
    input,
    output,
    process: fakeProcess,
    applied,
    ended,
    async type(...keys) {
      for (const key of keys) {
        input.emit('data', Buffer.from(key, 'utf8'));
        await turn();
      }
    },
  };
}

/** `apply` that waits before each result until the test lets the step finish, as a running command does. */
function steps(): { apply: ScreenDeps['apply']; started: string[]; finishStep(): Promise<void> } {
  const started: string[] = [];
  let release: () => void = () => {};
  return {
    started,
    async apply(changes, onResult, shouldStop) {
      const results: ChangeResult[] = [];
      for (const change of changes) {
        if (shouldStop?.()) {
          const skipped: ChangeResult = {
            target: change.target,
            status: 'skipped',
            message: 'The save was stopped before this change was made.',
          };
          results.push(skipped);
          onResult(skipped);
          continue;
        }
        started.push('feature' in change.target ? change.target.feature : change.target.option);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        const result = changed(change);
        results.push(result);
        onResult(result);
      }
      return results;
    },
    async finishStep() {
      release();
      await turn();
    },
  };
}

function expectRestored(session: Session): void {
  expect(session.output.written).toContain(RESTORED);
  expect(session.input.isRaw).toBe(false);
  expect(session.input.paused).toBe(true);
  expect(session.input.listenerCount('keypress')).toBe(0);
  expect(session.process.eventNames()).toEqual([]);
}

/** What was printed on the normal screen after the features screen was closed. */
const afterScreen = (session: Session): string => session.output.written.slice(session.output.written.lastIndexOf(RESTORED) + RESTORED.length);

describe('runFeaturesScreen', () => {
  it('shows the groups, and gives the terminal back on q', async () => {
    const session = start();
    expect(session.input.isRaw).toBe(true);
    expect(session.output.screen().join('\n')).toContain('Memory and knowledge');
    await session.type('q');
    await expect(session.ended).resolves.toBe(0);
    expectRestored(session);
    expect(afterScreen(session)).toBe('');
  });

  it('saves once, with every change, and only after y', async () => {
    const session = start({ env: { NO_COLOR: '1' } });
    await session.type(...MARK_ALL);
    expect(session.output.screen().join('\n')).toContain('Every call is billed.');
    expect(session.output.screen().join('\n')).toContain('Still missing: Set SAMPLE_API_KEY.');
    expect(session.applied).toEqual([]);
    await session.type('\r', ' ');
    expect(session.applied).toEqual([]);
    await session.type('y');
    expect(session.applied).toEqual([
      ['first', 'second', 'third'].map((id) => ({ target: { feature: id }, to: 'on', expected: `rev-${id}` })),
    ]);
    await session.type('q');
    await expect(session.ended).resolves.toBe(0);
    expect(afterScreen(session)).toContain('3 saved');
  });

  it('never reads pasted text as keys', async () => {
    const session = start();
    await session.type(DOWN, DOWN, '\r', '\u001b[200~ sy\u001b[201~');
    expect(session.applied).toEqual([]);
    await session.type('q');
    await expect(session.ended).resolves.toBe(0);
  });

  it('takes a lone Esc as the key to go back', async () => {
    const session = start({ env: { NO_COLOR: '1' } });
    await session.type('?', '\u001b');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(session.output.screen()[0]).toContain('OMC features');
    await session.type('q');
    await session.ended;
  });

  it('shows the findings of a diagnosis, also when it fails', async () => {
    const fine = start({ env: { NO_COLOR: '1' } });
    await fine.type(DOWN, DOWN, '\r', 'd');
    expect(fine.output.screen().join('\n')).toContain('All good.');
    await fine.type('q');
    const broken = start({ env: { NO_COLOR: '1' }, deps: { diagnose: () => Promise.reject(new Error('sample-secret')) } });
    await broken.type(DOWN, DOWN, '\r', 'd');
    expect(broken.output.screen().join('\n')).toContain('ended with an error');
    await broken.type('q');
    expect(broken.output.written).not.toContain('sample-secret');
  });
});

describe('runFeaturesScreen when a save is stopped or fails', () => {
  it('finishes the running step on Ctrl+C, starts no other, and prints what was saved', async () => {
    const running = steps();
    const session = start({ deps: { apply: running.apply } });
    await session.type(...MARK_ALL, 'y');
    await running.finishStep();
    await session.type(CTRL_C);
    expect(running.started).toEqual(['first', 'second']);
    expect(session.input.isRaw).toBe(true);
    await running.finishStep();
    await expect(session.ended).resolves.toBe(1);
    expect(running.started).toEqual(['first', 'second']);
    expectRestored(session);
    const summary = afterScreen(session);
    expect(summary).toContain('2 saved, 1 skipped');
    expect(summary).toContain('First feature → on');
    expect(summary).toContain('The save was stopped before this change was made.');
  });

  it('does the same on a signal, and exits with the code of the signal', async () => {
    const running = steps();
    const session = start({ deps: { apply: running.apply } });
    await session.type(...MARK_ALL, 'y');
    session.process.emit('SIGTERM');
    expect(session.input.isRaw).toBe(true);
    await running.finishStep();
    await expect(session.ended).resolves.toBe(143);
    expect(running.started).toEqual(['first']);
    expectRestored(session);
    expect(afterScreen(session)).toContain('1 saved, 2 skipped');
  });

  it('keeps the results it has when the save fails, does not show the error, and exits with 1', async () => {
    const session = start({
      env: { NO_COLOR: '1' },
      deps: {
        apply: async (changes, onResult) => {
          onResult(changed(changes[0]));
          throw new Error('sample-secret');
        },
      },
    });
    await session.type(...MARK_ALL, 'y');
    expect(session.output.screen()[0]).toContain('1 saved, 2 skipped');
    await session.type('q');
    await expect(session.ended).resolves.toBe(1);
    expect(session.output.written).not.toContain('sample-secret');
  });

  it('exits with 1 when a change is refused', async () => {
    const session = start({
      deps: {
        apply: async (changes, onResult) =>
          changes.map((change) => {
            const result: ChangeResult = { target: change.target, status: 'refused', message: 'It was changed after it was read.' };
            onResult(result);
            return result;
          }),
      },
    });
    await session.type(...MARK_ALL, 'y', 'q');
    await expect(session.ended).resolves.toBe(1);
    expect(afterScreen(session)).toContain('It was changed after it was read.');
  });
});

describe('runFeaturesScreen and the terminal', () => {
  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ])('gives the terminal back on %s', async (signal, code) => {
    const session = start();
    session.process.emit(signal);
    await expect(session.ended).resolves.toBe(code);
    expectRestored(session);
  });

  it('gives the terminal back when drawing fails, and passes the error on', async () => {
    const session = start();
    session.output.failNext = true;
    const failed = expect(session.ended).rejects.toThrow('write failed');
    await session.type('j');
    await failed;
    expectRestored(session);
  });

  it.each(['exit', 'uncaughtExceptionMonitor'])('gives the terminal back on %s of the process', async (event) => {
    const session = start();
    session.process.emit(event);
    expect(session.output.written).toContain(RESTORED);
    expect(session.input.isRaw).toBe(false);
    session.process.emit('SIGTERM');
    await session.ended;
    expect(session.output.written.split(RESTORED)).toHaveLength(2);
  });

  it('ends when the terminal goes away', async () => {
    const session = start();
    session.input.emit('end');
    await expect(session.ended).resolves.toBe(129);
    expectRestored(session);
  });

  it('draws again after a resize, also when the terminal gets too small', async () => {
    const session = start({ env: { NO_COLOR: '1' } });
    for (const [columns, rows, text] of [
      [50, 20, 'Memory and knowledge'],
      [30, 8, 'Please make the terminal'],
      [80, 24, 'Memory and knowledge'],
    ] as const) {
      session.output.columns = columns;
      session.output.rows = rows;
      session.output.emit('resize');
      const screen = session.output.screen();
      expect(screen.join('\n')).toContain(text);
      for (const line of screen) expect(stringWidth(line)).toBeLessThan(columns);
    }
    await session.type('q');
    await session.ended;
  });

  it('writes no colour with NO_COLOR, and colour without it', async () => {
    const plain = start({ env: { NO_COLOR: '1' } });
    const coloured = start({ env: { NO_COLOR: '' } });
    expect(plain.output.written).not.toMatch(/\u001b\[\d+m/);
    expect(coloured.output.written).toMatch(/\u001b\[\d+m/);
    expect(plain.output.screen().join('\n')).toContain('● On now');
    await plain.type('q');
    await coloured.type('q');
  });

  it('prints plain text and changes no mode when the terminal cannot show the screen', async () => {
    const notTerminal = new FakeOutput();
    notTerminal.isTTY = false;
    for (const session of [start({ env: { TERM: 'dumb' } }), start({ output: notTerminal })]) {
      await expect(session.ended).resolves.toBe(0);
      expect(session.output.written).toContain('First feature (first)');
      expect(session.output.written).not.toContain('\u001b');
      expect(session.input.isRaw).toBe(false);
    }
    const input = new FakeInput() as unknown as NodeJS.ReadStream;
    const output = new FakeOutput() as unknown as NodeJS.WriteStream;
    expect(canShowScreen({ input, output, env: { TERM: 'xterm' }, nodeVersion: NODE_WITH_PASTE })).toBe(true);
    expect(canShowScreen({ input, output, env: { TERM: 'dumb' }, nodeVersion: NODE_WITH_PASTE })).toBe(false);
  });

  it('shows the screen only on Node 20.6 or later, where pasted text is read as one piece', () => {
    const input = new FakeInput() as unknown as NodeJS.ReadStream;
    const output = new FakeOutput() as unknown as NodeJS.WriteStream;
    const env = { TERM: 'xterm' };
    for (const nodeVersion of ['20.5.0', '20.5.1']) expect(canShowScreen({ input, output, env, nodeVersion })).toBe(false);
    for (const nodeVersion of ['20.6.0', '22.12.0']) expect(canShowScreen({ input, output, env, nodeVersion })).toBe(true);
  });

  it('prints the list, and changes no mode, on Node 20.5, where pasted text would be read as keys', async () => {
    const session = start({ nodeVersion: '20.5.1' });
    await expect(session.ended).resolves.toBe(0);
    expect(session.output.written).toContain('First feature (first)');
    expect(session.output.written).not.toContain('\u001b');
    expect(session.input.isRaw).toBe(false);
  });
});
