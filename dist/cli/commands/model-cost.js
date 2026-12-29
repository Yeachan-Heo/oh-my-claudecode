/**
 * `omc model-cost` - cost per model from CodexBar's local cost report.
 *
 * Port of skills/model-usage/scripts/model_usage.py from openclaw (MIT licence): the same choice of the current model
 * (the largest model of the latest day that names one), the same cost coercion (numbers and numeric strings only) and the
 * same text and JSON output. The report comes from `codexbar cost --format json --provider <provider>`, or from a file (or
 * stdin) with --input. The command is off unless OMC_MODEL_COST=1.
 */
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
const PROVIDERS = ['codex', 'claude'];
const MODES = ['current', 'all'];
const FORMATS = ['text', 'json'];
/** A decimal number as a string: an optional sign, digits with an optional fraction or exponent. */
const DECIMAL_TEXT = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const DATE_TEXT = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
function isRow(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** The breakdown rows of a daily entry; anything else is no row. */
function breakdownsOf(entry) {
    const breakdowns = entry.modelBreakdowns;
    return Array.isArray(breakdowns) ? breakdowns.filter(isRow) : [];
}
function dateOf(entry) {
    return typeof entry.date === 'string' ? entry.date : undefined;
}
/** A cost as a finite number, or undefined: booleans, NaN, infinities and non-numeric text are not costs. */
function finiteCost(value) {
    if (typeof value === 'number')
        return Number.isFinite(value) ? value : undefined;
    if (typeof value !== 'string')
        return undefined;
    const text = value.trim();
    if (!DECIMAL_TEXT.test(text))
        return undefined;
    const number = Number(text);
    return Number.isFinite(number) ? number : undefined;
}
/** The day as milliseconds at UTC midnight, or undefined when it is not a real YYYY-MM-DD date. */
function dayTime(value) {
    if (typeof value !== 'string')
        return undefined;
    const match = DATE_TEXT.exec(value);
    if (!match)
        return undefined;
    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const time = Date.UTC(year, month - 1, day);
    const check = new Date(time);
    return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day
        ? time
        : undefined;
}
/** The entries in date order. The sort is stable, and an entry without a string date sorts first. */
function byDate(entries) {
    return [...entries].sort((a, b) => {
        const left = dateOf(a) ?? '';
        const right = dateOf(b) ?? '';
        return left < right ? -1 : left > right ? 1 : 0;
    });
}
/** The rows of the last `days` days, counted back from today (local time), today included. */
function filterByDays(entries, days) {
    if (days === undefined)
        return entries;
    const today = new Date();
    const cutoff = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1));
    return entries.filter((entry) => {
        const time = dayTime(entry.date);
        return time !== undefined && time >= cutoff;
    });
}
function aggregateCosts(entries) {
    const totals = new Map();
    for (const entry of entries) {
        for (const item of breakdownsOf(entry)) {
            const model = item.modelName;
            const cost = finiteCost(item.cost);
            if (typeof model !== 'string' || cost === undefined)
                continue;
            totals.set(model, (totals.get(model) ?? 0) + cost);
        }
    }
    return totals;
}
/** The current model: the costliest one of the latest day that names one, else the last model a day lists. */
function pickCurrentModel(entries) {
    for (const entry of byDate(entries).reverse()) {
        const scored = [];
        for (const item of breakdownsOf(entry)) {
            const cost = finiteCost(item.cost);
            if (typeof item.modelName === 'string' && cost !== undefined)
                scored.push({ model: item.modelName, cost });
        }
        if (scored.length > 0) {
            scored.sort((a, b) => b.cost - a.cost);
            return { model: scored[0].model, date: dateOf(entry) };
        }
        const used = entry.modelsUsed;
        if (Array.isArray(used) && used.length > 0 && typeof used[used.length - 1] === 'string') {
            return { model: used[used.length - 1], date: dateOf(entry) };
        }
    }
    return {};
}
/** The cost of `model` on its latest day in the rows, and that day. */
function latestDayCost(entries, model) {
    for (const entry of byDate(entries).reverse()) {
        for (const item of breakdownsOf(entry)) {
            if (item.modelName === model)
                return { date: dateOf(entry), cost: finiteCost(item.cost) };
        }
    }
    return {};
}
/** A dollar amount with two decimals and thousands separators, as the source formats it; a missing amount is an em dash. */
function usd(value) {
    if (value === null)
        return '—';
    const [whole, fraction] = value.toFixed(2).split('.');
    return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${fraction}`;
}
/** The report with its keys in code point order, as `json.dumps(sort_keys=True)` writes it. */
function sortKeysDeep(value) {
    if (Array.isArray(value))
        return value.map(sortKeysDeep);
    if (!isRow(value))
        return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeysDeep(value[key])]));
}
function runCodexbar(provider, days) {
    const args = ['cost', '--format', 'json', '--provider', provider];
    if (days !== undefined)
        args.push('--days', String(days));
    let output;
    try {
        output = execFileSync('codexbar', args, {
            encoding: 'utf-8',
            stdio: ['ignore', 'pipe', 'inherit'],
            windowsHide: true,
            timeout: 60_000,
            maxBuffer: 64 * 1024 * 1024,
        });
    }
    catch (error) {
        const code = error.code;
        if (code === 'ENOENT') {
            throw new Error('codexbar not found on PATH. Install the CodexBar CLI, or pass --input <file>.');
        }
        if (code === 'ENOBUFS')
            throw new Error('codexbar cost output is larger than 64 MiB; narrow it with --days.');
        if (code === 'ETIMEDOUT')
            throw new Error('codexbar cost did not answer within 60 s.');
        const status = error.status;
        throw new Error(`codexbar cost failed (exit ${status ?? 'unknown'}).`);
    }
    let payload;
    try {
        payload = JSON.parse(output);
    }
    catch (error) {
        throw new Error(`Failed to parse codexbar JSON output: ${error.message}`);
    }
    if (!Array.isArray(payload))
        throw new Error('Expected codexbar cost JSON array.');
    return payload;
}
function readInput(input) {
    const raw = readFileSync(input === '-' ? 0 : input, 'utf-8');
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
}
/** The provider's report: a file or stdin holds either one report or a list of them, one per provider. */
function loadPayload(input, provider, days) {
    const data = input ? readInput(input) : runCodexbar(provider, days);
    if (isRow(data)) {
        const named = 'provider' in data ? data.provider : provider;
        if (named !== provider)
            throw new Error(`Provider '${provider}' not found in codexbar payload.`);
        return data;
    }
    if (Array.isArray(data)) {
        const match = data.find((entry) => isRow(entry) && entry.provider === provider);
        if (match)
            return match;
        throw new Error(`Provider '${provider}' not found in codexbar payload.`);
    }
    throw new Error('Unsupported JSON input format.');
}
function printJson(report, pretty) {
    console.log(JSON.stringify(pretty ? sortKeysDeep(report) : report, null, pretty ? 2 : undefined));
}
/** `omc model-cost`: prints the cost per model; exit code 2 for a usage problem or no data, 1 when the report cannot be read. */
export async function modelCostCommand(options) {
    if (process.env.OMC_MODEL_COST !== '1') {
        console.error('[OMC] model-cost is off. Set OMC_MODEL_COST=1 to enable it.');
        return 2;
    }
    const provider = options.provider ?? 'codex';
    const mode = options.mode ?? 'current';
    const format = options.format ?? 'text';
    if (!PROVIDERS.includes(provider)) {
        console.error(`[OMC] --provider must be one of: ${PROVIDERS.join(', ')}`);
        return 2;
    }
    if (!MODES.includes(mode)) {
        console.error(`[OMC] --mode must be one of: ${MODES.join(', ')}`);
        return 2;
    }
    if (!FORMATS.includes(format)) {
        console.error(`[OMC] --format must be one of: ${FORMATS.join(', ')}`);
        return 2;
    }
    let payload;
    try {
        payload = loadPayload(options.input, provider, options.days);
    }
    catch (error) {
        console.error(`[OMC] ${error.message}`);
        return 1;
    }
    const dailyValue = payload.daily;
    const entries = filterByDays(Array.isArray(dailyValue) ? dailyValue.filter(isRow) : [], options.days);
    if (mode === 'current') {
        let model = options.model;
        let latestDate;
        if (!model) {
            const picked = pickCurrentModel(entries);
            model = picked.model;
            latestDate = picked.date;
        }
        if (!model) {
            console.error('[OMC] No model data found in codexbar cost payload.');
            return 2;
        }
        const totalCost = aggregateCosts(entries).get(model) ?? null;
        const latest = latestDayCost(entries, model);
        if (format === 'json') {
            printJson({
                provider,
                mode,
                model,
                latestModelDate: latestDate ?? null,
                totalCostUSD: totalCost,
                latestDayCostUSD: latest.cost ?? null,
                latestDayCostDate: latest.date ?? null,
                dailyRowCount: entries.length,
            }, options.pretty === true);
        }
        else {
            const lines = [`Provider: ${provider}`, `Current model: ${model}`];
            if (latestDate)
                lines.push(`Latest model date: ${latestDate}`);
            lines.push(`Total cost (rows): ${usd(totalCost)}`);
            if (latest.date)
                lines.push(`Latest day cost: ${usd(latest.cost ?? null)} (${latest.date})`);
            lines.push(`Daily rows: ${entries.length}`);
            console.log(lines.join('\n'));
        }
        return 0;
    }
    const totals = [...aggregateCosts(entries)].sort((a, b) => b[1] - a[1]);
    if (totals.length === 0) {
        console.error('[OMC] No model breakdowns found in codexbar cost payload.');
        return 2;
    }
    if (format === 'json') {
        printJson({
            provider,
            mode,
            models: totals.map(([model, cost]) => ({ model, totalCostUSD: cost })),
        }, options.pretty === true);
    }
    else {
        console.log([`Provider: ${provider}`, 'Models:', ...totals.map(([model, cost]) => `- ${model}: ${usd(cost)}`)].join('\n'));
    }
    return 0;
}
