import { isCliAvailable } from '../../team/model-contract.js';
export function detectSkillRuntimeAvailability(detector = isCliAvailable) {
    const safeDetect = (agentType) => {
        try {
            return detector(agentType);
        }
        catch {
            return false;
        }
    };
    return {
        claude: safeDetect('claude'),
        codex: safeDetect('codex'),
        gemini: safeDetect('gemini'),
        grok: safeDetect('grok'),
        antigravity: safeDetect('antigravity'),
    };
}
function normalizeSkillName(skillName) {
    return skillName.trim().toLowerCase();
}
export function hasInvocationFlag(args, flag) {
    const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|\\s)${escaped}(?=\\s|$)`).test(args);
}
function countRun(text, index, character) {
    let end = index;
    while (text[end] === character)
        end += 1;
    return end - index;
}
function isWordCharacter(char) {
    return char !== undefined && /[\p{L}\p{N}_]/u.test(char);
}
// An apostrophe inside a word (don't, user's) is prose. A single quote next to
// unquoted text but followed by whitespace or punctuation opens a quoted scope.
function isProseApostrophe(text, index) {
    return text[index] === "'" && isWordCharacter(text[index - 1]) && isWordCharacter(text[index + 1]);
}
const CONTRACTION_SUFFIXES = new Set(['s', 't', 'd', 'm', 're', 've', 'll']);
// Inside an open single-quoted scope, a quote between word characters is an
// internal apostrophe (don't, user's, l'équipe) only for contractions or
// single-letter elisions. Otherwise, as in 'src/file.ts'backup, it closes the
// scope despite the unquoted word suffix.
function isInnerProseApostrophe(text, index) {
    if (!isProseApostrophe(text, index))
        return false;
    const suffix = /^[\p{L}\p{N}_]+/u.exec(text.slice(index + 1))?.[0] ?? '';
    if (CONTRACTION_SUFFIXES.has(suffix.toLowerCase()))
        return true;
    let start = index - 1;
    while (start >= 0 && isWordCharacter(text[start]))
        start -= 1;
    return index - 1 - start === 1;
}
// Backslash pairs are literal; an odd remainder escapes the next item.
// Escaped backtick runs stay whole, so a suffix cannot close the scope.
export function maskInvocationScope(args) {
    let result = '';
    let index = 0;
    while (index < args.length) {
        const start = index;
        const quote = args[index];
        if (quote === '\\') {
            const backslashes = countRun(args, index, '\\');
            index += backslashes;
            if (index < args.length && backslashes % 2 === 1) {
                index += args[index] === '`' ? countRun(args, index, '`') : 1;
            }
        }
        else if (isProseApostrophe(args, index)) {
            result += args[index++];
            continue;
        }
        else if (quote === '"' || quote === "'" || quote === '`') {
            const delimiterLength = quote === '`' ? countRun(args, index, '`') : 1;
            index += delimiterLength;
            let closed = false;
            while (index < args.length) {
                if (args[index] === '\\' && quote !== "'") {
                    const backslashes = countRun(args, index, '\\');
                    index += backslashes;
                    if (index < args.length && backslashes % 2 === 1) {
                        if (quote === '`' && args[index] === '`')
                            index += countRun(args, index, '`');
                        else
                            index += 1;
                    }
                }
                else if (args[index] === quote) {
                    const runLength = quote === '`' ? countRun(args, index, '`') : 1;
                    if (runLength === delimiterLength && !(quote === "'" && isInnerProseApostrophe(args, index))) {
                        index += runLength;
                        closed = true;
                        break;
                    }
                    index += runLength;
                }
                else {
                    index += 1;
                }
            }
            if (!closed)
                index = args.length;
        }
        else {
            result += args[index++];
            continue;
        }
        result += 'x'.repeat(index - start);
    }
    return result;
}
export function selectSkillInvocationMode(skillName, args) {
    const supportedModes = normalizeSkillName(skillName) === 'ai-slop-cleaner' ? ['comments', 'agent-docs']
        : normalizeSkillName(skillName) === 'technical-writing' ? ['unslop'] : [];
    // Quoted/escaped scope is literal; only an unquoted -- ends option selection.
    const optionArgs = maskInvocationScope(args).split(/(?:^|\s)--(?=\s|$)/, 1)[0] ?? '';
    const selectedModes = supportedModes.filter((mode) => hasInvocationFlag(optionArgs, `--${mode}`));
    if (selectedModes.length > 1) {
        throw new Error(`Conflicting modes for "${skillName}": ${selectedModes.map((mode) => `--${mode}`).join(', ')}. Select only one.`);
    }
    return selectedModes[0];
}
function renderPlanRuntimeGuidance(availability) {
    if (!availability.codex) {
        return '';
    }
    return [
        '## Provider Runtime Availability',
        'Codex CLI is installed and available. When `--architect codex` or `--critic codex` flags are present, use `omc ask codex --agent-prompt <role> "<prompt>"` for those passes. Do NOT report Codex as unavailable.',
    ].join('\n');
}
function renderRalphRuntimeGuidance(availability) {
    if (!availability.codex) {
        return '';
    }
    return [
        '## Provider Runtime Availability',
        'Codex CLI is installed and available. When `--critic=codex` is set, use `omc ask codex --agent-prompt critic "<prompt>"` for the approval pass. Do NOT report Codex as unavailable.',
    ].join('\n');
}
function renderDeepInterviewRuntimeGuidance(availability) {
    if (!availability.codex) {
        return '';
    }
    return [
        '## Provider-Aware Execution Recommendations',
        'When Phase 5 presents post-interview execution choices, keep the Claude-only defaults above and add these Codex variants because Codex CLI is available:',
        '',
        '- `/ralplan --architect codex "<spec or task>"` — Codex handles the architect pass; best for implementation-heavy design review; higher cost than Claude-only ralplan.',
        '- `/ralplan --critic codex "<spec or task>"` — Codex handles the critic pass; cheaper than moving the full loop off Claude; strong second-opinion review.',
        '- `/ralph --critic codex "<spec or task>"` — Ralph still executes normally, but final verification goes through the Codex critic; smallest multi-provider upgrade.',
        '',
        'If Codex becomes unavailable, briefly note that and fall back to the Claude-only recommendations already listed in Phase 5.',
    ].join('\n');
}
export function renderSkillRuntimeGuidance(skillName, availability) {
    switch (normalizeSkillName(skillName)) {
        case 'deep-interview':
            return renderDeepInterviewRuntimeGuidance(availability ?? detectSkillRuntimeAvailability());
        case 'ralplan':
        case 'omc-plan':
        case 'plan':
            return renderPlanRuntimeGuidance(availability ?? detectSkillRuntimeAvailability());
        case 'ralph':
            return renderRalphRuntimeGuidance(availability ?? detectSkillRuntimeAvailability());
        default:
            return '';
    }
}
