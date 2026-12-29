/**
 * `omc doctor claude-md`: whether the OMC block in CLAUDE.md and CLAUDE-omc.md was edited by hand since OMC last wrote it.
 * It reads only. The next update replaces a hand edit and keeps the earlier file as a backup.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeClaudeMdUtf8, omcBlockDigestState, parseClaudeMdMarkers } from '../../installer/claude-md-analysis.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
const CLAUDE_MD_FILES = ['CLAUDE.md', 'CLAUDE-omc.md'];
const LABELS = {
    'ok': 'OMC block matches the text OMC last wrote',
    'edited': 'OMC block was edited by hand; the next update replaces it and keeps the earlier file as a backup',
    'unrecorded': 'OMC block has no digest (written before digests were recorded); the next update records one',
    'no-block': 'no OMC block',
    'unreadable': 'cannot be read as UTF-8',
};
function stateOf(path) {
    if (!existsSync(path))
        return 'no-block';
    let text;
    try {
        text = decodeClaudeMdUtf8(readFileSync(path), path);
    }
    catch {
        return 'unreadable';
    }
    const ranges = parseClaudeMdMarkers(text).managedRanges;
    if (ranges.length === 0)
        return 'no-block';
    const digests = ranges.map(range => omcBlockDigestState(text.slice(range.contentStart, range.contentEnd)));
    if (digests.some(digest => digest.recorded !== null && digest.recorded !== digest.actual))
        return 'edited';
    if (digests.some(digest => digest.recorded === null))
        return 'unrecorded';
    return 'ok';
}
export function diagnoseClaudeMdBlocks(configDir) {
    return CLAUDE_MD_FILES.map(file => ({ file, state: stateOf(join(configDir, file)) }));
}
/** Prints the state of the OMC block in each CLAUDE file and returns the exit code (0: the report was produced). */
export function doctorClaudeMdCommand(options, configDir = getClaudeConfigDir()) {
    const checks = diagnoseClaudeMdBlocks(configDir);
    if (options.json) {
        console.log(JSON.stringify({ configDir, checks }, null, 2));
    }
    else {
        for (const check of checks)
            console.log(`${check.file}: ${LABELS[check.state]}`);
    }
    return 0;
}
