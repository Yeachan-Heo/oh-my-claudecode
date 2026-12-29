import type { HerdrExecOptions } from "./herdr-session.js";
export declare function createCoreWorkspace(): Promise<string>;
export declare function corePanes(id: string, options: HerdrExecOptions, includeFinished?: boolean): Promise<string[]>;
export declare function createCoreWorker(id: string, cwd: string, label: string, options: HerdrExecOptions): Promise<{
    paneId: string;
    tabId: string;
}>;
export interface CoreWorkerTerminal {
    paneId: string;
    name?: string;
}
/** Live labelled team worker terminals on the local core for the rate-limit detector. */
export declare function listCoreWorkerPanes(options: HerdrExecOptions): Promise<CoreWorkerTerminal[]>;
export declare function coreCommand(pane: string, command: "send" | "keys" | "read" | "kill", args: string[], options: HerdrExecOptions): Promise<string>;
