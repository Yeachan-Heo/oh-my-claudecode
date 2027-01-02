import type { CliAgentType } from './model-contract.js';
import { isBuiltinAgentType, type BuiltinAgentType } from './providers.js';
import type { WorkerTransport } from './types.js';
import {
  BUNDLED_PANE_RULES,
  RULES_FILE_LINE_LIMIT,
  activePaneRules,
  compilePaneRules,
  type CompiledPaneFields,
  type CompiledPaneRules,
  type PatternField,
} from './pane-rules.js';

export type PaneTrustPromptKind =
  | 'directory'
  | 'claude_directory'
  | 'codex_directory'
  | 'codex_resume_picker'
  | 'codex_hooks'
  | 'cursor_workspace_trust';

/**
 * What one pane capture shows. The signals are independent: a working provider
 * keeps its input box drawn, so `idlePrompt` and `busy` are often both true.
 */
export interface PaneSignals {
  trust: PaneTrustPromptKind | null;
  /** A startup word anywhere on screen, or the startup banner. Read before sending keys. */
  bootstrapping: boolean;
  /**
   * A startup word on a status line, or the startup banner. Read by classifyPane,
   * so a reply that mentions "loading" does not keep an idle pane starting.
   */
  startupStatus: boolean;
  idlePrompt: boolean;
  busy: boolean;
}

export interface ProviderPanePatterns {
  readonly idlePromptLine: RegExp;
  readonly busyLines: readonly RegExp[];
  /** Counts as bootstrapping only while no idle prompt is drawn. */
  readonly startupBannerLines: readonly RegExp[];
  readonly loadingLines: readonly RegExp[];
  readonly startupStatusLines: readonly RegExp[];
  readonly trustKinds: readonly PaneTrustPromptKind[];
  /** Provider version whose recorded frames are in the pane-frame corpus. */
  readonly verifiedVersion: string | null;
  readonly startupActivity: StartupActivitySignal | null;
}

export type StartupActivitySignal = 'busy_line' | 'live_process';

/** One pattern as a reader matches it against a screen line. */
type LineMatcher = Pick<RegExp, 'test' | 'exec'>;

/** The patterns a reader matches a screen with: a program's built-in ones, or the ones of the rules files. */
interface PaneReading {
  readonly idlePromptLine: LineMatcher;
  readonly busyLines: readonly LineMatcher[];
  readonly startupBannerLines: readonly LineMatcher[];
  readonly loadingLines: readonly LineMatcher[];
  readonly startupStatusLines: readonly LineMatcher[];
}

const PANE_RULES = compilePaneRules(BUNDLED_PANE_RULES);
const LEGACY_IDLE_PROMPT_LINE = PANE_RULES.shared.idlePromptLine;

// Every provider is checked against these today, not only the one that draws them.
const SHARED_PATTERNS: ProviderPanePatterns = {
  ...PANE_RULES.shared,
  trustKinds: ['directory', 'codex_hooks'],
  startupActivity: null,
};

// A provider's rules in pane-rules.json replace the shared fields they name; its trust dialogs and startup activity are
// set here.
function providerPatterns(
  provider: BuiltinAgentType,
  trustKinds: readonly PaneTrustPromptKind[],
  startupActivity: StartupActivitySignal | null,
): ProviderPanePatterns {
  return { ...SHARED_PATTERNS, ...PANE_RULES.providers[provider], trustKinds, startupActivity };
}

export const PANE_PATTERNS: Readonly<Record<BuiltinAgentType, ProviderPanePatterns>> = {
  claude: providerPatterns('claude', ['claude_directory', ...SHARED_PATTERNS.trustKinds], null),
  codex: providerPatterns(
    'codex',
    ['codex_resume_picker', 'codex_directory', ...SHARED_PATTERNS.trustKinds],
    'busy_line',
  ),
  gemini: SHARED_PATTERNS,
  cursor: providerPatterns('cursor', ['cursor_workspace_trust', ...SHARED_PATTERNS.trustKinds], 'busy_line'),
  // `grok -p` 2.0.13 at xhigh drew a blank pane for its whole ~20s run.
  grok: { ...SHARED_PATTERNS, startupActivity: 'live_process' },
  antigravity: SHARED_PATTERNS,
  opencode: SHARED_PATTERNS,
  blackbox: SHARED_PATTERNS,
  openhands: SHARED_PATTERNS,
};

// A caller that does not know the provider accepts every provider's trust dialog.
const UNKNOWN_PROVIDER_PATTERNS: ProviderPanePatterns = {
  ...SHARED_PATTERNS,
  trustKinds: [
    'codex_resume_picker',
    'codex_directory',
    'cursor_workspace_trust',
    'claude_directory',
    ...SHARED_PATTERNS.trustKinds,
  ],
};

// A provider name outside the table, such as a registered custom provider or one
// cast from stored team state, gets the shared patterns: only the shared trust
// dialogs, busy markers and prompt.
function patternsFor(provider: CliAgentType | undefined): ProviderPanePatterns {
  if (provider === undefined) return UNKNOWN_PROVIDER_PATTERNS;
  return isBuiltinAgentType(provider) ? PANE_PATTERNS[provider] : SHARED_PATTERNS;
}

// A rule of a rules file reads only the start of a screen line, so a long line cannot make it slow.
function withRuleLineLimit(pattern: RegExp): LineMatcher {
  return {
    test: (line) => pattern.test(line.slice(0, RULES_FILE_LINE_LIMIT)),
    exec: (line) => pattern.exec(line.slice(0, RULES_FILE_LINE_LIMIT)),
  };
}

function readingOf(fields: CompiledPaneFields | undefined): PaneReading | null {
  if (fields === undefined || fields.external.length === 0) return null;
  const external = (field: PatternField) => fields.external.includes(field);
  const limited = (patterns: readonly RegExp[]) => patterns.map(withRuleLineLimit);
  return {
    idlePromptLine: external('idlePromptLine') ? withRuleLineLimit(fields.idlePromptLine) : fields.idlePromptLine,
    busyLines: external('busyLines') ? limited(fields.busyLines) : fields.busyLines,
    startupBannerLines: external('startupBannerLines')
      ? limited(fields.startupBannerLines)
      : fields.startupBannerLines,
    loadingLines: external('loadingLines') ? limited(fields.loadingLines) : fields.loadingLines,
    startupStatusLines: external('startupStatusLines')
      ? limited(fields.startupStatusLines)
      : fields.startupStatusLines,
  };
}

// The readings of the rules files, rebuilt whenever the active rules are. A program none of whose fields a rules file
// sets has no entry of its own: its readings are the built-in ones.
let externalReadings: { rules: CompiledPaneRules; byProgram: Map<BuiltinAgentType, PaneReading | null> } | null = null;

function externalReadingFor(provider: CliAgentType | undefined): PaneReading | null {
  if (provider === undefined || !isBuiltinAgentType(provider)) return null;
  const rules = activePaneRules();
  if (externalReadings === null || externalReadings.rules !== rules) {
    externalReadings = { rules, byProgram: new Map() };
  }
  let reading = externalReadings.byProgram.get(provider);
  if (reading === undefined) {
    reading = readingOf(rules.providers[provider]);
    externalReadings.byProgram.set(provider, reading);
  }
  return reading;
}

// The patterns a reader matches a provider's screen with: the rules files' where they set them, else the built-in ones.
function readingFor(provider: CliAgentType | undefined): PaneReading {
  return externalReadingFor(provider) ?? patternsFor(provider);
}

function paneLines(captured: string): string[] {
  return captured
    .split('\n')
    .map((line) => line.replace(/\r/g, '').trim())
    .filter((line) => line.length > 0);
}

function anyLineMatches(
  lines: readonly string[],
  patterns: readonly LineMatcher[],
): boolean {
  return lines.some((line) => patterns.some((pattern) => pattern.test(line)));
}

function codexTrustQuestionIsActive(lines: readonly string[]): boolean {
  const codexPromptLine = PANE_PATTERNS.codex.idlePromptLine;
  const promptText = (line: string) => line.replace(codexPromptLine, '');
  const isTrustChoice = (text: string) => /^(?:1(?:\.|$)|2(?:\.|$))/i.test(text);

  const lastQuestionIndex = lines.findLastIndex((_, index) =>
    /Trust this folder\?/i.test(lines.slice(index, index + 2).join(' ')),
  );
  if (lastQuestionIndex < 0) return false;
  const lastPromptIndex = lines.findLastIndex((line) =>
    codexPromptLine.test(line),
  );
  if (lastPromptIndex < lastQuestionIndex) return true;

  const activePrompt = promptText(lines[lastPromptIndex]!);
  if (isTrustChoice(activePrompt)) return true;
  const previousChoiceWasRendered = lines
    .slice(lastQuestionIndex + 1, lastPromptIndex)
    .some((line) => isTrustChoice(promptText(line)));
  return activePrompt === '' && !previousChoiceWasRendered;
}

function codexResumePickerIsActive(lines: readonly string[]): boolean {
  // The resume picker shows a "Working directory · resume" header and four
  // numbered choices starting with "1. Use session directory" and
  // "2. Use current directory". The picker is focused with ❯ marker.
  // This is a Codex 0.177.3+ screen that moves the worker to another folder
  // if the default is accepted. The picker is active only if its header is
  // present and the last prompt is a numbered picker choice (1-4), or if there
  // is no prompt at all after the header. Codex echoes user input as "› <text>",
  // so any non-choice prompt (like "› ready") means the picker was dismissed.
  const codexPromptLine = PANE_PATTERNS.codex.idlePromptLine;
  const promptText = (line: string) => line.replace(codexPromptLine, '');
  const isPickerChoice = (text: string) => /^\d\.\s/.test(text);
  
  const lastPickerHeaderIndex = lines.findLastIndex((line) =>
    /Working\s+directory\s+·\s+resume/i.test(line)
  );
  if (lastPickerHeaderIndex < 0) return false;
  
  // Check that the required choice lines are present in the picker area
  const pickerContent = lines.slice(lastPickerHeaderIndex).join('\n');
  if (!/Use\s+session\s+directory/i.test(pickerContent) ||
      !/Use\s+current\s+directory/i.test(pickerContent)) {
    return false;
  }
  
  const lastPromptIndex = lines.findLastIndex((line) =>
    codexPromptLine.test(line)
  );
  
  // If no prompt at all, or prompt is before picker, then picker is active
  if (lastPromptIndex < lastPickerHeaderIndex) return true;
  
  // If there's a prompt after the picker header, check if it's a picker choice.
  // A picker choice starts with a digit and a dot (e.g., "1. Use...", "2. Use...").
  // An idle prompt with no text (just ›) means picker was dismissed.
  // Any other text means user input was echoed and picker was dismissed.
  const activePrompt = promptText(lines[lastPromptIndex]!);
  return isPickerChoice(activePrompt);
}

// True when the question, wrapped over at most 3 lines, is in the lines from index on.
function claudeTrustQuestionStartsAt(lines: readonly string[], index: number): boolean {
  return /(?:Do you trust the files in this folder|Quick safety check:\s*Is this a project you created or one you trust)\?/i.test(
    lines.slice(index, index + 3).join(' '),
  );
}

// The screens Claude Code shows on the first launch with a fresh config
// directory: onboarding before the trust dialog (recorded on 2.1.329), the
// bypass warning and the renderer offer after it (recorded on 2.1.328). Only
// the Claude startup wait reads them; every other pane reader sees what it saw
// before them. 'claude_startup_dialog_unidentified' is a dialog whose choices
// are off screen or not drawn yet. 'claude_resume_choice' is the "Resume this
// conversation?" offer for a long saved conversation.
export type ClaudeStartupDialogKind =
  | 'claude_onboarding'
  | 'claude_bypass_permissions'
  | 'claude_fullscreen_renderer'
  | 'claude_resume_choice'
  | 'claude_startup_dialog_unidentified';
export type ClaudeDialogKind = 'claude_directory' | 'claude_bypass_permissions' | 'claude_fullscreen_renderer';

// Every dialog is read from the capture with all whitespace removed, so how
// the pane wraps it (Claude Code at a space, tmux mid-word, a choice split over
// two lines) cannot hide it. A short pane with no scrollback can also lose the
// dialog's top, so any part of one counts: a dialog seen in part gets no
// trigger and no Enter.
const CLAUDE_STARTUP_CHOICES = {
  claude_bypass_permissions: ['No,exit', 'Yes,Iaccept'],
  claude_fullscreen_renderer: ['1.Yes,tryit', '2.Notnow'],
} as const;
const CLAUDE_TRUST_CHOICES = ['Yes,Itrustthisfolder', 'Yes,proceed'];
// Onboarding's theme picker and security notes, in parts that each survive a
// pane too short for the whole screen. A theme name counts only as the picker
// draws it, never as a bare "Dark mode" that a path could also hold.
const CLAUDE_THEME_CHOICES = [
  'Auto(matchterminal)',
  'Darkmode',
  'Lightmode',
  'Darkmode(colorblind-friendly)',
  'Lightmode(colorblind-friendly)',
  'Darkmode(ANSIcolorsonly)',
  'Lightmode(ANSIcolorsonly)',
];
const CLAUDE_ONBOARDING_TEXT = [
  "Let'sgetstarted.",
  'Choosethetextstyle',
  'Tochangethislater,run/theme',
  ...CLAUDE_THEME_CHOICES.filter((choice) => choice.includes('(')),
  'DarkmodeLightmode',
  'Syntaxtheme:',
  '(ctrl+ttodisable)',
  'Securitynotes:',
  'Claudecanmakemistakes',
  'Duetopromptinjectionrisks',
  'PressEntertocontinue',
];
// The footer below the trust dialog and both first-run dialogs.
const CLAUDE_DIALOG_FOOTER = 'Entertoconfirm·Esctocancel';
// The first line of each first-run dialog: every copy of it starts here.
const CLAUDE_STARTUP_HEADINGS = {
  claude_bypass_permissions: 'WARNING:ClaudeCoderunninginBypassPermissionsmode',
  claude_fullscreen_renderer: 'Trythenewfullscreenrenderer?',
} as const;
const CLAUDE_CHOICES: readonly string[] = [
  ...Object.values(CLAUDE_STARTUP_CHOICES).flat(),
  ...CLAUDE_TRUST_CHOICES,
  ...CLAUDE_THEME_CHOICES,
];

const squeeze = (text: string) => text.replace(/\s+/g, '');
const squeezeFramed = (text: string) => squeeze(text.replace(/[│┃║▌▐▏▕╎┆┊]/gu, ''));

// A line the ready detector reads as an input prompt can instead be a dialog
// choice focused with ❯ (a theme choice also with ✔), wrapped over the next
// lines in a narrow pane. It is a choice only if the line holds nothing else.
function lineMarksClaudeChoice(lines: readonly string[], index: number): boolean {
  const rest = squeeze(lines[index]!.replace(PANE_PATTERNS.claude.idlePromptLine, '')).replace(/^✔/u, '');
  if (!rest) return false;
  const drawn = rest + squeeze(lines.slice(index + 1, index + 4).join(''));
  return CLAUDE_CHOICES.some((choice) => choice.startsWith(rest) && drawn.startsWith(choice));
}

// The squeezed capture below the last live input prompt, as the ready detector
// reads prompts (❯, ›, >), not counting a focused dialog choice. A dialog quoted
// above that prompt is not on screen. What sits below it is always read, the
// HUD included: a screen missed here could get the trigger and Enter, while one
// read wrongly only stops the start.
function claudeDialogTail(captured: string): string {
  const lines = paneLines(captured);
  const prompt = lines.findLastIndex(
    (line, index) => PANE_PATTERNS.claude.idlePromptLine.test(line) && !lineMarksClaudeChoice(lines, index),
  );
  return squeeze(lines.slice(prompt + 1).join(''));
}

// The dialog whose choice (or onboarding text) is drawn last is the live one:
// an answered dialog can remain above it. "No, exit" alone is the bypass warning only with the
// footer, as the trust dialog draws it too.
function claudeStartupDialogIn(tail: string, captured: string): ClaudeStartupDialogKind | null {
  const footer = tail.includes(CLAUDE_DIALOG_FOOTER);
  const lastOf = (choices: readonly string[]) => Math.max(...choices.map((choice) => tail.lastIndexOf(choice)));
  const accept = tail.lastIndexOf('Yes,Iaccept');
  const trust = lastOf(CLAUDE_TRUST_CHOICES);
  const renderer = lastOf(CLAUDE_STARTUP_CHOICES.claude_fullscreen_renderer);
  const onboarding = lastOf(CLAUDE_ONBOARDING_TEXT);
  const latest = Math.max(accept, trust, renderer, onboarding);
  if (latest < 0) {
    if (!footer) return null;
    return tail.includes('No,exit') ? 'claude_bypass_permissions' : 'claude_startup_dialog_unidentified';
  }
  if (latest === onboarding) return 'claude_onboarding';
  if (latest === accept) return 'claude_bypass_permissions';
  // The trust dialog (#5108) is left to the trust detector while it reads it.
  if (latest === trust) {
    return detectTrustPrompt(paneLines(captured), ['claude_directory'])
      ? null
      : 'claude_startup_dialog_unidentified';
  }
  return footer ? 'claude_fullscreen_renderer' : 'claude_startup_dialog_unidentified';
}

// The trust dialog captured while Claude Code draws it (recorded on 2.1.330)
// or redraws it after Down: below the question, the last ❯ line is a choice
// cut short with at most the start of the next choice below it. The ready
// detector would read that ❯ line as an input box.
function claudeTrustDialogDrawing(lines: readonly string[]): boolean {
  const question = lines.findLastIndex((_, index) => claudeTrustQuestionStartsAt(lines, index));
  if (question < 0) return false;
  const below = lines.slice(question + 1);
  if (below.some((line) => /^(?:❯\s*)?Yes,\s*(?:proceed|I trust this folder)\b/i.test(line))) return false;
  const prompt = below.findLastIndex((line) => PANE_PATTERNS.claude.idlePromptLine.test(line));
  if (prompt < 0) return false;
  const drawn = squeeze(below[prompt]!.replace(PANE_PATTERNS.claude.idlePromptLine, ''));
  const after = below.slice(prompt + 1);
  const startsYes = (text: string) => CLAUDE_TRUST_CHOICES.some((choice) => choice.startsWith(text));
  // First drawn: "No, exit" is focused.
  if ('No,exit'.startsWith(drawn)) return after.length === 0 || (after.length === 1 && startsYes(squeeze(after[0]!)));
  // Redrawn after Down: "Yes" is focused below "No, exit", with or without its old ❯.
  return after.length === 0 && /^(?:❯\s*)?No,\s*exit$/i.test(below[prompt - 1] ?? '') && startsYes(drawn);
}

// The question Claude Code asks before it resumes a long saved conversation. "Resume from summary" is the
// other option of that offer, so either text opens it.
const CLAUDE_RESUME_QUESTION = /Resumethisconversation\?|Resumefromsummary/;
// The options of the offer, squeezed, with their numbers removed: "Resume", "Start a new conversation", "Don't ask again".
const CLAUDE_RESUME_OPTION = /^(?:Resume|Startanewconversation|Don['’]taskagain)/;
// A numbered option line, squeezed and with its focus marker: "2.Startanewconversation", "❯1.Resume".
const CLAUDE_RESUME_NUMBERED_OPTION = /^[❯›]?\d+[.)]/u;

function claudeResumeQuestionStartsAt(lines: readonly string[], index: number): boolean {
  return CLAUDE_RESUME_QUESTION.test(squeezeFramed(lines.slice(index, index + 3).join('')));
}

// An option line's text: its focus marker, number and frame border left out, white space removed.
function claudeResumeOption(line: string): string {
  return squeezeFramed(line.replace(PANE_PATTERNS.claude.idlePromptLine, '')).replace(/^\d+[.)]/, '');
}

// The index of the focused line of the resume offer, or -1. The offer's question must be on screen above the last
// input prompt, and that prompt must be its focused option: a known option or a numbered choice. Any other line there
// is an input field, so a conversation that quotes the question above its input is not the offer.
function claudeResumeChoiceIndex(lines: readonly string[]): number {
  const question = lines.findIndex((_, index) => claudeResumeQuestionStartsAt(lines, index));
  const prompt = lines.findLastIndex((line) => PANE_PATTERNS.claude.idlePromptLine.test(line));
  if (question < 0 || prompt < question) return -1;
  const focused = lines[prompt]!;
  return CLAUDE_RESUME_OPTION.test(claudeResumeOption(focused)) || FOCUSED_CHOICE_LINE.test(focused) ? prompt : -1;
}

// "Resume" is the whole focused label only when the next line that has text is another numbered option, a known option
// label, or the footer, or when there is no such line. A label that wraps puts its rest on that line: "❯ 1. Resume"
// over "from summary" is "Resume from summary".
function claudeResumeLabelIsWhole(lines: readonly string[], index: number): boolean {
  const next = lines.slice(index + 1).find((line) => squeezeFramed(line) !== '');
  if (next === undefined) return true;
  return (
    CLAUDE_RESUME_NUMBERED_OPTION.test(squeezeFramed(next)) ||
    CLAUDE_RESUME_OPTION.test(claudeResumeOption(next)) ||
    CHOICE_FOOTER_LINE.test(next)
  );
}

// Which option of the resume offer is focused: 'resume' only for "Resume" itself, 'other' for any other option,
// null while the offer is not on screen.
export function claudeResumeChoiceFocus(captured: string): 'resume' | 'other' | null {
  const lines = paneLines(captured);
  const index = claudeResumeChoiceIndex(lines);
  if (index < 0) return null;
  return claudeResumeOption(lines[index]!) === 'Resume' && claudeResumeLabelIsWhole(lines, index) ? 'resume' : 'other';
}

// Read only by the Claude startup wait, before it reads the trust dialogs. The resume offer is read only with
// `resumeChoice`, which the caller sets when it resumes a conversation: elsewhere a focused "Resume" is not an offer.
export function detectClaudeStartupDialog(
  captured: string,
  options: { resumeChoice?: boolean } = {},
): ClaudeStartupDialogKind | null {
  const lines = paneLines(captured);
  if (options.resumeChoice === true && claudeResumeChoiceIndex(lines) >= 0) return 'claude_resume_choice';
  return claudeStartupDialogIn(claudeDialogTail(captured), captured)
    ?? (claudeTrustDialogDrawing(lines) ? 'claude_startup_dialog_unidentified' : null);
}

function detectTrustPrompt(
  lines: readonly string[],
  kinds: readonly PaneTrustPromptKind[],
): PaneTrustPromptKind | null {
  const tail = lines.slice(-12);
  const tailHas = (pattern: RegExp) => tail.some((line) => pattern.test(line));

  if (kinds.includes('codex_resume_picker') && codexResumePickerIsActive(lines)) {
    return 'codex_resume_picker';
  }

  if (kinds.includes('codex_directory') && codexTrustQuestionIsActive(lines)) {
    return 'codex_directory';
  }

  // cursor-agent asks the directory question but offers no selectable answer:
  // it prints "Workspace Trust Required", tells the operator to pass
  // --trust/-f, and exits. There is nothing to dismiss, so this is its own
  // kind and is never answered with keystrokes. Launch args carry `--force
  // --trust` precisely so this state is unreachable; seeing it means a pane
  // was started without them.
  if (
    kinds.includes('cursor_workspace_trust') &&
    tailHas(/Workspace Trust Required/i) &&
    (tailHas(/Pass\s+--trust,\s*--yolo,\s*or\s+-f/i) ||
      tailHas(/Do you trust the contents of this directory\?/i))
  ) {
    return 'cursor_workspace_trust';
  }

  // Claude Code wraps the question to the pane width. In a 35-column pane it
  // starts 13 lines from the bottom and reaches "trust?" within 3 lines.
  const claudeQuestionLines = lines.slice(-20);
  if (
    kinds.includes('claude_directory') &&
    claudeQuestionLines.some((_, index) => claudeTrustQuestionStartsAt(claudeQuestionLines, index)) &&
    tailHas(/\bNo,\s*exit\b/i) &&
    tailHas(/\bYes,\s*(?:proceed|I trust this folder)\b/i)
  ) {
    return 'claude_directory';
  }

  if (
    kinds.includes('directory') &&
    tailHas(/Do you trust the contents of this directory\?/i) &&
    tailHas(/Yes,\s*continue|No,\s*quit|Press enter to continue/i)
  ) {
    return 'directory';
  }

  if (
    kinds.includes('codex_hooks') &&
    tailHas(/Hooks need review/i) &&
    tailHas(/Continue without trusting/i) &&
    tailHas(/Press enter to confirm or esc to go back/i)
  ) {
    return 'codex_hooks';
  }

  return null;
}

// Claude Code v2.1.x keeps the permission-mode indicator ("⏵⏵ bypass
// permissions on (shift+tab to cycle)") drawn *below* the prompt while idle.
// With a prompt anywhere in the tail the pane has finished bootstrapping and
// the banner is an idle mode indicator, not a startup signal.
function hasStartupBanner(
  lines: readonly string[],
  patterns: PaneReading,
): boolean {
  const tail = lines.slice(-20);
  if (tail.some((line) => patterns.idlePromptLine.test(line))) return false;
  return anyLineMatches(tail, patterns.startupBannerLines);
}

function observeWith(
  captured: string,
  trustKinds: readonly PaneTrustPromptKind[],
  patterns: PaneReading,
): PaneSignals {
  const lines = paneLines(captured);
  const startupBanner = hasStartupBanner(lines, patterns);
  return {
    trust: detectTrustPrompt(lines, trustKinds),
    bootstrapping: startupBanner || anyLineMatches(lines, patterns.loadingLines),
    startupStatus: startupBanner || anyLineMatches(lines, patterns.startupStatusLines),
    idlePrompt: lines.some((line) => patterns.idlePromptLine.test(line)),
    busy: anyLineMatches(lines.slice(-40), patterns.busyLines),
  };
}

export function observePane(
  captured: string,
  provider?: CliAgentType,
): PaneSignals {
  return observeWith(captured, patternsFor(provider).trustKinds, readingFor(provider));
}

/**
 * One state for a pane, for decisions that send no keys themselves: whether the
 * idle nudge fires and what the monitor reports. Earlier states win, so a trust
 * dialog is never idle and a working pane is never idle. The checks that send
 * keys keep reading the signals the way they always have.
 */
export type PaneState =
  | { kind: 'trust'; trust: PaneTrustPromptKind }
  | { kind: 'busy' }
  | { kind: 'bootstrapping' }
  | { kind: 'idle' }
  | { kind: 'unknown' };

export function classifyPane(signals: PaneSignals): PaneState {
  if (signals.trust) return { kind: 'trust', trust: signals.trust };
  if (signals.busy) return { kind: 'busy' };
  if (signals.startupStatus) return { kind: 'bootstrapping' };
  if (signals.idlePrompt) return { kind: 'idle' };
  return { kind: 'unknown' };
}

const DURATION = /\b\d+(?:\.\d+)?\s*(?:ms|s|sec|m|min|h)\b/gi;

// The rule Claude Code draws above its input box.
const INPUT_BOX_RULE = /^─{10,}/u;

// A row with a border on both sides, as in the frame that some layouts draw around the input box.
const BOXED_ROW = /^\s*[│┃║▌▐▏▕╎┆┊].*[│┃║▌▐▏▕╎┆┊]\s*$/u;

// An input box has at most its own status rows below it. Codex draws a model row and a key hint row.
const MAX_ROWS_BELOW_INPUT = 3;

// A row of provider output: a message or tool bullet, or the result below it.
const OUTPUT_ROW = /^\s*[⏺●•⎿└]/u;

// Footer rows drawn below an input box: a model/effort row or a key hint. A quoted or submitted prompt near the
// bottom has output rows below it instead, so row count alone must not turn it into the input box.
const INPUT_FOOTER_LINES: readonly RegExp[] = [
  /\bfor shortcuts\b/i,
  /\bfor agents\b/i,
  /\bcontext (?:left|remaining)\b/i,
  /^⌃/u,
  /^(?:[│┃║▌▐▏▕╎┆┊]\s*)?[A-Za-z0-9][A-Za-z0-9._-]*(?:\s+[A-Za-z0-9._-]+)*\s+(?:minimal|low|medium|high|xhigh)\s+·\s+\S/iu,
];

/**
 * Whether a prompt row is the input box. An input box can hold a draft or a placeholder, so its text says nothing. A
 * submitted prompt has the same marker, but it has no frame or rule around it, and the worker's spinner or output is below it.
 * The blank row of a quote is a bare marker too, but it has another quoted row next to it or output below it.
 */
function isInputRow(lines: readonly string[], index: number, patterns: PaneReading): boolean {
  const match = patterns.idlePromptLine.exec(lines[index]!);
  if (!match) return false;
  if (BOXED_ROW.test(lines[index]!) || INPUT_BOX_RULE.test(lines[index - 1] ?? '')) return true;
  const below = lines.slice(index + 1);
  if (below.length > MAX_ROWS_BELOW_INPUT || anyLineMatches(below, patterns.busyLines)) return false;
  if (lines[index]!.slice(match[0].length).trim() === '') {
    return !patterns.idlePromptLine.test(lines[index - 1] ?? '') &&
      !below.some((line) => patterns.idlePromptLine.test(line) || OUTPUT_ROW.test(line));
  }
  return below.some((line) => INPUT_FOOTER_LINES.some((pattern) => pattern.test(line)));
}

/** Pane text for change detection: no input box, status line, timers or spinner glyphs. */
export function paneActivityText(captured: string, provider?: CliAgentType): string {
  const lines = paneLines(captured);
  const patterns = readingFor(provider);
  const prompt = lines.findLastIndex((_line, index) => isInputRow(lines, index, patterns));
  const body = prompt >= 0 ? lines.slice(0, prompt) : lines;
  return body.join('\n').replace(DURATION, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function detectPaneTrustPromptKind(
  captured: string,
  provider?: CliAgentType,
): PaneTrustPromptKind | null {
  return detectTrustPrompt(paneLines(captured), patternsFor(provider).trustKinds);
}

// Which choice of a Claude Code dialog is focused (marked with ❯). Claude Code
// draws "Yes" right below "No, exit" in its trust dialog; only the pair after
// the latest question is the live dialog. Null while that pair is not drawn
// yet; 'stale' when an input prompt is drawn below it.
export function claudeDialogFocus(
  captured: string,
  kind: ClaudeDialogKind,
): 'first' | 'second' | 'stale' | null {
  if (kind !== 'claude_directory') {
    const [first, second] = CLAUDE_STARTUP_CHOICES[kind];
    const tail = claudeDialogTail(captured);
    if (claudeStartupDialogIn(tail, captured) !== kind) {
      const stream = captured.replace(/\s+/g, '');
      return stream.includes(first) || stream.includes(second) ? 'stale' : null;
    }
    // The same dialog drawn before Down can remain above the latest copy, ❯
    // and footer included, so both are read below its latest heading only.
    const copy = tail.slice(Math.max(0, tail.lastIndexOf(CLAUDE_STARTUP_HEADINGS[kind])));
    const [firstAt, secondAt] = [copy.lastIndexOf(`❯${first}`), copy.lastIndexOf(`❯${second}`)];
    if ((firstAt < 0 && secondAt < 0) || !copy.includes(CLAUDE_DIALOG_FOOTER)) return null;
    return secondAt > firstAt ? 'second' : 'first';
  }
  const lines = paneLines(captured);
  const question = lines.findLastIndex((_, index) => claudeTrustQuestionStartsAt(lines, index));
  if (question < 0) return null;
  const no = lines.findIndex((line, index) => index > question && /^\s*(?:❯\s*)?No,\s*exit\b/i.test(line));
  const yes = no >= 0 ? lines[no + 1] ?? '' : '';
  if (!/^\s*(?:❯\s*)?Yes,\s*(?:proceed|I trust this folder)\b/i.test(yes)) return null;
  if (lines.slice(no + 2).some((line) => patternsFor('claude').idlePromptLine.test(line))) return 'stale';
  const noFocused = /^\s*❯/.test(lines[no] ?? '');
  const yesFocused = /^\s*❯/.test(yes);
  if (noFocused === yesFocused) return null;
  return yesFocused ? 'second' : 'first';
}

export function paneHasTrustPrompt(
  captured: string,
  provider?: CliAgentType,
): boolean {
  return detectPaneTrustPromptKind(captured, provider) !== null;
}

export function paneHasStartupBanner(
  captured: string,
  provider?: CliAgentType,
): boolean {
  return hasStartupBanner(paneLines(captured), readingFor(provider));
}

export function startupActivitySignal(
  provider?: CliAgentType,
  transport?: WorkerTransport,
): StartupActivitySignal | null {
  // An ACP worker's pane shows the busy line of the program it hosts, whichever provider that is.
  if (transport === 'acp') return 'busy_line';
  return patternsFor(provider).startupActivity;
}

export function paneHasActiveTask(
  captured: string,
  provider?: CliAgentType,
): boolean {
  return anyLineMatches(
    paneLines(captured).slice(-40),
    readingFor(provider).busyLines,
  );
}

// The built-in reading of a choice dialog: a numbered choice that holds the focus, drawn above the input or in the last
// 12 lines.
function builtinChoiceDialogIsDrawn(captured: string, provider?: CliAgentType): boolean {
  const lines = paneLines(captured);
  const promptLine = patternsFor(provider).idlePromptLine;
  // The input line is the last prompt line. A focused numbered line there is typed text, not a choice.
  const input = lines.findLastIndex((line) => promptLine.test(line));
  return (
    choiceDialogIsOpen(lines, promptLine) ||
    lines.some((line, index) => index >= lines.length - 12 && index !== input && FOCUSED_CHOICE_LINE.test(line))
  );
}

export function paneLooksReady(
  captured: string,
  provider?: CliAgentType,
): boolean {
  const external = externalReadingFor(provider);
  const signals = observeWith(captured, patternsFor(provider).trustKinds, external ?? patternsFor(provider));
  // Dismissible trust prompts are still interactive. Cursor has exited, while
  // Codex's folder-trust choice must be made by the user, so neither is ready.
  // Codex's resume picker also requires user choice and moves the worker
  // to another folder if the default is accepted.
  if (
    signals.trust === 'cursor_workspace_trust' ||
    signals.trust === 'codex_directory' ||
    signals.trust === 'codex_resume_picker'
  )
    return false;
  if (signals.trust) return true;
  if (signals.bootstrapping) return false;
  if (!signals.idlePrompt) return false;
  // A rules file set the idle prompt that reads this screen as ready. A choice dialog that the built-in reading finds
  // would take the typed command, so the screen is not ready while one is drawn.
  return external === null || !builtinChoiceDialogIsDrawn(captured, provider);
}

// A numbered choice with its focus marker: "❯ 1. Yes" in Claude Code, "› 1. Trust" in Codex. A framed one counts too.
const FOCUSED_CHOICE_LINE = /^\s*(?:[│┃║▌▐▏▕╎┆┊]\s*)?[❯›]\s*\d+\.\s/u;
// A numbered choice without its focus marker: "  2. No".
const NUMBERED_CHOICE_LINE = /^\s*(?:[│┃║▌▐▏▕╎┆┊]\s*)?(?:[❯›]\s*)?\d+\.\s/u;
// The footer of a choice dialog: a row of its own, optionally after other `·`-separated hints. Draft text that
// mentions the key, such as "rename Esc to cancel", is not one.
const CHOICE_FOOTER_LINE = /^(?:[│┃║▌▐▏▕╎┆┊]\s*)?(?:[^·]*·\s)*Esc to cancel(?:\s*·|\s*[│┃║▌▐▏▕╎┆┊]?\s*$)/iu;
// A busy provider's work line, e.g. "⠏ Working... (esc to cancel, 1m 5s)", is not a footer.
const BUSY_TIMER_LINE = /\(esc to cancel,\s*\d+[smh](?:\s*\d+[smh])*\)/iu;
// The footer of an ask-user-question dialog.
const ASK_USER_QUESTION_FOOTER_LINE = /^Enter to select\b.*\bEsc to cancel\s*$/u;

// An ask-user-question dialog: a numbered choice above its footer, and no input line drawn below the footer.
function askUserQuestionDialogIsOpen(lines: readonly string[]): boolean {
  const footer = lines.findLastIndex((line) => ASK_USER_QUESTION_FOOTER_LINE.test(line));
  if (footer < 0) return false;
  if (!lines.slice(0, footer).some((line) => FOCUSED_CHOICE_LINE.test(line))) return false;
  return !lines.slice(footer + 1).some((line) => LEGACY_IDLE_PROMPT_LINE.test(line));
}

// The question of a Claude trust dialog with no input line below it: the dialog is still being drawn.
function claudeTrustQuestionWithoutPrompt(lines: readonly string[], promptLine: RegExp): boolean {
  const question = lines.findLastIndex((_, index) => claudeTrustQuestionStartsAt(lines, index));
  return question >= 0 && !lines.slice(question).some((line) => promptLine.test(line));
}

/**
 * Whether a chat reply may be typed into this pane, once the agent is known to still run there (see
 * providerRunningInPane). The screen refuses only what the reply would answer: a trust prompt, a startup status
 * line, or a choice dialog. A choice dialog has its focused option on the last prompt or right below it, or "Esc to
 * cancel" below the last prompt. An ask-user-question dialog is accepted only when the reply answers it.
 * `typedText` is the reply the caller is about to type; its echo on the input line is input, not a dialog.
 */
export function paneAcceptsReply(
  captured: string,
  askUserQuestion: boolean,
  provider?: CliAgentType,
  typedText?: string,
): boolean {
  const signals = observeWith(captured, patternsFor(provider).trustKinds, patternsFor(provider));
  if (signals.trust || signals.startupStatus) return false;
  // A Claude startup dialog still being drawn: a partial frame shows its choices or only its question.
  if (detectClaudeStartupDialog(captured) !== null) return false;
  const lines = paneLines(captured);
  if (claudeTrustQuestionWithoutPrompt(lines, patternsFor(provider).idlePromptLine)) return false;
  if (askUserQuestion && askUserQuestionDialogIsOpen(lines)) return true;
  return !choiceDialogIsOpen(lines, patternsFor(provider).idlePromptLine, typedText);
}

/**
 * Whether a choice dialog is open: typed text or Enter would answer it. `typedText` is the text the caller has just
 * typed into the input line; a numbered line or a dialog footer that echoes it is that input, not a choice.
 */
export function paneShowsChoiceDialog(captured: string, provider?: CliAgentType, typedText?: string): boolean {
  return choiceDialogIsOpen(paneLines(captured), patternsFor(provider).idlePromptLine, typedText);
}

/** Whether a choice dialog is open on this pane capture, with no typed input to exclude. */
export function paneHasChoiceDialog(captured: string, provider?: CliAgentType): boolean {
  return choiceDialogIsOpen(paneLines(captured), patternsFor(provider).idlePromptLine);
}
// A numbered line with its focus marker and frame border left out, white space removed: "1. Yes", "2) No".
const NUMBERED_CHOICE_TEXT = /^\s*(?:[│┃║▌▐▏▕╎┆┊]\s*)?(?:[❯›]\s*)?(\d+[.)]\s.*?)\s*(?:[│┃║▌▐▏▕╎┆┊]\s*)?$/u;

function numberedChoiceText(line: string): string | null {
  const match = NUMBERED_CHOICE_TEXT.exec(line);
  return match ? squeeze(match[1] ?? '') : null;
}

// A focused choice line is the typed text on the input line when it starts that text and every numbered line below
// it is part of that text too. A long text wraps, so the focused line can hold only the start of it. A numbered line
// under it that the text does not hold, such as "  2. No" under "❯ 1. Yes", is a dialog.
function echoesTypedText(lines: readonly string[], index: number, typedText: string): boolean {
  const typed = squeeze(typedText);
  const echoed = numberedChoiceText(lines[index] ?? '');
  if (!echoed || !typed.startsWith(echoed)) return false;
  return lines.slice(index + 1).every((line) => {
    const choice = numberedChoiceText(line);
    return choice === null || typed.includes(choice);
  });
}

// A line with its frame border left out, white space removed.
function framedLineText(line: string): string {
  return squeeze(
    line
      .replace(/^\s*(?:[│┃║▌▐▏▕╎┆┊]\s*)?/u, '')
      .replace(/\s*(?:[│┃║▌▐▏▕╎┆┊]\s*)?$/u, ''),
  );
}

// The echoed input starts on the prompt line and wraps over the lines below it. Each line up to `index` must continue
// the typed text, so a footer label inside the typed text is input, while a footer below the input is a dialog.
function echoRunsThrough(
  lines: readonly string[],
  prompt: number,
  index: number,
  promptLine: RegExp,
  typedText: string,
): boolean {
  const typed = squeeze(typedText);
  const first = framedLineText(lines[prompt]!.replace(promptLine, ''));
  if (!first || !typed.startsWith(first)) return false;
  let offset = first.length;
  for (let line = prompt + 1; line <= index; line++) {
    const text = framedLineText(lines[line]!);
    if (!text || !typed.startsWith(text, offset)) return false;
    offset += text.length;
  }
  return true;
}

// A busy work line wraps in a narrow pane, so its timer can start the next line: "(esc to cancel," over "12s)".
function busyTimerAt(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? '';
  return BUSY_TIMER_LINE.test(line) || BUSY_TIMER_LINE.test(line + (lines[index + 1] ?? ''));
}

// A focused numbered line is a choice only with its options: another numbered line below it, or the option above it
// when the focus is on the last one. A lone "❯ 1. Fix the build" is text in the input field, not an open question.
export function focusedChoiceAt(lines: readonly string[], index: number): boolean {
  if (!FOCUSED_CHOICE_LINE.test(lines[index]!)) return false;
  return (
    NUMBERED_CHOICE_LINE.test(lines[index - 1] ?? '') ||
    lines.slice(index + 1).some((line) => NUMBERED_CHOICE_LINE.test(line))
  );
}

function choiceDialogIsOpen(lines: readonly string[], promptLine: RegExp, typedText?: string): boolean {
  const prompt = lines.findLastIndex((line) => promptLine.test(line));
  if (prompt < 0) return false;
  return (
    lines.some(
      (_, index) =>
        index >= prompt &&
        focusedChoiceAt(lines, index) &&
        !(typedText !== undefined && echoesTypedText(lines, index, typedText)),
    ) ||
    lines
      .slice(prompt + 1)
      .some(
        (line, index) =>
          CHOICE_FOOTER_LINE.test(line) &&
          !busyTimerAt(lines, prompt + 1 + index) &&
          !(
            typedText !== undefined &&
            echoRunsThrough(lines, prompt, prompt + 1 + index, promptLine, typedText)
          ),
      )
  );
}
