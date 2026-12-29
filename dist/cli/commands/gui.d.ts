/**
 * `omc gui` - desktop control through the qwen-cua-driver MCP server (opt-in OMC_COMPUTER=1).
 *
 * `omc gui install` adds the driver to the OMC MCP registry, which syncs it to Claude and Codex.
 * The driver starts with its promptless `standard` permission mode, the default described in
 * qwen-code packages/cua-driver/README.md ("Permission modes").
 */
import { Command } from 'commander';
/**
 * Adds the driver to the OMC registry; returns the exit code. Refuses unless OMC_COMPUTER is exactly 1.
 * An entry already under this name that differs from the default, in the OMC registry or in the Claude or Codex MCP config,
 * is kept, and the command refuses. An identical entry does not refuse.
 */
export declare function runGuiInstall(): number;
export declare function guiCommand(): Command;
