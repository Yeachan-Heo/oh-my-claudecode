// Completion claims: whether an assistant message says the work is finished. Shared by the workflow drift guard
// and the finalize end gate; the phrases are English, Russian and Korean.

// English completion claims are the words below. The finalize gate (claimsCompletion with { finalize: true }) also skips
// claims negated right before them ("not done", "isn't fixed", "not yet implemented") and deferred ones ("fixed in the
// follow-up", "fixed in the next release"). The drift guard does not skip them, as on dev. Russian completion claims join the English ones: готово, сделано, исправил,
// исправлено, починил, выполнено, "всё работает", "всё ок". A claim negated right
// before it ("не готово", "ещё не исправил", "почти готово") or asked ("Готово?",
// "Исправил ли …") does not count, and neither does bare past tense such as
// "сделал первую часть", which reports progress. \b is ASCII-only in JS, so the
// Russian branch uses \p{L} lookarounds. Future auxiliaries can precede or
// follow the predicate ("будет готово", "готово будет").
const ENGLISH_COMPLETION_WORD = String.raw`\b(?:done|complete[sd]?|finished|implemented|fixed|resolved|all set|ready\s+(?:for\s+(?:review|merge|release|qa|testing)|to\s+(?:merge|ship|release|submit)))\b`;
const ENGLISH_COMPLETION_RE = new RegExp(ENGLISH_COMPLETION_WORD, 'iu');
// The finalize gate's English check. A negator right before the claim (not, never, isn't, ...) with up to two words between
// them, none of them a finite verb, skips the claim: "not done" and "wasn't really fixed" do not count, but "not only fixed"
// and "tests that weren't passing are fixed" do. A deferral skips it only when the target is a follow-up, a later or future
// step, or a next release-like unit, so "fixed in next.config.js" and "fixed in the next commit" still count.
const ENGLISH_FINALIZE_RE = new RegExp(
  String.raw`(?<!\b(?:not(?!\s+(?:only|just)\b)|never|almost|nearly|partly|partially|isn't|aren't|wasn't|weren't|hasn't|haven't)\s+(?:(?!(?:is|are|was|were|am|has|have|had|do|does|did)\b)[\p{L}\p{N}'-]+\s+){0,2})${ENGLISH_COMPLETION_WORD}(?!\s+(?:in|as|at)\s+(?:the\s+|a\s+)?(?:follow[- ]?ups?|later|future|next\s+(?:release|sprint|iteration|version|milestone|cycle|phase|pass|round|week|quarter)s?)\b)`,
  'iu',
);
const RUSSIAN_COMPLETION_RE = /(?<![\p{L}\p{N}_])(?<!(?<![\p{L}\p{N}_])(?:не|почти|частично|наполовину|буду|будешь|будет|будем|будете|будут)\s+(?:[\p{L}\p{N}_-]+\s+){0,2})(?:готово|готов[аы]?\s+к\s+(?:ревью|мерж\p{L}*|слиянию|релизу|деплою|выкатке|проверке|review|merge)|сделано|выполнено|выполнен[аы]?|исправлено|исправлен[аы]?|исправил[аи]?|починено|починил[аи]?|пофиксил[аи]?|реализовано|доделано|завершено|устранено|(?:вс[её]|теперь|снова|опять|уже|наконец)\s+работает|работает\s+(?:корректно|правильно|как\s+надо|как\s+ожидалось|исправно|стабильно)|вс[её]\s+(?:ок|окей|в\s+порядке))(?![\p{L}\p{N}_])(?!\s+(?:ли|буду|будешь|будет|будем|будете|будут)(?![\p{L}\p{N}_]))/iu;
const QUESTION_END_RE = /\?[)\]"'”’!?]*$/u;
const DECLARATION_AFTER_AUXILIARY = new Set(['be', 'been', 'have']);
export const ACTION_AUXILIARIES = new Set(['am', 'are', 'be', 'been', 'being', 'can', 'could', 'did', 'do', 'does', 'had', 'has', 'have', 'is', 'may', 'might', 'must', 'shall', 'should', 'was', 'were', 'will', 'would']);

// Korean completion claims mirror the English list, e.g. 완료했다/완성했다 (done,
// complete), 끝났다/마쳤다 (finished), 구현했다 (implemented), 고쳤다 (fixed), 해결했다
// (resolved), 다 됐다 (all set), 리뷰 준비가 됐다/병합할 준비가 됐다 (ready for
// review/merge), and 완료 at the end of a sentence or line. Only declarative past
// forms count, so the negatives that follow the verb (완료하지 못했다, 끝나지 않았다)
// never match; 수정했다 (edited) is left out because it reports progress. A claim
// prefixed by 미, negated by a word such as 안/못 right before it, softened by a word
// such as 거의/일부/대부분 within two words (markdown emphasis such as **
// between them does not hide the word), or asked ("끝났나요?", "**고쳤어요**?") does
// not count. Neither does a claim quoted as reported speech ("완료했습니다"라고
// 말할 수 없습니다), and the softener also reaches a compound such as 거의
// 구현완료 by skipping up to six letters glued to the claim; the bound keeps the
// lookbehind linear on long runs of Hangul. Word tokens leave out _ so they
// never overlap the emphasis markers, which keeps the lookbehind linear on
// long ____ rule lines. Word boundaries also read _ as markdown, so
// __고쳤습니다__ counts and __못__ still negates, while a claim followed by _
// and a letter (구현됨_여부) is an identifier.
// Korean compounds without spaces (구현완료), so there is no leading word
// boundary; \b is ASCII-only in JS anyway.
const KOREAN_COMPLETION_CLAIM_RE = /(?<!미)(?<!(?<![\p{L}\p{N}])(?:안|못|덜)[*_~]*\s+[*_~]*)(?<!(?<![\p{L}\p{N}])(?:거의|일부분|일부|부분적으로|부분|절반|반쯤|반만|대부분)(?:만|을|를|은|는|의|이|가)?[*_~]*\s+(?:[*_~]*[\p{L}\p{N}-]+[*_~]*\s+){0,2}[*_~]*[\p{L}\p{N}]{0,6})(?:(?:완료|완성|구현|해결|마무리)(?:했|하였|됐|되었)(?:습니다|어요|다|음)|(?:완료|완성|구현|해결|마무리)됨|(?:끝났|끝냈|마쳤|고쳤)(?:습니다|어요|다|음)|(?<![\p{L}\p{N}])다\s+(?:됐|되었)(?:습니다|어요|다|음)|(?:(?:리뷰|검토|QA)\s*|(?:병합|머지|배포|릴리스|출시)\s*(?:할\s+)?)준비가?\s*(?:됐|되었|끝났)(?:습니다|어요|다|음)|완료(?:입니다)?(?=(?:[\s*_~]|\p{Extended_Pictographic}|️)*(?:[.!]|$)))(?!_*[\p{L}\p{N}])(?![*_~]*["'”’」』]\s*(?:이)?라[고는])(?![\s.…*_~]*[?？])/imu;

// The question exemption is off unless OMC_DRIFT_GUARD_QUESTION_EXEMPT=1. Off, an
// English completion word anywhere in the message is a claim, as on dev.
function questionExemptionOn() {
  return process.env.OMC_DRIFT_GUARD_QUESTION_EXEMPT === '1';
}

// The finalize gate passes { finalize: true }: its English check skips negated and deferred claims, and questions are read
// clause by clause without the environment switch. The drift guard calls it with no options: with the switch off it matches dev,
// with OMC_DRIFT_GUARD_QUESTION_EXEMPT=1 it also reads questions clause by clause, which dev does not.
export function claimsCompletion(message, { finalize = false } = {}) {
  const exempt = finalize || questionExemptionOn();
  const english = finalize ? ENGLISH_FINALIZE_RE : ENGLISH_COMPLETION_RE;
  if (KOREAN_COMPLETION_CLAIM_RE.test(message)) return true;
  if (!exempt && english.test(message)) return true;
  // Fold soft wraps before stripping emphasis. Preserve paragraph breaks,
  // explicit hard breaks and new Markdown blocks as clause boundaries.
  const folded = message.replace(/\r\n?/g, '\n')
    // A heading ends its own block even when ordinary prose follows.
    .replace(/^[ \t]*#{1,6}[ \t][^\n]*\n/gm, '$&\n')
    .replace(/(?<! {2}|\\|\n)\n(?![ \t]*(?:\n|>|(?:[-+*]|\d+[.)]|#{1,6})[ \t]))/g, ' ');
  // Strip emphasis at word edges without splitting snake_case identifiers.
  const plain = folded.replace(/(?<![\p{L}\p{N}_])(\*{1,3}|_{1,3})([^*_\r\n]+)\1(?![\p{L}\p{N}_])/gu, '$2');
  // A question may extend beyond the matched phrase. Keep separate assertions.
  // A sentence ends at . ! ? ; (and any closing brackets or quotes after it) only
  // before a space or the end, so `index.ts` stays whole.
  for (const clause of plain.split(/[\r\n]|(?<=[.!?;]+[)\]"'”’]*)(?=\s|$)/u)) {
    if (exempt && english.test(clause) && !isEnglishQuestion(clause)) return true;
    if (!QUESTION_END_RE.test(clause) && RUSSIAN_COMPLETION_RE.test(clause)) return true;
  }
  return false;
}

// A clause ending in ? (closing brackets, quotes and !? marks may follow) is a
// question. An English question also opens with an auxiliary, so a claim with a
// question after it, such as "Done, want me to push?", still counts as a claim.
// A declaration in the same clause keeps it a claim: "Should be fixed now, can you
// retry?" and "Have implemented all of it, want me to push?" are claims.
// Consulted only with OMC_DRIFT_GUARD_QUESTION_EXEMPT=1. A question opening with "want" is a question whatever follows. A question
// opening with a wh-word (What, Which, How, Why, When, Where, Who) is a question too, unless a statement with a subject comes
// before a comma and a separate question with an auxiliary follows it (see declaresBeforeQuestion): "When all tests passed I
// marked it done, shall I push?" is a claim, while "What still needs to be done?" is a question.
const WH_OPENERS = new Set(['how', 'what', 'when', 'where', 'which', 'who', 'why']);
// Words skipped before the opener: "OK, which bug should be fixed first?" is a question.
const QUESTION_FILLERS = new Set(['and', 'also', 'now', 'ok', 'okay', 'so', 'but']);
// A subject pronoun marks the text before a comma as a statement: "I marked it done" in "When all tests passed I marked it done, shall I push?".
const SUBJECT_PRONOUN_RE = /\b(?:i|we|you|he|she|it|they)\b/iu;
// True when a comma is followed by a question that opens with an auxiliary and the text before that comma has a subject pronoun.
function declaresBeforeQuestion(clause) {
  const parts = clause.split(',');
  for (let i = 1; i < parts.length; i++) {
    const [first = ''] = parts[i].replace(/^[\s("'“‘\[*_~]+/u, '').split(/\s+/u);
    const word = first.toLowerCase();
    if ((ACTION_AUXILIARIES.has(word) || word === 'want') && SUBJECT_PRONOUN_RE.test(parts.slice(0, i).join(','))) return true;
  }
  return false;
}
function isEnglishQuestion(clause) {
  if (!QUESTION_END_RE.test(clause)) return false;
  // Lower case, apostrophe endings dropped ("What's" is "what", "What’s" too).
  const words = clause.replace(/^[\s("'“‘\[*_~]+/u, '').split(/[\s?,]+/u)
    .map((word) => word.toLowerCase().replace(/['’](?:s|re|d|ll|ve|m)$/u, ''))
    .filter(Boolean);
  while (QUESTION_FILLERS.has(words[0])) words.shift();
  const [opener = '', second = ''] = words;
  if (opener === 'want') return true;
  // A wh-question is a question, unless a declaration comes before its final question: "When all tests passed I marked it done,
  // shall I push?" is a claim.
  if (WH_OPENERS.has(opener)) return ACTION_AUXILIARIES.has(second) || !declaresBeforeQuestion(clause);
  if (!ACTION_AUXILIARIES.has(opener)) return false;
  return !DECLARATION_AFTER_AUXILIARY.has(second.replace(/[^A-Za-z]/g, '').toLowerCase()) && !ENGLISH_COMPLETION_RE.test(second);
}
