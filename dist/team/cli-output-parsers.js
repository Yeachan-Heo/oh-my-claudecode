/**
 * Output parsers of the built-in provider contracts.
 */
/**
 * Codex prints JSON lines. Return the content of the last assistant message,
 * or the raw output when no line carries one.
 */
export function parseCodexJsonlOutput(rawOutput) {
    const lines = rawOutput.trim().split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        try {
            const parsed = JSON.parse(lines[i]);
            if (parsed.type === 'message' && parsed.role === 'assistant') {
                return parsed.content ?? rawOutput;
            }
            if (parsed.type === 'result' || parsed.output) {
                return parsed.output ?? parsed.result ?? rawOutput;
            }
        }
        catch {
            // not JSON, skip
        }
    }
    return rawOutput.trim();
}
