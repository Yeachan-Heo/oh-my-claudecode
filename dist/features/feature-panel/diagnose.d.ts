/**
 * The diagnosis of one feature of `omc features`: why it is on, off or does not work, and what the user can do about it. It reads
 * the same sources as the panel and writes nothing. A program is started only here, only to read its version: at most 3 s, then it
 * and its child processes are killed. An answer that is missing gives `unknown`.
 *
 * A finding names variables, files, keys and hooks. It never contains a value read from a settings or config file: a key is
 * reported as set or not set.
 */
import { type ChildProcess, type SpawnOptions } from 'node:child_process';
import { type PanelDeps } from './panel.js';
import { type DiagnoseFeature, type Finding } from './types.js';
type DiagnoseContext = Parameters<DiagnoseFeature>[1];
/** The deps of a diagnosis: the panel's deps, the package root that holds hooks/hooks.json, and how programs are looked for and started. */
export interface DiagnoseDeps extends PanelDeps {
    pluginRoot: string;
    /** The platform that programs are looked for and started on. */
    platform: NodeJS.Platform;
    /** Starts a program. A test passes its own, to make a start fail. */
    spawnProgram: (file: string, args: string[], options: SpawnOptions) => ChildProcess;
}
/** The deps of the real install. */
export declare function diagnoseDeps(): DiagnoseDeps;
/** The diagnosis of one feature. Starts a program only for its version (3 s at most); never writes a file. */
export declare function diagnoseFeatureWith(deps: DiagnoseDeps, id: string, ctx: DiagnoseContext): Promise<Finding[]>;
/** Diagnoses one feature of the real install. The caller passes the variables that omc loaded from settings.json. */
export declare const diagnoseFeature: DiagnoseFeature;
export {};
