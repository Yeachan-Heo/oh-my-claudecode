/**
 * Runs the `omc features` screen on a real terminal: raw mode, keys, resizing, signals and putting the terminal back. What the
 * screen shows and what a key does is in `render.ts` and `state.ts`; what it reads and saves comes only from `ScreenDeps`.
 */
import type { EventEmitter } from 'node:events';
import type { ScreenDeps } from '../../features/feature-panel/types.js';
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
/** True when the screen can be shown: both ends are a terminal that can move the cursor, and Node can tell pasted text apart. */
export declare function canShowScreen(io?: Pick<ScreenIo, 'input' | 'output' | 'env' | 'nodeVersion'>): boolean;
/**
 * Shows the screen until the user quits and resolves to the exit code: 0, 1 when a change did not go through, or 128 plus the
 * number of a signal. However it ends, the terminal gets its mode, cursor and content back first; then the saved changes are
 * printed. Without a usable terminal it prints the list as text.
 *
 * Ctrl+C or a signal during a save lets the running step finish. `apply` asks `shouldStop` before each command: a command it skips
 * gets a result that names the variable already saved.
 */
export declare function runFeaturesScreen(deps: ScreenDeps, io?: ScreenIo): Promise<number>;
