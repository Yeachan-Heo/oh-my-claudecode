/**
 * Zero-dependency Jev client (TypeSafe System One).
 *
 * POSTs {state, questions, model} - the model from options.model, else the
 * "jev-latest" alias - with bearer auth and an
 * AbortController timeout. No retry — the interactive path degrades instead.
 * Throws JevClientError on any failure; the resolver catches and degrades.
 */
import { isLoopbackJevEndpoint } from '../../../scripts/lib/jev-endpoint.mjs';
import { NOUL_YES_THRESHOLD, noulIsYes } from '../../../scripts/lib/jev-answers.mjs';
export { NOUL_YES_THRESHOLD };
export class JevClientError extends Error {
    status;
    retryAfter;
    body;
    noResponse;
    constructor(message, details = {}) {
        super(message);
        this.name = 'JevClientError';
        this.status = details.status;
        this.retryAfter = details.retryAfter;
        this.body = details.body;
        this.noResponse = details.noResponse;
    }
}
export async function queryJev(state, questions, options) {
    const fetchFn = options.fetchFn ?? fetch;
    const controller = new AbortController();
    let timer;
    let responded = false;
    const timeoutPromise = new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new JevClientError(`jev request timed out after ${options.timeoutMs}ms`, { noResponse: !responded }));
        }, options.timeoutMs);
    });
    try {
        const response = await Promise.race([fetchFn(options.endpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(options.apiKey !== null && !isLoopbackJevEndpoint(options.endpoint) ? { Authorization: `Bearer ${options.apiKey}` } : {}),
                },
                body: JSON.stringify({ state, questions: serializeQuestions(questions), model: options.model ?? JEV_MODEL }),
                // 'manual' hands back a 3xx reply, which is not ok: it fails the request (HTTP <status>) and is never followed to another address.
                redirect: 'manual',
                signal: controller.signal,
            }), timeoutPromise]);
        responded = true;
        if (!response.ok) {
            const retryAfter = response.headers?.get?.('retry-after') ?? undefined;
            const wanted = response.status === 429 ? options.bodyForRetry?.(retryAfter) : undefined;
            throw new JevClientError(`jev request failed: HTTP ${response.status}`, {
                status: response.status,
                retryAfter,
                ...(wanted ? { body: await readErrorBody(response, wanted.maxChars) } : {}),
            });
        }
        const body = await response.json();
        return validateJevResponse(body);
    }
    catch (error) {
        if (controller.signal.aborted && !(error instanceof JevClientError)) {
            throw new JevClientError(`jev request timed out after ${options.timeoutMs}ms`, { noResponse: !responded });
        }
        throw error instanceof JevClientError
            ? error
            : new JevClientError(error instanceof Error ? error.message : String(error), { noResponse: !responded });
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
/**
 * The first `maxChars` characters of a failed response's body, or undefined when it cannot be read within a
 * second. The stream is read only as far as needed and then cancelled. Never throws.
 */
async function readErrorBody(response, maxChars) {
    let timer;
    let reader;
    try {
        const read = async () => {
            if (typeof response.body?.getReader !== 'function')
                return String(await response.text()).slice(0, maxChars);
            reader = response.body.getReader();
            const decoder = new TextDecoder();
            let text = '';
            while (text.length < maxChars) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                text += decoder.decode(value, { stream: true });
            }
            return text.slice(0, maxChars);
        };
        return await Promise.race([
            read(),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(undefined), 1000);
            }),
        ]);
    }
    catch {
        return undefined;
    }
    finally {
        if (timer)
            clearTimeout(timer);
        try {
            await reader?.cancel();
        }
        catch {
            // The body is not needed any more.
        }
    }
}
export const JEV_MODEL = 'jev-latest';
/**
 * Map authored questions onto the wire schema. Criteria are authored as a
 * named map for readability, but `score` questions are rejected with HTTP 422
 * (`Input should be a valid list`) unless the criteria are an ordered list of
 * descriptions from low to high; the answer legend then comes back keyed by
 * index. `choice` and `noul` take the map unchanged.
 */
export function serializeQuestions(questions) {
    // Question names are keys from data: no prototype, so a name such as __proto__ is an entry of its own.
    const out = Object.create(null);
    for (const [name, question] of Object.entries(questions)) {
        out[name] = question.type === 'score'
            ? { ...question, criteria: Object.values(question.criteria) }
            : question;
    }
    return out;
}
/**
 * Minimal response validation: object with a non-empty `answers` dict whose
 * entries are objects with a string `type`. Throws JevClientError otherwise.
 */
export function validateJevResponse(body) {
    if (body === null || typeof body !== 'object') {
        throw new JevClientError('invalid response: expected object');
    }
    const { answers } = body;
    if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) {
        throw new JevClientError('invalid response: missing answers object');
    }
    const entries = Object.entries(answers);
    if (entries.length === 0) {
        throw new JevClientError('invalid response: answers is empty');
    }
    for (const [name, answer] of entries) {
        if (answer === null || typeof answer !== 'object' || typeof answer.type !== 'string') {
            throw new JevClientError(`invalid response: answer "${name}" has no string type`);
        }
    }
    return body;
}
/**
 * Read a Noul answer as yes/no. The API returns `noul` as the probability of
 * "yes" (0-1), not as a boolean, so `noul === true` never matches a real
 * answer. A boolean is still accepted; a missing, non-finite or out-of-range
 * (outside 0-1) value reads as "no". The rule lives in scripts/lib/jev-answers.mjs.
 */
export function noulAnswerIsYes(answer) {
    return noulIsYes(answer);
}
