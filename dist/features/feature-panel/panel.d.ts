/**
 * The state and the changes of the feature panel. `loadPanel` reads every switch of the registry and says where its value comes
 * from. `applyChanges` writes a batch in a fixed order: settings.json first, then the config files, then the commands,
 * and every change gets its own result. The `omc features` commands in `commands/features.ts` are built on top of both.
 *
 * Values from files never reach a message or a result: an unknown value shows as `other` or `custom`, nothing more.
 */
import type { AdapterName, Change, ChangeResult, FeatureAdapter, PanelModel, Registry, Source } from './types.js';
/** What the panel reads and writes. `defaultDeps` is the real process; a test passes its own. */
export interface PanelDeps {
    registry: Registry;
    /** The shell variables. They win over every file. */
    env: NodeJS.ProcessEnv;
    /** The project directory: its `.claude/settings.json` and `.claude/settings.local.json` are read. */
    cwd: string;
    /** The home directory that the readers look in. */
    home: string;
    adapters: Record<AdapterName, FeatureAdapter>;
}
export declare function defaultDeps(): PanelDeps;
/** The location a path names: its real place when it exists, so that a link to a user file is that user file. */
export declare function locationOf(path: string): string;
/** The state of every switch of the registry, from the shell, the project files and the user settings. Starts no program. */
export declare function loadPanel(): PanelModel;
/** `loadPanel` with explicit dependencies: the tests point it at their own project, home and adapters. */
export declare function loadPanelWith(deps: PanelDeps): PanelModel;
/**
 * In a Claude Code session, drops the shell values of switches that differ from settings.json, also when settings.json lacks them. The
 * session keeps the environment it started with, so a shell value there is an earlier value, not the one the file holds. Outside a
 * Claude Code session, or when settings.json cannot be read, nothing changes. `old` maps the variables that were dropped to their shell values.
 * A shell value that a project file holds too is not an earlier value: it is dropped, but not put in `old`.
 */
export declare function withoutOldSessionValues(deps: PanelDeps): {
    deps: PanelDeps;
    old: ReadonlyMap<string, string>;
};
/**
 * The panel model that the bundles and the screen read: `loadPanelWith` on the deps of `withoutOldSessionValues`, with each switch whose
 * shell value was dropped marked `oldInSession`.
 */
export declare function loadBundlePanelWith(deps: PanelDeps): PanelModel;
/** The place that keeps a feature in its state against a change, and the panel command that removes it when there is one. */
export interface Keeper {
    /** A variable with its value, `item in VARIABLE` for a list item, or `VARIABLE without item`. */
    name: string;
    /** The layer that sets it. */
    source: Source;
    /** The panel command that removes it. Only for a layer that the panel writes: settings.json. */
    command?: string;
}
/**
 * The places that keep a switch in the state the change does not ask for. `wanted` is the state of the change: `on` for an enable,
 * `off` for a disable or a reset. Read from the same layers as the state, so it names what the state is made of.
 */
export declare function keepersOf(deps: PanelDeps, target: Change['target'], wanted: 'on' | 'off'): Keeper[];
/**
 * The state a switch has when no layer sets its variable: the code default. Undefined when that default depends on something the
 * panel cannot read, and for a command, whose default is the state of its adapter.
 */
export declare function defaultStateOf(deps: PanelDeps, target: Change['target']): 'on' | 'off' | undefined;
/**
 * Applies a batch of changes and returns one result per change, in order. `onResult` is called as each result is known. A change
 * is made only when the revision it was made on still matches (`expected`) and its state allows it: a custom value in settings.json
 * needs `force`. Nothing runs after a failed write to settings.json or a config file. `shouldStop` is asked before each command: once it
 * says yes, the commands that did not start are skipped, and each skipped command names the variable that is already saved.
 */
export declare function applyChanges(changes: readonly Change[], onResult?: (result: ChangeResult) => void, shouldStop?: () => boolean): Promise<ChangeResult[]>;
/** `applyChanges` with explicit dependencies: the tests point it at their own project, home and adapters. */
export declare function applyChangesWith(deps: PanelDeps, changes: readonly Change[], onResult?: (result: ChangeResult) => void, shouldStop?: () => boolean): Promise<ChangeResult[]>;
