/**
 * HUD debug switch.
 *
 * OMC_DEBUG turns on HUD stderr logging for any value except unset, empty, '0'
 * and 'false' (compared after trimming and lowercasing). So '1', 'true', 'yes',
 * 'on' and 'hud' all log, as they did before this switch was checked.
 */
/** Whether HUD debug logging is requested through OMC_DEBUG. */
export declare function isHudDebugOn(): boolean;
