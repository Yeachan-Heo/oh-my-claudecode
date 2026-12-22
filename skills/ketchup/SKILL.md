---
name: ketchup
description: "Catch up read-only since the user's last real message. Check current work and list every unresolved human-only decision, including older ones, with evidence, a recommendation, and option costs. For 'catch me up' after stepping away."
aliases: []
metadata:
  credits:
    session-catchup: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# Ketchup

Catch the user up on what changed and give them enough context to make the calls that only they own.

## Workflow

1. Start at the last real human message before this `/ketchup` request. Worker reports, subagent results, and notifications are not human messages and do not reset that boundary. Assume the user remembers nothing after it.
2. Keep this turn read-only. Gather the chat's work and reports, then check the current state of each relevant PR, CI run, and worker through allowed read-only mechanisms. Use available forge status queries, worker status tools, and existing logs. Do not change code, start jobs or an app, rerun CI, or post messages. If access or a status tool is unavailable, report the fact as unknown or not checked rather than reusing stale status as current. In-flight work stays in flight until its result arrives.
3. Collect every unresolved human-only decision, even one raised before that boundary. An action item is a product choice, required approval, irreversible step, or access only the user can provide. Agent-doable work is not a human action. Name that work separately, and do not invent a decision to fill the reply.
4. For each decision, gather the item and its existing link, user impact, evidence, recommendation, and risk. For a choice, include every weighed option with its gain and cost and the current state. Include prerequisites and irreversible consequences. Say what waiting costs when more than delay is at stake. Mark missing decision facts unknown.
5. Write the catch-up in the order below. Verify every number against its evidence and say when a previous number was wrong.

## Reply

- Open with one short sentence naming what waits on the user, or saying that nothing does. If nothing changed and nothing waits, stop there.
- Summarize what changed in a short bullet per requested outcome. Name failures, fixes, and work that is running, blocked, or not checked. Keep this section under 100 words when possible. Never label work done while it still needs a human action.
- List every human action with its recommendation, impact, evidence, and risk. A link adds detail but does not replace the facts needed to decide. Group a shared call once, then give each affected item its own bullet, riskiest first. For options, the gain and cost explain the tradeoff. Do not drop older calls or compress items to fit a word limit.
- End with one line naming work the agent can still do. Report it without starting it during this read-only turn.

Use plain words and short sentences. Embed existing screenshots or videos when they help. Draw small diagrams only from known facts and within read-only limits. Do not invent a screen or chart data, and do not draw a status list. Link only artifacts that exist.
