/**
 * Markdown report built from the stored counts. No model runs here; a summary
 * written by `summarize` is only placed above the counts.
 */
function cell(value) {
    return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}
export function renderTeamReport(id, data, summary) {
    const lines = [];
    lines.push(`# Team report${id === undefined ? '' : ` ${id}`} (${data.period})`);
    lines.push('');
    lines.push(`Window: ${data.start} to ${data.end} (UTC). Generated ${data.generatedAt}.`);
    lines.push('');
    if (summary) {
        lines.push('## Summary', '', summary.trim(), '');
    }
    lines.push('## Totals', '');
    lines.push(`- Commits: ${data.totals.commits}`);
    lines.push(`- Pull requests: ${data.totals.prs}`);
    lines.push(`- Issues: ${data.totals.issues}`);
    if (data.discord)
        lines.push(`- Discord messages: ${data.discord.messages} (channel ${data.discord.channelId})`);
    lines.push('');
    lines.push('## People', '');
    if (data.people.length === 0) {
        lines.push('No activity in the window.', '');
    }
    else if (data.discord) {
        lines.push('| Person | Commits | PRs | Issues | Messages | First | Last |', '|---|---:|---:|---:|---:|---|---|');
        for (const row of data.people) {
            lines.push(`| ${cell(row.person)} | ${row.commits} | ${row.prs} | ${row.issues} | ${row.messages} | ${row.firstAt} | ${row.lastAt} |`);
        }
        lines.push('');
    }
    else {
        lines.push('| Person | Commits | PRs | Issues | First | Last |', '|---|---:|---:|---:|---|---|');
        for (const row of data.people) {
            lines.push(`| ${cell(row.person)} | ${row.commits} | ${row.prs} | ${row.issues} | ${row.firstAt} | ${row.lastAt} |`);
        }
        lines.push('');
    }
    lines.push('## Repositories', '');
    if (data.repos.length === 0) {
        lines.push('No repository activity in the window.', '');
    }
    else {
        lines.push('| Repository | Commits | PRs | Issues |', '|---|---:|---:|---:|');
        for (const row of data.repos) {
            lines.push(`| ${cell(row.repo)} | ${row.commits} | ${row.prs} | ${row.issues} |`);
        }
        lines.push('');
    }
    if (data.missionBoard) {
        lines.push('## Current sessions', '');
        if (data.missionBoard.missions.length === 0) {
            lines.push('No active missions.', '');
        }
        else {
            lines.push('| Mission | Source | Status | Workers | Tasks done | Updated |', '|---|---|---|---:|---:|---|');
            for (const mission of data.missionBoard.missions) {
                const done = `${mission.taskCounts.completed}/${mission.taskCounts.total}`;
                lines.push(`| ${cell(mission.name)} | ${mission.source} | ${mission.status} | ${mission.workerCount} | ${done} | ${mission.updatedAt} |`);
            }
            lines.push('');
        }
    }
    if (data.warnings.length > 0) {
        lines.push('## Warnings', '');
        for (const warning of data.warnings)
            lines.push(`- ${warning}`);
        lines.push('');
    }
    return `${lines.join('\n')}\n`;
}
