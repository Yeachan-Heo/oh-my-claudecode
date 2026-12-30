/**
 * Runs the `omc features` screen on a real terminal: raw mode, keys, resizing, signals and putting the terminal back. What the
 * screen shows and what a key does is in `render.ts` and `state.ts`; what it reads and saves comes only from `ScreenDeps`.
 */
import { emitKeypressEvents } from 'node:readline';
import { closingLines, plainLines, render } from './render.js';
import { exitCodeOf, initialState, update } from './state.js';
const ESC = '\u001b';
// The other screen buffer, no cursor, and marks around pasted text so that it is never read as keys.
const ENTER_SCREEN = `${ESC}[?1049h${ESC}[?25l${ESC}[?2004h${ESC}[2J`;
const LEAVE_SCREEN = `${ESC}[?2004l${ESC}[?25h${ESC}[?1049l`;
/** How long a lone Esc waits for the rest of a key sequence. The default of half a second feels broken. */
const ESCAPE_WAIT_MS = 50;
const SIGNAL_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
function processIo() {
    return { input: process.stdin, output: process.stdout, env: process.env, nodeVersion: process.versions.node, process };
}
/** Node reads the paste markers from 20.6.0 on. Before that, pasted text arrives as keys, and a pasted `y` could save. */
function readsPasteMarkers(version) {
    const [major = 0, minor = 0] = version.split('.').map(Number);
    return major > 20 || (major === 20 && minor >= 6);
}
/** True when the screen can be shown: both ends are a terminal that can move the cursor, and Node can tell pasted text apart. */
export function canShowScreen(io = processIo()) {
    return (io.input.isTTY === true &&
        io.output.isTTY === true &&
        typeof io.input.setRawMode === 'function' &&
        io.env.TERM !== 'dumb' &&
        readsPasteMarkers(io.nodeVersion));
}
/** NO_COLOR with any text turns colour off. Without it the terminal decides. */
function wantsColor({ output, env }) {
    if (env.NO_COLOR !== undefined && env.NO_COLOR !== '')
        return false;
    return typeof output.hasColors !== 'function' || output.hasColors(env);
}
function sizeOf(output) {
    return { columns: output.columns || 80, rows: output.rows || 24 };
}
const KEY_NAMES = {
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
function isInterrupt(key) {
    return key.ctrl === true && key.name === 'c';
}
/** The event of one key press, or undefined for a key the screen does not use. */
function eventOf(text, key) {
    if (isInterrupt(key))
        return { type: 'key', key: 'interrupt' };
    if (key.name === 'tab')
        return { type: 'key', key: key.shift === true ? 'back-tab' : 'tab' };
    // Node reports a lone Esc with `meta` set.
    if (key.name === 'escape')
        return { type: 'key', key: 'escape' };
    if (key.ctrl === true || key.meta === true)
        return undefined;
    const name = key.name !== undefined && Object.hasOwn(KEY_NAMES, key.name) ? KEY_NAMES[key.name] : undefined;
    if (name !== undefined)
        return { type: 'key', key: name };
    return text === undefined || /\p{Cc}/u.test(text) ? undefined : { type: 'text', text };
}
function quietly(action) {
    try {
        action();
    }
    catch {
        // The terminal may be gone already. The other steps of putting it back still run.
    }
}
/**
 * Shows the screen until the user quits and resolves to the exit code: 0, 1 when a change did not go through, or 128 plus the
 * number of a signal. However it ends, the terminal gets its mode, cursor and content back first; then the saved changes are
 * printed. Without a usable terminal it prints the list as text.
 *
 * Ctrl+C or a signal during a save lets the running step finish. `apply` asks `shouldStop` before each command: a command it skips
 * gets a result that names the variable already saved.
 */
export function runFeaturesScreen(deps, io = processIo()) {
    const { input, output } = io;
    if (!canShowScreen(io)) {
        output.write(`${plainLines(deps.model).join('\n')}\n`);
        return Promise.resolve(0);
    }
    return new Promise((resolve, reject) => {
        const color = wantsColor(io);
        const wasRaw = input.isRaw === true;
        let state = initialState(deps.model, deps.catalog);
        let drawn = [];
        let restored = false;
        let closed = false;
        /** The terminal is gone, so nothing can be printed on it. */
        let lost = false;
        let saving = false;
        let stopping = false;
        /** The first reason to end. It waits for a running save. */
        let ending;
        /** The text of a paste that is still arriving. */
        let pasted;
        const restore = () => {
            if (restored)
                return;
            restored = true;
            quietly(() => output.write(LEAVE_SCREEN));
            quietly(() => input.setRawMode(wasRaw));
            quietly(() => input.pause());
        };
        const end = (reason) => {
            ending ??= reason;
            if ('error' in ending || lost)
                restore();
            if (saving) {
                stopping = true;
                return;
            }
            if (closed)
                return;
            closed = true;
            restore();
            for (const [emitter, name, listener] of listeners)
                emitter.removeListener(name, listener);
            if (lost) {
                // A lost terminal can still report errors for what was written to it.
                input.on('error', () => { });
                output.on('error', () => { });
            }
            else {
                quietly(() => {
                    const lines = closingLines(state, { columns: sizeOf(output).columns, color });
                    if (lines.length > 0)
                        output.write(`${lines.join('\n')}\n`);
                });
            }
            if ('error' in ending)
                reject(ending.error);
            else
                resolve(ending.code);
        };
        /** Draws the state. Only lines that changed are written, so the screen does not flicker. */
        const draw = () => {
            if (restored)
                return;
            const size = sizeOf(output);
            // The first pass measures: it tells the state how far the view scrolls and what is visible.
            state = update(state, { type: 'measured', layout: render(state, size, { color }).layout }).state;
            const { lines } = render(state, size, { color });
            const changed = lines.map((line, row) => (line === drawn[row] ? '' : `${ESC}[${row + 1};1H${line}${ESC}[K`)).join('');
            drawn = lines;
            if (changed !== '')
                output.write(changed);
        };
        const dispatch = (event) => {
            if (closed)
                return;
            try {
                const step = update(state, event);
                state = step.state;
                draw();
                if (step.command !== undefined)
                    run(step.command);
            }
            catch (error) {
                end({ error });
            }
        };
        const save = async (changes) => {
            saving = true;
            const seen = [];
            let results = seen;
            try {
                results = await deps.apply(changes, (result) => {
                    seen.push(result);
                    dispatch({ type: 'result', result });
                }, () => stopping);
            }
            catch {
                // Failed on the way. `seen` holds every change that was finished; the screen reports the others as skipped.
                // The error itself is not shown: it may quote a settings file.
            }
            let model;
            try {
                model = deps.reload();
            }
            catch {
                model = undefined;
            }
            saving = false;
            dispatch({ type: 'saved', results, model });
            if (ending !== undefined)
                end(ending);
        };
        const diagnose = async (id, ticket) => {
            let findings;
            try {
                findings = await deps.diagnose(id);
            }
            catch {
                findings = undefined;
            }
            dispatch({ type: 'diagnosed', ticket, findings });
        };
        const run = (command) => {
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
        const onKey = (text, key) => {
            if (key.name === 'paste-start') {
                pasted = '';
                return;
            }
            if (pasted !== undefined && !isInterrupt(key)) {
                if (key.name !== 'paste-end') {
                    pasted += text ?? '';
                    return;
                }
                const event = { type: 'paste', text: pasted };
                pasted = undefined;
                dispatch(event);
                return;
            }
            pasted = undefined;
            const event = eventOf(text, key);
            if (event !== undefined)
                dispatch(event);
        };
        const onResize = () => {
            if (restored)
                return;
            drawn = [];
            try {
                output.write(`${ESC}[2J`);
                draw();
            }
            catch (error) {
                end({ error });
            }
        };
        const onLost = () => {
            lost = true;
            end({ code: SIGNAL_CODES.SIGHUP });
        };
        const onSignal = (name) => {
            dispatch({ type: 'stop' });
            if (name === 'SIGHUP')
                onLost();
            else
                end({ code: SIGNAL_CODES[name] });
        };
        const listeners = [
            [input, 'keypress', onKey],
            [input, 'end', onLost],
            [input, 'close', onLost],
            [input, 'error', onLost],
            [output, 'error', onLost],
            [output, 'resize', onResize],
            ...Object.keys(SIGNAL_CODES).map((name) => [io.process, name, () => onSignal(name)]),
            // Something else ended the process. The monitor event comes before Node prints the error, so the error stays readable.
            [io.process, 'exit', restore],
            [io.process, 'uncaughtExceptionMonitor', restore],
        ];
        try {
            input.setRawMode(true);
            // Node reads only `escapeCodeTimeout` of the second argument when there is no readline interface.
            emitKeypressEvents(input, { escapeCodeTimeout: ESCAPE_WAIT_MS });
            for (const [emitter, name, listener] of listeners)
                emitter.on(name, listener);
            input.resume();
            output.write(ENTER_SCREEN);
            draw();
        }
        catch (error) {
            end({ error });
        }
    });
}
