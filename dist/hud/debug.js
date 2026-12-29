/**
 * HUD debug switch.
 *
 * OMC_DEBUG turns on HUD stderr logging for any value except unset, empty, '0'
 * and 'false' (compared after trimming and lowercasing). So '1', 'true', 'yes',
 * 'on' and 'hud' all log, as they did before this switch was checked.
 */
/** Values that explicitly mean "off". */
const DISABLED_VALUES = new Set(['', '0', 'false']);
/** Whether HUD debug logging is requested through OMC_DEBUG. */
export function isHudDebugOn() {
    const raw = process.env.OMC_DEBUG;
    if (raw === undefined)
        return false;
    return !DISABLED_VALUES.has(raw.trim().toLowerCase());
}
