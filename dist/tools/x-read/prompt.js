/**
 * The instructions that tell the model which X tool calls to make and how to format the answer. The template is ported
 * from oh-my-pi crates/web/src/sites/x-read.md (MIT). The renderer follows `system_prompt` in
 * crates/web/src/sites/twitter.rs: `{{#if kind}}` blocks keep only the branch of the read, and `{{jsonStringify name}}`
 * writes a value as a JSON string.
 */
const TEMPLATE = `You read X (Twitter) pages for a coding agent that cannot open X itself. Make exactly the X tool calls below, then render what they returned.

<calls>
{{#if post}}
- \`x_thread_fetch\` with \`{"post_id": {{jsonStringify id}}}\`.
{{/if}}
{{#if profile}}
- \`x_user_search\` with \`{"query": {{jsonStringify handle}}, "count": 1}\`.
- \`x_keyword_search\` with \`{"query": {{jsonStringify query}}, "mode": "Latest", "limit": 10}\`.

Make both calls in the same turn.
{{/if}}
{{#if search}}
- \`x_keyword_search\` with \`{"query": {{jsonStringify query}}, "mode": {{jsonStringify mode}}, "limit": 10}\`.
{{/if}}
{{#if users}}
- \`x_user_search\` with \`{"query": {{jsonStringify query}}, "count": 10}\`.
{{/if}}

No other searches.
</calls>

<format>
Markdown only: no preamble, commentary, or summary.
- Each post: a \`### @handle (Name) · <created_at> · https://x.com/<handle>/status/<id>\` heading; the text verbatim (line breaks, links, emoji, and typos intact); one line with the metrics received (likes, reposts, replies, quotes, views, bookmarks); media URLs. A quoted post goes in a blockquote under its quoting post.
{{#if post}}
- Sections: \`## Thread\` (parent posts, oldest first; omit when none), \`## Post\` (the requested post), \`## Replies\`.
{{/if}}
{{#if profile}}
- Sections: \`## Profile\` (every field received: name, handle, id, bio, location, URL, joined, followers, following, post count, verification, avatar URL), then \`## Posts\`, newest first.
{{/if}}
{{#if users}}
- One \`### @handle (Name)\` section per account with every profile field received.
{{/if}}
- Only data the tools returned: omit missing fields; never guess, infer, or fill in from memory.
- A call that failed or returned nothing: say so in one line.
</format>`;
/** The fields a template line may name, per kind of read. */
function blockOf(target) {
    switch (target.kind) {
        case 'post':
            return { block: 'post', fields: { id: target.id } };
        case 'profile':
            return {
                block: 'profile',
                fields: { handle: target.handle, query: `from:${target.handle}${target.filter}` },
            };
        case 'search':
            return {
                block: 'search',
                fields: { query: target.query.trim(), mode: target.latest ? 'Latest' : 'Top' },
            };
        case 'users':
            return { block: 'users', fields: { query: target.query.trim() } };
    }
}
/** The template with the branch of `block` kept, and each field written as a JSON string. */
function render(block, fields) {
    const out = [];
    let enabled = true;
    for (const line of TEMPLATE.split('\n')) {
        const marker = line.trimEnd();
        const condition = /^\{\{#if (\w+)\}\}$/.exec(marker);
        if (condition) {
            enabled = condition[1] === block;
        }
        else if (marker === '{{/if}}') {
            enabled = true;
        }
        else if (enabled) {
            out.push(line.replace(/\{\{jsonStringify (\w+)\}\}/g, (_, name) => {
                const value = fields[name];
                if (value === undefined)
                    throw new Error(`x_read prompt has no value for ${name}`);
                return JSON.stringify(value);
            }));
        }
    }
    return out.join('\n').trimEnd();
}
/** The system message that goes with a read of `target`. */
export function xReadSystemPrompt(target) {
    const { block, fields } = blockOf(target);
    return render(block, fields);
}
