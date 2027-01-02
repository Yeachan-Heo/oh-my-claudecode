import type { GuideFile } from '../types.js';

export const guide: GuideFile = {
  bundles: {
    'project-recall': {
      does: 'When you ask about something settled before, Claude gets the matching notes from this project together with your question. It also ranks notes for search, collects lines worth keeping for /oh-my-claudecode:memory-review, checks new notes and repeats your high-priority rules.',
      when: 'You ask Claude to remember why the project uses this database, and it guesses although the reason is in the notes.',
      after: 'With OMC_MEMORY=1 each message is searched locally unless an outside service has autoRecall; else trigger words start the lookup. Other languages need Every message in When to search saved notes. Saved rules are marked as background, so Claude may follow them less. Notes stay here unless you add an outside service.',
      youNeed: 'Some saved notes, rules or wiki pages in the project, and OMC installed as a Claude Code plugin.',
    },
    'decision-memory': {
      does: 'Claude can look up what you decided, also in a new session. You ask it to save a decision, and it is kept with its date. When you change your mind, the new decision takes the place of the old one, and the old text stays in the history.',
      when: 'Last month you chose a database for a good reason. Today Claude suggests another one, because it does not know that.',
      after: 'Decisions are saved as text files in .omc/wiki in the project folder. A search index with a copy of their text is in .omc/state. Each message you write is compared with them on this computer. To turn it off, run omc features disable memory and start a new session. The files stay on your disk.',
      youNeed: 'OMC installed as a Claude Code plugin, and a project folder; your home folder does not count as one. No extra model or online service is needed.',
    },
    'memory-copies': {
      does: 'You can keep dated copies of your notes, sync them through git, send them to Obsidian, Notion or gbrain, or make one HTML page. A fifth choice records changes in Claude Code\'s own memory, so you can undo one. A sixth offers to copy memory left under a renamed folder\'s old path.',
      when: 'You work on the same project on a laptop and a desktop, and each of them has different notes.',
      after: 'Nothing is on until you choose. Git sync and Notion send notes out of this computer; gbrain or a synced Obsidian vault may too. The rest stays here; the record of changes also keeps text you deleted. Dated copies are made at session start, app copies after each save. Git sync and the HTML page run only on command.',
      youNeed: 'For dated copies and the record of memory changes, the OMC plugin. For sync, git, gh and a private GitHub repository. For other apps, an Obsidian vault, a Notion token or the gbrain program.',
    },
    'wiki-upkeep': {
      does: 'You can check what a wiki statement is based on and what a page said before. The wiki is a folder of pages where Claude keeps knowledge about the project. This bundle saves old versions, evidence for statements, and named links between pages.',
      when: 'A wiki page says the opposite of what you remember, and nobody knows when it changed.',
      after: 'Old versions are saved from now on; earlier changes cannot be recovered. Evidence and links are saved only when Claude adds them, so ask for them. Links also need a table of link types in .omc/wiki/SCHEMA.md. For the report, ask Claude to check the wiki. Restart Claude Code to get these tools.',
      youNeed: 'A project wiki. To start one, ask Claude to add a page with /oh-my-claudecode:wiki.',
    },
    'document-work': {
      does: 'Claude handles research and writing differently from code. It is told which helper agents suit documents, and to answer with a summary, sources and open questions. When you start a longer work mode such as ralph, it is also told what counts as finished.',
      when: 'You ask for a market report, and Claude starts to talk about tests and code review.',
      after: 'These are hints for Claude; nothing checks the result. OMC recognises the work by words such as report, research or presentation, and a single such word is not enough. Run /oh-my-claudecode:km on to mark the whole project as document work. The general hint comes once per session.',
      youNeed: 'Nothing else.',
    },
  },
  features: {
    memory: {
      does: 'Claude gets tools to save a decision, find it, correct it and undo a change. With each message you write, OMC looks for matching saved pages. Approved pages give Claude their text; others give only titles. The search tool also covers the notes Claude Code keeps itself.',
      when: 'On Monday you explained why the shop keeps prices in cents, and on Thursday Claude asks about it again.',
      example: 'Write: remember: we keep prices in cents to avoid rounding errors. In a new session, ask: how do we store prices? In any language, you can start with omc: remember.',
      after: 'It works from the next session. Pages and their old versions go to .omc/wiki in the project, or to a folder for all projects if you ask for that. If a similar page exists, nothing is saved until you or Claude choose: replace it or keep both. omc features disable memory turns it off; the files stay.',
      with: [
        { feature: 'memory-capture', why: 'Collects lines worth keeping from your messages. You turn it on separately.' },
        { feature: 'memory-backup', why: 'Makes dated copies of the saved pages, in case you lose one.' },
        { feature: 'memory-sync-git', why: 'Brings the saved pages to your other computers.' },
      ],
    },
    'only-tools': {
      does: 'Another AI app sees only three OMC tools: memory_save saves a decision, memory_entry shows or corrects it, and recall_search finds it. All other OMC tools are hidden from that app. The app must support MCP, a common way to give tools to AI apps.',
      when: 'You use a second AI app on the same project. It should share your saved decisions, but it also gets all the other OMC tools.',
      example: 'In the other app\'s MCP settings, add OMC_ONLY_TOOLS=memory to the env of the OMC server. Restart the app, and it lists three OMC tools.',
      after: 'A misspelled name stops the server, so the app gets no OMC tools. OMC_MEMORY=0 in the same env takes away all three tools, unless OMC_RECALL_SEARCH=1 keeps recall_search. OMC_DISABLE_TOOLS can still hide some of the three. Do not set this in Claude Code\'s settings.json, or Claude loses its other OMC tools too.',
      with: [
        { feature: 'memory', why: 'Explains how decisions are saved, found and corrected.' },
        { feature: 'memory-project', why: 'Chooses the project whose memory the other app uses.' },
        { feature: 'disable-tools', why: 'Hides only the kinds of tools you name and keeps the rest.' },
      ],
    },
    'memory-project': {
      does: 'You tell OMC which project\'s decisions another AI app works with. You give the full path of the project folder, and the app saves, reads and searches there. Without this path, OMC goes by the folder in which its server was started, which may be a different project.',
      when: 'Your other AI app starts in its own folder, so a decision about your shop is refused or lands in the wrong project.',
      example: 'In the other app\'s MCP settings, add OMC_ONLY_TOOLS=memory and OMC_MEMORY_PROJECT=/home/anna/shop to the env of the OMC server. On Windows, write C:/Users/anna/shop.',
      after: 'It works only together with OMC_ONLY_TOOLS=memory. The tools return an error if the path is empty, not a full path, missing or a file. Your home folder and the top folder of a disk are refused too. A folder inside a git repository stands for its top folder. For another project, change the path and restart the app.',
      with: [
        { feature: 'memory', why: 'Explains how decisions are saved, found and corrected.' },
        { feature: 'only-tools', why: 'Must be set for the same app, or this path has no effect.' },
      ],
    },
    'memory-recall': {
      does: 'Claude gets what you settled earlier without having to look for it. When you ask about the past, or on every message with OMC_MEMORY=1, OMC adds up to three matches to your message. Wiki pages approved for recall count; without OMC_MEMORY=1, saved notes and rules do too.',
      when: 'You ask Claude to remember why the team dropped Redis, and the answer is in a note from last month.',
      example: 'You write: remember how we deploy to staging? The saved note about staging goes to Claude with your question.',
      after: 'With OMC_MEMORY=1, a page is approved by omc memory approve <id> until it changes; else it needs recall: true and a recall_summary. Trigger words like remember, last time or pamiętasz start the lookup, unless OMC_MEMORY=1 makes it every message, locally. Claude Code\'s own memory is not searched. Needs the OMC plugin.',
      with: [
        { feature: 'memory-index', why: 'When no approved note matches, Claude gets the titles of other matching wiki pages.' },
        { feature: 'memory-capture', why: 'Helps you save notes, so that there is something to find.' },
        { feature: 'memory-utility', why: 'Keeps notes you marked as harmful from coming back.' },
      ],
    },
    'memory-index': {
      does: 'Better and newer matches come first in searches. For this OMC builds a small database that it can remake from your notes at any time. Claude\'s wiki search still finds only wiki pages; omc memory search also finds notes, rules and the notepad.',
      when: 'The wiki has grown to dozens of pages, and a search returns many that mention the word only in passing.',
      after: 'Everything stays on this computer unless you set OMC_EMBED_URL, the address of a service that searches by meaning; then pages, notes and searches go to it. If the library better-sqlite3 is missing, OMC keeps using the simpler word search. The new search works after you restart Claude Code.',
      with: [
        { feature: 'memory-recall', why: 'Can then point Claude to wiki pages you have not approved for recall.' },
        { feature: 'recall-search', why: 'Then takes its hits from notes and the wiki out of this index.' },
      ],
    },
    'memory-capture': {
      does: 'Rules you mention in passing are not lost. After each answer OMC looks in your messages for words such as remember, always, never or from now on, and puts those lines in a list. You decide which of them become notes.',
      when: 'Last week you wrote that generated files must never be edited, and today you have to say it again.',
      example: '/oh-my-claudecode:memory-review shows the collected lines and asks which to keep as a note, a rule or a wiki page.',
      after: 'Nothing becomes a note until you accept it. The list also gets ordinary sentences that contain always or never. Pasted text is not read, and neither are messages you send while Claude is working. Works only with the OMC plugin.',
      with: [
        { feature: 'memory-recall', why: 'Brings back lines accepted as a note or rule when you ask about the past.' },
        { feature: 'memory-guard', why: 'Checks a line you accept for banned text and contradictions.' },
      ],
    },
    'memory-utility': {
      does: 'A wrong note stops being recalled. You tell Claude that a saved note is helpful, harmful or outdated, and OMC remembers it. Harmful and outdated notes are no longer added when you ask about the past.',
      when: 'Claude keeps bringing up a note about a server you shut down months ago.',
      example: 'Tell Claude: mark the wiki page old-server as outdated. Claude Code asks you to confirm. omc memory utility lists the verdicts.',
      after: 'Nothing is deleted: such a note can still show in the notes at session start and in repeated rules, and a search finds it. A message that names a recalled note and corrects it also counts as harmful. Your latest verdict counts. The feedback tool appears after you restart Claude Code.',
      with: [
        { feature: 'memory-recall', why: 'Needed: it is the feature that adds notes to your messages.' },
        { feature: 'memory-index', why: 'Search results then follow your verdicts as well.' },
      ],
    },
    'memory-guard': {
      does: 'A new note that contradicts an older one does not slip in unnoticed. OMC compares the two and marks both when they disagree. You can also ban words or phrases; a note that contains one is refused.',
      when: 'One note says the project uses npm, a newer one says pnpm, and Claude follows whichever it finds.',
      after: 'At first nothing is banned; ask Claude to add a phrase to the memory blacklist. OMC compares words, so it misses the same idea in other words. If a note in Claude Code\'s own memory contradicts a wiki page, you are asked before it is saved. Restart Claude Code to get the tools for banned phrases and contradictions.',
      with: [
        { feature: 'wiki-history', why: 'Needed to settle a contradiction between wiki pages.' },
        { feature: 'memory-recall', why: 'Does not bring up notes marked as contradicting until you settle it.' },
      ],
    },
    'recall-search': {
      does: 'Claude can search in one go the notepad, project notes, the wiki, notes shared between agents, saved command output and past sessions. Claude Code\'s own memory is not one of them. Each hit says where it comes from.',
      when: 'You know you talked about blue-green deploys, but not whether it is in the wiki or in an old conversation.',
      example: 'Ask Claude: search our notes and past sessions for blue-green deploy.',
      after: 'Claude searches only when it decides to or you ask, and adds nothing to messages. It matches words, not meaning: a note needs half of them, a past session all. With OMC_MEMORY=1 a hit keeps its text up to 16 000 bytes, and a cut note opens in full with memory_entry show. The tool appears after you restart Claude Code.',
      with: [
        { feature: 'output-index', why: 'Needed if saved command output should be searched too.' },
        { feature: 'memory-index', why: 'Gives better ranked hits from notes and the wiki.' },
      ],
    },
    'project-memory-frame': {
      does: 'What you say today counts more than an old note. The summary of project notes that Claude gets at session start begins with a remark: it may be out of date, and your latest instruction and the real state of the code come first.',
      when: 'Claude follows a note from three months ago, although the project has changed since.',
      after: 'Saved rules in that summary lose weight too, so Claude may follow them less strictly. The remark is also added when a long conversation is shortened. Your notes themselves do not change.',
      with: [
        { feature: 'top-of-mind-directives', why: 'Repeats high-priority rules with each message, without this remark.' },
      ],
    },
    'top-of-mind-directives': {
      does: 'Your most important rules stay in view during a long conversation. With every message you send, OMC gives Claude the saved project rules that are marked as high priority.',
      when: 'An hour into a session, Claude forgets the rule that tests must pass before a commit.',
      example: 'Tell Claude: add a high-priority rule to project memory, do not change the folder legacy.',
      after: 'Each message adds one more copy of the rules, so long rules fill the conversation sooner. By default the text is cut at 4000 characters. Rules without high priority and expired rules are left out; with no such rule, nothing is added. Works only with the OMC plugin.',
      with: [
        { feature: 'tools-memory-directives', why: 'Lets Claude delete a rule that should no longer be repeated.' },
      ],
    },
    'tools-memory-directives': {
      does: 'You can have an outdated project rule removed by asking Claude. It gets a tool that deletes one rule from the project memory. The tools it has anyway read the rules and add new ones.',
      when: 'The project moved from npm to pnpm, and a saved rule still tells Claude to use npm.',
      example: 'Ask Claude: delete the project rule about npm. It looks up the id of the rule and removes it.',
      after: 'The rule is deleted at once and there is no undo. You can also do it yourself, without this switch: omc memory directives remove and the id of the rule. The tool appears after you restart Claude Code.',
      with: [
        { feature: 'memory-backup', why: 'Keeps dated copies from which a deleted rule can be restored.' },
      ],
    },
    'auto-memory': {
      does: 'A new session starts with a summary of what you did in earlier ones. Once a day per project, OMC sends excerpts of past sessions to a Claude model, which writes the summary. It may also draft skills, which are saved instructions for repeated work.',
      when: 'Every Monday you explain to Claude again what you worked on last week.',
      example: 'omc memory view shows the current summary, and omc memory clear deletes it for this project.',
      after: 'It uses your Claude plan: up to nine model calls a day per project. This switch covers all projects. For one project only, leave it alone and say yes in /oh-my-claudecode:omc-setup there. The summary can be wrong; skill drafts wait for your approval. Needs the OMC plugin and a Claude login, not just an API key.',
      with: [
        { feature: 'memory-capture', why: 'The way without model calls: it collects only lines you wrote yourself.' },
      ],
    },
    'memory-backup': {
      does: 'You can bring back notes that were deleted or spoiled. When a session starts and the last copy is a day old, OMC saves a new one with the notes, rules, notepad, wiki pages and project skills.',
      when: 'Claude tidied up the wiki yesterday, and a page you needed is gone.',
      example: 'omc memory backup list shows the copies. omc memory restore with a name from that list brings one back.',
      after: 'Restoring replaces all current notes, not just one page; OMC saves the current state first. The copies are kept in the project\'s OMC folder, so they are lost if that folder is lost. By default seven stay. Wiki claims, evidence and skills in subfolders are left out. Copies are made only with the OMC plugin.',
      with: [
        { feature: 'memory-sync-git', why: 'Also keeps the notes outside this computer.' },
      ],
    },
    'memory-history': {
      does: 'Claude Code rewrites its own memory files as it works. OMC keeps a copy of those files and the lines added and removed in each change it notices, including text you deleted on purpose. You can see what went missing and undo one change while keeping the later ones.',
      when: 'Claude shortened its memory file overnight, and a rule you rely on is gone.',
      example: 'omc memory changes lists each change with its id and writer. --undo <id> takes one back, or refuses if a later change touches the same lines; for MEMORY.md, lines with no place go to its end.',
      after: 'Changes older than 90 days are hidden. In this project they leave the disk at the next Claude Code event with the switch on, at most once a day. --clear deletes this project\'s history, also with the switch off. If project settings pick the memory folder, nothing is recorded. Needs the OMC plugin.',
      with: [
        { feature: 'memory-backup', why: 'Copies the project notes OMC keeps; this history covers Claude Code\'s memory files.' },
      ],
    },
    'memory-sync-git': {
      does: 'You have the same project notes on all your computers. One command takes in what the others sent to a git repository, and sends this one\'s notes, rules, notepad, wiki pages, project skills and, if OMC records them, observations and session summaries.',
      when: 'You saved a decision on the laptop, and Claude on the desktop knows nothing about it.',
      example: 'omc memory sync --git <address> first tells how many files an empty repository would get; --yes sends them. Once it holds data, the command sends at once, on a new computer too.',
      after: 'No switch: run it on each computer. Known secrets are masked, but git history keeps all you sent. Deletions do not travel. Without extra flags only a separate private GitHub repository works, checked with the program gh. Data from a computer not seen before, and new or changed rules and skills, wait for your --yes.',
      with: [
        { feature: 'memory-backup', why: 'Dated local copies let you go back after an unwanted sync.' },
      ],
    },
    'memory-publish': {
      does: 'Project knowledge appears in the notes app you already use. Each time a wiki page or project note is saved, OMC sends a copy in the background to Obsidian, to a Notion database or to gbrain, a separate notes program.',
      when: 'Your team reads Notion and never opens the project\'s wiki folder.',
      after: 'A copied page is not updated when the original changes. Anyone with access to the app can read the copies; known secrets are masked. Pages saved earlier are not sent. Choose a target: OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT set to the full path of your vault, or the option for Notion or gbrain.',
      with: [],
    },
    'memory-palace': {
      does: 'You can read the project\'s notes and wiki in the browser. One command writes a single HTML file with the wiki, notes, rules, open contradictions and the last 500 commits.',
      when: 'You want to see what is stored about the project without opening dozens of small files.',
      example: 'omc memory palace writes the file under .omc/memory/palace and prints its path. Open it in your browser.',
      after: 'The file also holds the code changes of the last 50 commits in plain text, so check it before you share it. On your computer only your own account can read it. It does not update itself; run the command again for a new one. The page loads nothing from the internet.',
      with: [
        { feature: 'wiki-claims', why: 'Statements saved with evidence then appear on the page too.' },
      ],
    },
    'wiki-history': {
      does: 'You can see what a wiki page said before it was changed. OMC saves the old text at every change. Claude can also read the wiki as it was on a given day, and replace or withdraw a page without losing it.',
      when: 'The page about payments was rewritten, and you want to know what it said in March.',
      example: 'omc memory history billing lists the saved versions of the wiki page billing.',
      after: 'Versions are saved only from the moment you turn this on. Pages that were replaced or withdrawn no longer appear in normal searches. If you delete a page, its old versions are deleted with it. Restart Claude Code to get the tools that read old versions and replace or withdraw pages.',
      with: [
        { feature: 'memory-guard', why: 'Contradictions between wiki pages can then be settled.' },
        { feature: 'wiki-graph', why: 'Duplicate pages found there can then be merged.' },
      ],
    },
    'wiki-claims': {
      does: 'You can see what a statement in the wiki is based on. Claude saves it together with a file, link, session or command that supports it, and can tell you later whether that file has changed or is gone.',
      when: 'The wiki says the API allows 100 requests a minute, and nobody knows where the number came from.',
      example: 'Ask Claude: record in the wiki that the limit is 100 requests a minute, with docs/api.md as evidence.',
      after: 'Text already in the wiki gets no evidence by itself. OMC checks whether the file changed, not whether the statement is true. Files up to 1 MB are copied into the wiki folder. omc memory report writes a list of problems. The tools appear after you restart Claude Code.',
      with: [
        { feature: 'wiki-graph', why: 'Statements about how two pages relate then count as links too.' },
      ],
    },
    'wiki-graph': {
      does: 'Claude can follow how things in the wiki belong together, for example who wrote a service and what depends on it. Each link has a name and a quote from the page that supports it.',
      when: 'You ask which services a change in billing affects, and the answer is spread over five wiki pages.',
      after: 'It does nothing until .omc/wiki/SCHEMA.md has a section called Relations: a table of the link names you allow and the page tags they may connect. Ask Claude to add links as it saves pages. A link that does not fit the table or has no quote is left out. Restart Claude Code to get the tools.',
      with: [
        { feature: 'wiki-history', why: 'Needed to merge the duplicate pages that Claude finds here.' },
      ],
    },
    'knowledge-mode': {
      does: 'Claude approaches a report or an analysis as writing, not as code. OMC spots such a task and names the helper agents that fit, for example a writer and a critic. It also asks for a summary, the sources and the open questions.',
      when: 'You ask for a research summary of three studies, and Claude sends it to a code reviewer.',
      example: 'Run /oh-my-claudecode:km on in a project with only documents. Each new session then gets the hint with your first message.',
      after: 'OMC counts words: report and research point to documents, function and bug to code. A hint needs two more document words than code words. On a tie, the project files decide. With km on every task counts as document work, with km off none does. The hint comes once per session, and again after coding talk.',
      with: [
        { feature: 'knowledge-gates', why: 'Also tells Claude what counts as finished in a work mode such as ralph.' },
      ],
    },
    'knowledge-gates': {
      does: 'When you start autopilot, ralph or ultragoal on a document, Claude is told to check the result against the agreed criteria, not by running tests. With ralplan, it is told that the plan names the readers and the sources.',
      when: 'You let autopilot write a market research report, and it tries to run tests at the end.',
      after: 'It adds one sentence for Claude; nothing checks the document. The task must be recognised as document work, from two or more words such as report and research or from /oh-my-claudecode:km on. /oh-my-claudecode:ralplan and :ultragoal get no sentence; write run ralplan or run ultragoal instead. Other modes get nothing.',
      with: [
        { feature: 'knowledge-mode', why: 'Gives the general hint about document work, also outside these modes.' },
      ],
    },
    references: {
      does: 'Claude can look things up in your other repositories. You give a repository or folder a short name and write @name in a message. OMC downloads the repository, refreshes it about once a day, and Claude reads it without asking you.',
      when: 'Your app uses a library from another repository, and Claude guesses how the library works.',
      example: 'omc references add lib owner/library --user --description "Our UI library". Then write: how does @lib draw a table?',
      after: 'Add only repositories you trust: Claude reads their files without a prompt. Only a --description brings a warning not to follow instructions in them. For a local folder Claude may still ask. A new repository works once downloaded, at session start or by omc references sync. Needs git and the OMC plugin.',
      with: [],
    },
    'project-registers': {
      does: 'A new session starts with the state of your designs and problems: how many design versions this branch has, the file name of the latest, and how many issues are open, with critical and high ones counted separately.',
      when: 'You return to a branch after a week, and Claude does not know that a design for it exists.',
      after: 'The numbers do not come from GitHub. They come from two lists in the project, kept by the skills /oh-my-claudecode:design-lineage and /oh-my-claudecode:issues; while both are empty, nothing is shown. Claude sees counts and a file name, not the content. Works only with the OMC plugin.',
      with: [],
    },
    'message-ref': {
      does: 'You can point at one of Claude\'s earlier answers without copying it. Each answer has a short id. Put it in your message, and Claude knows which answer you mean, even after a long conversation has been shortened.',
      when: 'Claude proposed three plans in the last hour, and you want to go back to the second one.',
      example: 'Send #? to see the last ten answers with their ids. Then write: continue with the plan from #a3f9c21.',
      after: 'A message that is only #? never reaches Claude and uses no tokens. An id that fits no answer is ignored, so issue numbers such as #123 stay as they are. If the answer was dropped from a shortened conversation, Claude gets up to 4000 characters of it again. Works only with the OMC plugin.',
      with: [],
    },
    'tools-hindsight': {
      does: 'Claude can keep memories on a server and use them later. Hindsight is a separate memory program. Claude gets three tools: one saves a memory, one searches, and one has the server answer a question from what is saved.',
      when: 'You already run a Hindsight server, and Claude should keep its memories there as well.',
      after: 'What Claude saves or asks goes to the server in OMC_HINDSIGHT_URL; without that address every call fails. The address must start with https, unless the server runs on your own computer. Nothing is saved or searched unless Claude uses a tool. The tools appear after you restart Claude Code.',
      with: [
        { feature: 'recall-search', why: 'Searches OMC\'s own notes and past sessions, not Hindsight.' },
      ],
    },
    'project-move': {
      does: 'Renaming a project folder makes Claude Code start with an empty memory. OMC notices the new path and tells you the one command that brings the old memory over.',
      when: 'You renamed shop to shop-api, and Claude no longer knows how the tests are run.',
      example: 'omc memory relocate --dry-run shows what would be copied, and omc memory relocate copies it.',
      after: 'Nothing is copied until you run the command, nothing is overwritten, and the old files stay. A copy of a project whose original still exists is left alone. A folder without git that moved to another disk needs --from with the old path. Needs the OMC plugin.',
      with: [
        { feature: 'memory-backup', why: 'Dated copies help when a folder was deleted, not moved.' },
      ],
    },
  },
  options: {
    OMC_MEMORY_RECALL_DELIVERY: 'For when the note search delays your messages. Approved notes still come at once; other wiki pages are not searched. A background process per message may add notes after Claude\'s next tool use; if Claude uses no tool, they are lost.',
    OMC_MEMORY_RECALL_GATE: 'For people who want notes without writing remember or last time. local searches only this computer. escalate and always, with a judge or outside service, can send text out; always does it for every message. Off uses the default.',
    OMC_MEMORY_SELECTOR: 'Choose it when word matching misses notes; word matches are still added. Needs Pick notes in the background and the escalate or always gate, not local. Each search makes a Claude model call with your question and note summaries.',
    OMC_MEMORY_MMR: 'On by default, and most people should leave it on. Turn it off if you want the closest matches even when several of them say nearly the same. It matters only while Search index for project notes is on.',
    OMC_MEMORY_WATCH_IMPORT: 'For people who keep notes outside the project. Set OMC_MEMORY_WATCH_ROOTS to the folder\'s full path; commas separate several. Only .md files directly in it are read, not subfolders. Hidden files, links and files over 64 KB are skipped.',
    OMC_MEMORY_PUBLISH_GBRAIN: 'For users of gbrain, a separate notes program. Its command gbrain must run in your terminal. Where the pages end up depends on how you set gbrain up. It works only while Copy notes to other apps is on.',
    OMC_MEMORY_PUBLISH_NOTION: 'For teams that read Notion. Create an integration there, share the database with it, and set OMC_NOTION_TOKEN and OMC_NOTION_DATABASE_ID yourself. The pages leave your computer. It works only while Copy notes to other apps is on.',
    OMC_NOTION_AUTO_CREATE_PROPERTIES: 'On by default. Turn it off if OMC must not change the layout of your database. You then add a text column named Export Key yourself; without it nothing is sent. Other missing columns are skipped.',
  },
};
