/**
 * Runs the `omc features` screen on a real terminal: raw mode, keys, resizing, signals and putting the terminal back. What the
 * screen shows and what a key does is in `render.ts` and `state.ts`; what it reads and saves comes only from `ScreenDeps`.
 */

import type { EventEmitter } from 'node:events';
import { emitKeypressEvents, type Interface, type Key } from 'node:readline';
import type { Change, ChangeResult, Finding, PanelModel, ScreenDeps } from '../../features/feature-panel/types.js';
import { closingLines, plainLines, render, type Size } from './render.js';
import { exitCodeOf, initialState, update, type Command, type KeyName, type ScreenEvent } from './state.js';

/** The terminal and the process, so that a test can pass its own. */
export interface ScreenIo {
  input: NodeJS.ReadStream;
  output: NodeJS.WriteStream;
  env: NodeJS.ProcessEnv;
  /** The Node version, as `process.versions.node`: a test passes its own. */
  nodeVersion: string;
  /** Emits the signals, `exit` and `uncaughtExceptionMonitor`: the process itself outside tests. */
  process: EventEmitter;
}

const ESC = '\u001b';
// The other screen buffer, no cursor, and marks around pasted text so that it is never read as keys.
const ENTER_SCREEN = `${ESC}[?1049h${ESC}[?25l${ESC}[?2004h${ESC}[2J`;
const LEAVE_SCREEN = `${ESC}[?2004l${ESC}[?25h${ESC}[?1049l`;
/** How long a lone Esc waits for the rest of a key sequence. The default of half a second feels broken. */
const ESCAPE_WAIT_MS = 50;
const SIGNAL_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

/** Thrown into a running save to stop it between two changes: the changes that did not start are never started. */
class SaveStopped extends Error {}

type Ending = { code: number } | { error: unknown };

function processIo(): ScreenIo {
  return { input: process.stdin, output: process.stdout, env: process.env, nodeVersion: process.versions.node, process };
}

/** Node reads the paste markers from 20.6.0 on. Before that, pasted text arrives as keys, and a pasted `y` could save. */
function readsPasteMarkers(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > 20 || (major === 20 && minor >= 6);
}

/** True when the screen can be shown: both ends are a terminal that can move the cursor, and Node can tell pasted text apart. */
export function canShowScreen(io: Pick<ScreenIo, 'input' | 'output' | 'env' | 'nodeVersion'> = processIo()): boolean {
  return (
    io.input.isTTY === true &&
    io.output.isTTY === true &&
    typeof io.input.setRawMode === 'function' &&
    io.env.TERM !== 'dumb' &&
    readsPasteMarkers(io.nodeVersion)
  );
}

/** NO_COLOR with any text turns colour off. Without it the terminal decides. */
function wantsColor({ output, env }: ScreenIo): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  return typeof output.hasColors !== 'function' || output.hasColors(env);
}

function sizeOf(output: NodeJS.WriteStream): Size {
  return { columns: output.columns || 80, rows: output.rows || 24 };
}

const KEY_NAMES: Readonly<Record<string, KeyName>> = {
  up: 'up',
  down: 'down',
  left: 'left',
  right: 'right',
  pageup: 'page-up',
  pagedown: 'page-down',
  home: 'home',
  end: 'end',
  return: 'enter',
  enter: 'enter',
  escape: 'escape',
  backspace: 'backspace',
};

function isInterrupt(key: Key): boolean {
  return key.ctrl === true && key.name === 'c';
}

/** The event of one key press, or undefined for a key the screen does not use. */
function eventOf(text: string | undefined, key: Key): ScreenEvent | undefined {
  if (isInterrupt(key)) return { type: 'key', key: 'interrupt' };
  if (key.name === 'tab') return { type: 'key', key: key.shift === true ? 'back-tab' : 'tab' };
  // Node reports a lone Esc with `meta` set.
  if (key.name === 'escape') return { type: 'key', key: 'escape' };
  if (key.ctrl === true || key.meta === true) return undefined;
  const name = key.name !== undefined && Object.hasOwn(KEY_NAMES, key.name) ? KEY_NAMES[key.name] : undefined;
  if (name !== undefined) return { type: 'key', key: name };
  return text === undefined || /\p{Cc}/u.test(text) ? undefined : { type: 'text', text };
}

function quietly(action: () => void): void {
  try {
    action();
  } catch {
    // The terminal may be gone already. The other steps of putting it back still run.
  }
}

/**
 * Shows the screen until the user quits and resolves to the exit code: 0, 1 when a change did not go through, or 128 plus the
 * number of a signal. However it ends, the terminal gets its mode, cursor and content back first; then the saved changes are
 * printed. Without a usable terminal it prints the list as text.
 *
 * Ctrl+C or a signal during a save lets the running step finish. `apply` calls `onResult` between two changes, and an error
 * thrown there keeps it from starting the next one.
 */
export function runFeaturesScreen(deps: ScreenDeps, io: ScreenIo = processIo()): Promise<number> {
  const { input, output } = io;
  if (!canShowScreen(io)) {
    output.write(`${plainLines(deps.model).join('\n')}\n`);
    return Promise.resolve(0);
  }

  return new Promise<number>((resolve, reject) => {
    const color = wantsColor(io);
    const wasRaw = input.isRaw === true;
    let state = initialState(deps.model);
    let drawn: string[] = [];
    let restored = false;
    let closed = false;
    /** The terminal is gone, so nothing can be printed on it. */
    let lost = false;
    let saving = false;
    let stopping = false;
    /** The first reason to end. It waits for a running save. */
    let ending: Ending | undefined;
    /** The text of a paste that is still arriving. */
    let pasted: string | undefined;

    const restore = (): void => {
      if (restored) return;
      restored = true;
      quietly(() => output.write(LEAVE_SCREEN));
      quietly(() => input.setRawMode(wasRaw));
      quietly(() => input.pause());
    };

    const end = (reason: Ending): void => {
      ending ??= reason;
      if ('error' in ending || lost) restore();
      if (saving) {
        stopping = true;
        return;
      }
      if (closed) return;
      closed = true;
      restore();
      for (const [emitter, name, listener] of listeners) emitter.removeListener(name, listener);
      if (lost) {
        // A lost terminal can still report errors for what was written to it.
        input.on('error', () => {});
        output.on('error', () => {});
      } else {
        quietly(() => {
          const lines = closingLines(state, { columns: sizeOf(output).columns, color });
          if (lines.length > 0) output.write(`${lines.join('\n')}\n`);
        });
      }
      if ('error' in ending) reject(ending.error);
      else resolve(ending.code);
    };

    /** Draws the state. Only lines that changed are written, so the screen does not flicker. */
    const draw = (): void => {
      if (restored) return;
      const size = sizeOf(output);
      // The first pass measures: it tells the state how far the view scrolls and what is visible.
      state = update(state, { type: 'measured', layout: render(state, size, { color }).layout }).state;
      const { lines } = render(state, size, { color });
      const changed = lines.map((line, row) => (line === drawn[row] ? '' : `${ESC}[${row + 1};1H${line}${ESC}[K`)).join('');
      drawn = lines;
      if (changed !== '') output.write(changed);
    };

    const dispatch = (event: ScreenEvent): void => {
      if (closed) return;
      try {
        const step = update(state, event);
        state = step.state;
        draw();
        if (step.command !== undefined) run(step.command);
      } catch (error) {
        end({ error });
      }
    };

    const save = async (changes: Change[]): Promise<void> => {
      saving = true;
      const seen: ChangeResult[] = [];
      let results: ChangeResult[] = seen;
      try {
        results = await deps.apply(changes, (result) => {
          seen.push(result);
          dispatch({ type: 'result', result });
          if (stopping && seen.length < changes.length) throw new SaveStopped();
        });
      } catch {
        // Stopped, or failed on the way. `seen` holds every change that was finished; the screen reports the others as skipped.
        // The error itself is not shown: it may quote a settings file.
      }
      let model: PanelModel | undefined;
      try {
        model = deps.reload();
      } catch {
        model = undefined;
      }
      saving = false;
      dispatch({ type: 'saved', results, model });
      if (ending !== undefined) end(ending);
    };

    const diagnose = async (id: string, ticket: number): Promise<void> => {
      let findings: Finding[] | undefined;
      try {
        findings = await deps.diagnose(id);
      } catch {
        findings = undefined;
      }
      dispatch({ type: 'diagnosed', ticket, findings });
    };

    const run = (command: Command): void => {
      switch (command.kind) {
        case 'save':
          void save(command.changes);
          return;
        case 'stop-save':
          stopping = true;
          return;
        case 'diagnose':
          void diagnose(command.id, command.ticket);
          return;
        case 'quit':
          end({ code: exitCodeOf(state) });
          return;
      }
    };

    const onKey = (text: string | undefined, key: Key): void => {
      if (key.name === 'paste-start') {
        pasted = '';
        return;
      }
      if (pasted !== undefined && !isInterrupt(key)) {
        if (key.name !== 'paste-end') {
          pasted += text ?? '';
          return;
        }
        const event: ScreenEvent = { type: 'paste', text: pasted };
        pasted = undefined;
        dispatch(event);
        return;
      }
      pasted = undefined;
      const event = eventOf(text, key);
      if (event !== undefined) dispatch(event);
    };

    const onResize = (): void => {
      if (restored) return;
      drawn = [];
      try {
        output.write(`${ESC}[2J`);
        draw();
      } catch (error) {
        end({ error });
      }
    };

    const onLost = (): void => {
      lost = true;
      end({ code: SIGNAL_CODES.SIGHUP });
    };

    const onSignal = (name: keyof typeof SIGNAL_CODES): void => {
      dispatch({ type: 'stop' });
      if (name === 'SIGHUP') onLost();
      else end({ code: SIGNAL_CODES[name] });
    };

    const listeners: ReadonlyArray<readonly [emitter: EventEmitter, name: string, listener: (...args: any[]) => void]> = [
      [input, 'keypress', onKey],
      [input, 'end', onLost],
      [input, 'close', onLost],
      [input, 'error', onLost],
      [output, 'error', onLost],
      [output, 'resize', onResize],
      ...(Object.keys(SIGNAL_CODES) as Array<keyof typeof SIGNAL_CODES>).map(
        (name) => [io.process, name, () => onSignal(name)] as const,
      ),
      // Something else ended the process. The monitor event comes before Node prints the error, so the error stays readable.
      [io.process, 'exit', restore],
      [io.process, 'uncaughtExceptionMonitor', restore],
    ];

    try {
      input.setRawMode(true);
      // Node reads only `escapeCodeTimeout` of the second argument when there is no readline interface.
      emitKeypressEvents(input, { escapeCodeTimeout: ESCAPE_WAIT_MS } as unknown as Interface);
      for (const [emitter, name, listener] of listeners) emitter.on(name, listener);
      input.resume();
      output.write(ENTER_SCREEN);
      draw();
    } catch (error) {
      end({ error });
    }
  });
}
