/**
 * `omc mobile` - runs the mobile MCP server for device QA: enable, disable, doctor.
 *
 * The server is not copied. Claude Code starts a pinned npm package through npx,
 * and the entry is written by the same functions as `omc mcp add`
 * (src/cli/commands/mcp-registry.ts). Package source: qwen-code
 * packages/mobile-mcp, Apache-2.0.
 */
import { Command } from 'commander';
import { type IntakeRunner } from './intake.js';
import { type McpServerScope } from './mcp-registry.js';
export interface MobileEnableOptions {
    scope?: McpServerScope;
    normalized?: boolean;
    force?: boolean;
}
export interface MobileDisableOptions {
    scope?: McpServerScope;
}
export type MobilePlatform = 'android' | 'ios';
export interface MobileDoctorOptions {
    platform?: MobilePlatform;
}
/**
 * Checks the host tools for one platform. A missing required tool exits 1, and so does a pinned package that npm cannot
 * resolve, because npx then cannot start the server. go-ios is needed only for real iOS devices.
 */
export declare function runMobileDoctor(options: MobileDoctorOptions, runner?: IntakeRunner, host?: NodeJS.Platform): number;
/**
 * Adds the server to the scope; an existing entry is replaced only with --force. Refuses, and writes nothing, when the host
 * lacks the tool the server needs. Returns the exit code.
 */
export declare function runMobileEnable(options: MobileEnableOptions, host?: NodeJS.Platform): Promise<number>;
/** Removes only the mobile entry from the scope; nothing to remove is not an error. Returns the exit code. */
export declare function runMobileDisable(options: MobileDisableOptions): Promise<number>;
export declare function mobileCommand(): Command;
