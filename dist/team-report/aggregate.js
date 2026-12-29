/**
 * Counts per person and per repository. Pure functions: the collectors hand in
 * events, the store keeps the result as JSON, and the template only renders it.
 */
function totalOf(row) {
    return row.commits + row.prs + row.issues + (row.messages ?? 0);
}
export function buildReport(input) {
    const people = new Map();
    const repos = new Map();
    const totals = { commits: 0, prs: 0, issues: 0, messages: 0 };
    const personFor = (name, at) => {
        let row = people.get(name);
        if (!row) {
            row = { person: name, commits: 0, prs: 0, issues: 0, messages: 0, firstAt: at, lastAt: at };
            people.set(name, row);
        }
        const time = Date.parse(at);
        if (time < Date.parse(row.firstAt))
            row.firstAt = at;
        if (time > Date.parse(row.lastAt))
            row.lastAt = at;
        return row;
    };
    for (const event of input.github) {
        const person = personFor(event.person, event.at);
        let repo = repos.get(event.repo);
        if (!repo) {
            repo = { repo: event.repo, commits: 0, prs: 0, issues: 0 };
            repos.set(event.repo, repo);
        }
        if (event.kind === 'commit') {
            person.commits++;
            repo.commits++;
            totals.commits++;
        }
        else if (event.kind === 'pr') {
            person.prs++;
            repo.prs++;
            totals.prs++;
        }
        else {
            person.issues++;
            repo.issues++;
            totals.issues++;
        }
    }
    let discord;
    if (input.discord) {
        const { channelId, includeText, messages } = input.discord;
        for (const message of messages) {
            personFor(message.person, message.at).messages++;
        }
        totals.messages = messages.length;
        discord = {
            channelId,
            messages: messages.length,
            ...(includeText
                ? { texts: messages.map((m) => ({ person: m.person, at: m.at, content: m.content ?? '' })) }
                : {}),
        };
    }
    const sortedPeople = [...people.values()]
        .sort((a, b) => totalOf(b) - totalOf(a) || a.person.localeCompare(b.person))
        .map((row) => ({
        ...row,
        firstAt: new Date(Date.parse(row.firstAt)).toISOString(),
        lastAt: new Date(Date.parse(row.lastAt)).toISOString(),
    }));
    const sortedRepos = [...repos.values()].sort((a, b) => totalOf(b) - totalOf(a) || a.repo.localeCompare(b.repo));
    return {
        period: input.window.period,
        start: input.window.start,
        end: input.window.end,
        generatedAt: input.generatedAt,
        totals,
        people: sortedPeople,
        repos: sortedRepos,
        ...(discord ? { discord } : {}),
        ...(input.missionBoard ? { missionBoard: input.missionBoard } : {}),
        warnings: [...input.warnings],
    };
}
