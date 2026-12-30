/**
 * Extension manager, behind OMC_EXT_MANAGER=1 (default off). Servers that the MCP registry marks `dormant: true` stay out
 * of the host config. The model can start one with ext_enable: its tools are then offered by this server as
 * `ext__<server>__<tool>`, and every call goes through this server. ext_disable stops the server again.
 * The idea comes from goose's extension manager (Apache-2.0); no code was copied.
 */
import type { ToolDef } from './tool-registry.js';
interface ExtConfig {
    /** Called after the tool list changed, so the host can fetch it again. */
    onChange: () => void;
    log: (line: string) => void;
}
/** Sets the host notification and the log sink. Called once by the standalone server when it starts. */
export declare function configureExtManager(next: ExtConfig): void;
/** The tools of the servers enabled now. */
export declare function getExtTools(): ToolDef[];
/** Closes every enabled extension server. The standalone server calls it on shutdown; the host is not told. */
export declare function closeAllExtServers(): Promise<void>;
/** The tools that manage the extension servers. Registered only when OMC_EXT_MANAGER=1. */
export declare const extManagerTools: ToolDef[];
export {};
