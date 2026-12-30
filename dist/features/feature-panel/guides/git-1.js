export const guide = {
    bundles: {
        'pr-review': {
            does: 'What Claude finds in a code review no longer stays only in the chat. It is saved as a list with severity, file and line, and OMC derives a verdict from it. When a change is very large, the review skill also asks whether to split the work.',
            when: 'You let Claude review your branches and want to come back to the findings after the chat is gone.',
            after: 'By default nothing is posted on GitHub. A new review in the same session replaces the saved one. Splitting a large review uses more tokens and happens only if you agree. Posting reviews and numbering repeated ones are separate choices, both off at first.',
            youNeed: 'A restart of Claude Code after you turn it on. To post reviews, also the GitHub program gh, signed in.',
        },
        'foreign-pr-check': {
            does: 'Code from people you do not know is checked before you trust it. The verify-pr skill runs a pull request in a container and reports whether it works. Review sessions opened by the project-session-manager skill can only read it until you approve the exact commit.',
            when: 'Your project is public, and people you have never met send you changes.',
            after: 'Nothing starts by itself; you call the two skills. Reviews of pull requests from forks stay read-only until you approve the commit. Code in the container can still reach the internet and your local network. A report stays on your computer unless you ask to publish it.',
            youNeed: 'The GitHub program gh, signed in. For tests also Docker or Podman, for review sessions also jq and tmux.',
        },
        'pr-care': {
            does: 'Claude hears about comments, failed checks and conflicts on pull requests you choose to watch, and can react while you do something else. You can also link a session to its pull request to find it later, and get suggestions for a reviewer.',
            when: 'You have a few open pull requests and keep going back to GitHub to see which one needs attention.',
            after: 'Nothing is watched until you run omc pr-watch add for a pull request. Each wake-up uses tokens. By default only a review request you agreed to is written to GitHub. The add-ons that set labels, upload files, check pushes or message reviewers are off at first.',
            youNeed: 'The GitHub program gh, signed in, and OMC installed as a Claude Code plugin.',
        },
        'github-tools': {
            does: 'Claude can open the issues and pull requests of your project, so you do not have to paste them. You pick where the project lives: the GitHub tools only read, the GitLab tools also write. A draft GitHub issue can be compared with existing ones.',
            when: 'You tell Claude to fix issue 12 and do not want to copy its text and comments into the chat.',
            after: 'With GitLab, Claude can change merge requests and push to their branches. The GitHub reading tool is due to be removed in the next major version; Claude can use the program gh instead. Writing to GitHub as a bot and answering mentions there are off at first.',
            youNeed: 'The program gh for GitHub or glab for GitLab, signed in, and a restart of Claude Code.',
        },
        'merge-conflicts': {
            does: 'A git merge that stops with conflicts becomes a list Claude can work through. Claude sees how many places need a decision and where they are, and replaces each one without touching the rest of the file.',
            when: 'You merge a branch that is months old, and git reports conflicts in several files.',
            after: 'Claude chooses between the versions, so tell it if you want to decide yourself. The files are changed, but the merge is not finished: adding them and committing remain. Nothing is sent anywhere.',
            youNeed: 'A restart of Claude Code after you turn it on. The notes about conflicts also need OMC installed as a plugin.',
        },
        'publish-web': {
            does: 'You can share your work as a link. You pick what may go online: a conversation, shown as one page, or a folder, such as a small website Claude built. A conversation is first saved as a preview for you to read.',
            when: 'You want to show a result to someone who has neither Claude Code nor access to your project.',
            after: 'Everything published is public, and copies others made stay after you delete it. Turning this on publishes nothing yet. After that, Claude can publish either one without a question from OMC. Publishing a conversation replaces the whole site of the Cloudflare project you use for it.',
            youNeed: 'For a conversation, a Cloudflare account with a Pages project. For a folder, an account at Cloudflare, Vercel or an S3 storage. Set their access keys first.',
        },
    },
    features: {
        'tools-review': {
            does: 'The problems Claude finds in a code review are saved as a list, each with its severity and file. From the list OMC works out a verdict: approve, comment or request changes. You can print it later with omc review show.',
            when: 'A review in the chat was long, and a day later you want to see which findings were serious and where they were.',
            example: 'Run /oh-my-claudecode:review on your branch. Later, omc review show <session id> prints the verdict and each finding.',
            after: 'Nothing is sent to GitHub. Each session keeps one list, so a new review in the same session replaces the old one. The list is a file in .omc/reviews in your project. Claude gets the tool for this, report_findings, after you restart Claude Code.',
            with: [
                { feature: 'enable-review-submit', why: 'It can post the saved review on the pull request.' },
                { feature: 'review-rounds', why: 'It numbers the saved reviews of one pull request and finds what is new in each.' },
            ],
        },
        'review-suggest-units': {
            does: 'When a change has 30 or more files, or 1500 or more changed lines, the review skill asks whether to split it into parts, at most six. Each part is then read twice: once for errors and once for design. The question says how many extra passes that means.',
            when: 'A pull request touches forty files, and one pass would only skim most of them.',
            after: 'If you agree, the extra passes use more tokens. If you decline, the review runs as usual. Lock files, generated files and copied libraries do not count towards the limits. omc review plan gives the same advice in a terminal and changes nothing.',
            with: [],
        },
        'review-rounds': {
            does: 'After several reviews of one pull request, small remarks are no longer published. OMC numbers the reviews and counts what is new. When the number of new remarks fails to drop two reviews in a row, and always from the sixth review, only critical and high findings are published.',
            when: 'You fix every remark on a pull request, and each new review comes back with another handful of small ones.',
            after: 'Some serious findings are held back too: those saying that new code refuses too much. You still see the held back list, and such a review is never an approval. A review must have a pull request number and name the commit it read. The option --severity-floor suggestion of omc review rounds record holds nothing back.',
            with: [
                { feature: 'tools-review', why: 'It saves the reviews that are counted here; without it there is nothing to count.' },
                { feature: 'enable-review-submit', why: 'It posts the written report as it is, also when findings were held back here.' },
            ],
        },
        'enable-review-submit': {
            does: 'The review Claude saved appears on the pull request as a comment, an approval or a request for changes. It is posted from the account that gh, the GitHub command line program, is signed in to. A later one can also withdraw requests for changes that this command posted.',
            when: "You reviewed a teammate's pull request with Claude and want the result on GitHub without copying it by hand.",
            example: 'omc review submit 12 --repo owner/name --artifact <review id> --plan plan.json --dry-run shows what would be posted and posts nothing.',
            after: 'Others see the review at once, and Claude can run the command too. First attach a written report with omc review save-artifact and make a plan with omc review plan. It refuses if the pull request got new commits after the review. Older requests stay while a comment thread of yours is open.',
            with: [
                { feature: 'tools-review', why: 'It saves the review that is posted here; without it there is nothing to post.' },
            ],
        },
        'enable-verify-pr': {
            does: 'You get a report on whether a pull request does what it claims. Claude runs its code and the code it started from, normally in a container (a closed-off environment on your computer), and compares the results. The verdict is merge-ready, findings, blocked or inconclusive.',
            when: 'Someone you do not know offers a fix, and reading the code is not enough to tell whether it works.',
            example: '/oh-my-claudecode:verify-pr 12 --repo owner/name --execution container tests pull request 12 and keeps the report on your computer.',
            after: 'A container is not a full barrier: the code in it can reach the internet and your local network. The modes vm and host run the code directly on your computer and need an explicit approval. You need gh, signed in, and Docker or Podman. Only --publish posts the report as a comment. Nothing is merged.',
            with: [],
        },
        'psm-pr-consent': {
            does: "Code from a stranger's pull request does not run on your computer during a review until you say so. In such a session Claude can only read and search files; it has no shell. To allow more, you type an approval for that one commit in your own terminal.",
            when: 'A contributor you have never met sent a pull request, and you want Claude to look at it before anything from it runs.',
            example: 'The review prints a line with psm.sh approve and the commit ID. You type it in a terminal, answer y and start the review again.',
            after: "A new commit needs a new approval. The read-only rule covers every pull request from a fork, even a colleague's, and any that OMC's own check flags. It works only in project-session-manager sessions, with gh and jq. Only the Claude it starts itself, in tmux, is limited. A model with a shell could fake the approval.",
            with: [],
        },
        'pr-watch': {
            does: 'Claude starts working again by itself when something happens on a pull request you chose: a new comment or review, a failed check, a merge conflict, new commits, or a merge. A small program in the background asks GitHub once a minute.',
            when: 'You opened a pull request and keep refreshing the page to see whether a check failed or someone replied.',
            example: 'omc pr-watch add 12 starts watching pull request 12 of this project. omc pr-watch rm 12 stops it.',
            after: 'Each wake-up uses tokens, at most one a minute. Passing checks and an approval without text wake nothing. An idle session waits up to 55 minutes; later news arrives with your next message. The watcher runs until omc pr-watch daemon stop. It needs gh, signed in, and OMC installed as a Claude Code plugin.',
            with: [],
        },
        'session-pr': {
            does: 'You can get from a pull request back to the conversation in which it was made. The command omc pr bind notes the pull request in the current session, and a search can then be limited to the sessions linked to it.',
            when: 'Someone asks why an old pull request was done that way, and you no longer know which session it came from.',
            example: 'omc pr bind 12 links this session. Weeks later, omc session search "login" --pr 12 searches only the sessions linked to number 12.',
            after: 'Links do not appear by themselves: you or Claude must run omc pr bind in each session, and older sessions stay unlinked. Run it inside Claude Code; from a plain terminal add --session <id>. The pull request is looked up on GitHub, so gh must be signed in. The note stays in the .omc folder of the project.',
            with: [],
        },
        'pr-reviewers': {
            does: 'You get a ranked list of people who could review your change, with the reasons for each. OMC reads the CODEOWNERS file, which names who is responsible for which files, and the git history. After your yes it asks one of them on GitHub.',
            when: 'Your pull request is ready in a large project, and you do not know whom to ask for a review.',
            example: '/oh-my-claudecode:pr-reviewers https://github.com/owner/name/pull/12 shows the candidates and waits for your answer.',
            after: 'If GitHub does not allow the request, that person is mentioned in a comment instead. Git history counts only for people listed in a file you supply, which matches commit e-mails to GitHub names. Teams are not ranked. You must be on the branch of the pull request, with gh signed in.',
            with: [
                { feature: 'review-notify', why: 'It can also mention the chosen reviewer in a Lark or Feishu chat.' },
            ],
        },
        fleet: {
            does: 'A pull request that Claude cannot fix ends up with a person. OMC records each attempt, and after three failures in a row, or eight attempts in total, the pull request gets the label omc:needs-human and a comment asking someone to look.',
            when: 'Claude repairs failing checks on several pull requests while you do other things, and you want to know which ones need you.',
            after: 'Everyone on GitHub sees the labels and comments. The first attempt already adds the label omc:takeover, so your gh account must be allowed to edit labels. Attempts are recorded by OMC skills such as fix-ci, not by a background program. omc fleet rearm clears the label so that Claude may try again.',
            with: [],
        },
        'pr-evidence-upload': {
            does: 'Screenshots and logs can be shown in a pull request without adding them to the project. Claude uploads them as GitHub attachments, as the website does when you drop a file into a comment, and puts the links in the description.',
            when: 'You changed how a page looks, and the reviewer should see a picture of the result.',
            after: 'Not yet tried against the real GitHub, so check the first link. You must save the login cookie of your browser in a private file and name it in OMC_GH_WEB_COOKIE_FILE; whoever reads that file can act as you on GitHub. Known secrets are removed from logs. Pictures are not checked, Claude only looks at them first.',
            with: [],
        },
        'delivery-check': {
            does: 'Claude cannot push, or merge a pull request, until a script you wrote agrees. OMC runs the script before each git push and gh pr merge. When it says no, Claude sees your reason and can fix the problem.',
            when: 'Your team has a rule that must hold before every push, and you do not want to rely on Claude remembering it.',
            example: 'Your script prints {"verdict":"refused","reason":"no changelog entry"}. The push does not happen, and Claude reads the reason.',
            after: "If the script is missing, fails or takes over 5 minutes, the push or merge is refused. Set OMC_DELIVERY_CHECK_COMMAND to the full path of an executable outside the project that only you can write. Your own commands and OMC's GitHub and GitLab tools are not checked. OMC must be installed as a Claude Code plugin.",
            with: [
                { feature: 'git-guardrails', why: 'It already refuses every git push from Claude, so only merges depend on your script.' },
            ],
        },
        'review-notify': {
            does: 'The person asked for a review on GitHub is also mentioned in the team chat Lark, called Feishu in China. The message holds the link and a short summary. OMC sends it only if the request on GitHub went through.',
            when: 'Your team answers in Lark or Feishu within minutes but often overlooks e-mails from GitHub.',
            after: "You or Claude must run omc review-notify send with the request's result and a summary; without a summary nothing is sent. First write review-notify.json (mode 0600): chat, who is who, allowed hours. Outside them a message waits for omc review-notify drain. It needs a Lark or Feishu app's id and secret. Not on Windows.",
            with: [
                { feature: 'pr-reviewers', why: 'It makes the review request whose result this command needs.' },
            ],
        },
        'tools-github': {
            does: 'Claude reads an issue, a pull request or its changes with one tool, and OMC keeps a copy on your computer. A second look within five minutes uses the copy. The text is marked as coming from outside, so that Claude takes it as information, not as orders.',
            when: 'During one task Claude goes back to the same long issue several times and loads it again each time.',
            after: 'The tool, github_view, is due to be removed in the next major version; Claude can read the same with gh, the GitHub command line program. It needs gh too, signed in. It only reads. After five minutes Claude may still get the old copy once, while a new one loads. It appears after you restart Claude Code.',
            with: [
                { feature: 'tools-github-write', why: 'It adds writing; a tool from here shows which GitHub account it writes as.' },
            ],
        },
        'tools-gitlab': {
            does: "Claude can work with a project on GitLab: read issues, merge requests and job logs, wait for a pipeline and answer in discussions. It can also create and update merge requests, retry jobs and push to a merge request's branch.",
            when: 'Your code is on GitLab, and you want Claude to find out why a pipeline failed and repair it.',
            example: 'Ask Claude: why did the pipeline of merge request 7 fail? It reads the log of the failed job and explains the error.',
            after: 'Reading and writing come together; there is no choice of reading only. What Claude writes appears under your GitLab account. The program glab must be installed and signed in. Pushes never overwrite the work of others. Job logs are kept in the .omc folder. The tools appear after you restart Claude Code.',
            with: [],
        },
        tracker: {
            does: 'Your draft issue is compared with the issues already in the GitHub project. The answer is one of: duplicate, a fix is already on the way, related, or nothing similar. A second command lists the commits that most likely caused a problem.',
            when: 'You found a bug in a project with hundreds of issues and do not want to report it a second time.',
            example: 'omc tracker dupcheck --title "Upload fails" --body-file draft.md prints the verdict and the similar issues.',
            after: 'It posts nothing. The skill issue-create runs the check by itself while this is on. Before you run omc tracker calibrate, even a real duplicate is usually called only related. The answer unknown means that the check failed. It works with GitHub only and needs gh, signed in.',
            with: [],
        },
        connectors: {
            does: 'You can follow what happens in public GitHub projects without opening the website. The omc connectors commands show the state of an issue, new replies since the last look, and projects that match a search. Projects found are saved as notes for a daily summary.',
            when: "You follow a topic across other people's projects and want one short overview instead of many open tabs.",
            example: 'omc connectors source-map --query "terminal ui" saves matching projects; omc connectors brief then prints the summary of the day.',
            after: 'Nothing is posted, and nothing runs on a schedule. The requests use your gh sign-in, but private projects are refused. Other sources, such as social networks, are only listed: reading them takes the separate Agent-Reach program. Notes stay in the .omc folder of the project.',
            with: [],
        },
        'tools-github-write': {
            does: 'What Claude writes on GitHub appears under an account you name, for example a bot, so people can tell it from your own words. Claude can open issues, comment, edit, ask for reviews, and merge or close pull requests.',
            when: 'Claude looks after the issues of your project, and colleagues should see which comments came from it.',
            after: 'Claude can merge and close too, and OMC does not ask you first. It writes only to the project you are working in. Name the account under githubIdentity in ~/.claude/.omc-config.json and set its token in OMC_GITHUB_BOT_TOKEN or sign it in with gh; without that every write is refused. It needs gh.',
            with: [
                { feature: 'tools-github', why: 'Its status tool shows which account Claude would write as.' },
            ],
        },
        'channel-github': {
            does: 'People can ask Claude a question on GitHub itself. When someone on your list mentions the bot, assigns something to it or asks it for a review, Claude runs once in the background and its answer appears as a comment.',
            when: 'Colleagues without Claude Code want to ask about the code directly in an issue.',
            example: 'omc channels github --bot my-bot --allow alice answers requests from alice until you stop the command.',
            after: 'Each request is a Claude run that uses your tokens. By default Claude can only read files, but it may quote them in the comment, so start the command in the project folder, not in your home folder. It answers only while the command runs. gh must be signed in as the bot. Without --allow nobody gets an answer.',
            with: [],
        },
        'tools-conflict': {
            does: 'Claude settles merge conflicts one place at a time and leaves the rest of the file alone. A conflict is a spot where two branches changed the same lines. For each one Claude keeps one version, the other or both, or writes new text.',
            when: 'A merge stopped with conflicts in a long file, and you are afraid of losing a change from one side.',
            after: 'Claude picks the version itself, so say so if you want to decide. If a place changed since Claude listed it, the edit is refused. The merge is not finished by this: git add and the commit remain. Only files inside the project are changed. The two tools appear after you restart Claude Code.',
            with: [
                { feature: 'conflict-hint', why: 'It tells Claude about the conflicts as soon as it opens such a file.' },
            ],
        },
        'conflict-hint': {
            does: "Leftover conflicts do not go unnoticed. When Claude opens a file that still has git's conflict marks, it gets one line with their number and line ranges, and a pointer to the tools or the skill that settle them.",
            when: 'After a merge one file still holds two versions of the same code, and Claude is about to build on it.',
            after: 'Claude is only told; the file does not change. The line appears when Claude reads a file from its beginning and the file is at most 2 MB. It gives the place of the first ten conflicts and counts the rest. OMC must be installed as a Claude Code plugin.',
            with: [
                { feature: 'tools-conflict', why: 'The line then names the two tools that settle the conflicts.' },
            ],
        },
        publish: {
            does: 'You can share a whole conversation with Claude as a link. omc publish makes one web page from the messages for Cloudflare Pages, a service that hosts websites. At first it only saves a preview on your computer and sends nothing.',
            when: 'A colleague asks how you solved something, and the conversation explains it better than a summary.',
            example: 'omc publish <session id> saves a preview. Read it, then run omc publish <session id> --yes to put the page online.',
            after: 'The page is public and replaces everything on that Cloudflare project, so use a separate one. Known forms of secrets are hidden; other private text is not. Claude can add --yes itself if it may run commands. You need a Cloudflare account id, an API token and the name of a Pages project.',
            with: [
                { feature: 'tools-artifact', why: 'Its delete tool is the way to take a published conversation down.' },
            ],
        },
        'tools-artifact': {
            does: 'Claude can put a finished page or a small website online and give you the link. It uploads the folder to a service where you have an account: S3 storage, Vercel or Cloudflare. It can also list what this project has published and delete it.',
            when: 'Claude built a report page, and you want to open it on your phone or send it to a client.',
            after: 'Anyone with the link can open the files, and OMC does not ask you first. With an artifact.json Claude can also deploy server code, storage and cron jobs on Vercel or Cloudflare. It refuses .env files, keys and token-like text; other private files go through. Set the access keys first, then restart Claude Code.',
            with: [
                { feature: 'publish', why: 'A published conversation can be deleted with the tools from here.' },
            ],
        },
        'teleport-symlink-node-modules': {
            does: 'A new working copy (worktree) made with omc teleport is ready sooner. OMC links its node_modules folder, where JavaScript packages are installed, to the one your project already has, so nothing is downloaded again.',
            when: 'You open a separate copy of the project for one issue, and a full package install would take minutes.',
            after: 'This is on by default. Both copies share one folder, so adding or removing a package in one also changes the other. The link is made only if package.json is the same in both. If it differs, or your project has no node_modules, a full install runs. Turn it off to always install separately.',
            with: [],
        },
        'integration-branch': {
            does: 'You can try several unfinished branches together. You name a base and the branches to add, and OMC merges them in that order into one extra branch. Later it tells you whether any of them has changed since.',
            when: 'Three features wait in separate pull requests, and you want to know whether they work together before any is merged.',
            example: 'After omc integration-branch configure, omc integration-branch sync tries the merge; with --execute it also updates the combined branch.',
            after: 'Nothing is pushed, and the branches you add stay as they are. If one of them causes a conflict, the combined branch does not move and you solve the conflict yourself. Git must ignore the .omc folder, where the plan is kept.',
            with: [],
        },
    },
    options: {
        OMC_PR_REVIEWERS_DEEP_HISTORY: 'Lets long experience with the changed area weigh more: up to 50 commits per person count, not 10. Turn it on in an old project where many people pass 10. It works only with your file that matches commit e-mails to GitHub names.',
        OMC_PUBLISH_CREATE_PROJECT: 'Without it, omc publish stops when the Cloudflare project you named does not exist. Turn it on for the first publish if OMC should create the project. A mistyped name then creates a new project in your account.',
    },
};
