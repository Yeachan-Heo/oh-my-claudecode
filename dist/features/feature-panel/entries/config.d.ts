/**
 * Config group: the keys of the three JSON config files (`.omc-config.json`, the global `config.json`, `omc.jsonc`), the
 * `telemetry` and `hud` commands, and the variables that switch or refine those keys. Keys that no installed hook or command
 * reaches are internal, with the reason; they are listed for wiring in the report.
 */
import type { GroupFile } from '../types.js';
declare const file: GroupFile;
export default file;
