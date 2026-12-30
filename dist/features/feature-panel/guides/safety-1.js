export const guide = {
    bundles: {
        'strict-security': {
            does: 'Limits what OMC itself can do: which files its tools open, whether research runs execute Python, whether it loads project skills or updates itself, and which outside servers and AI services it uses. You choose strict mode, which turns on all six limits, or single limits.',
            when: 'You open a repository from someone you do not know, or OMC must not start Codex, Gemini or similar services on the code of your company.',
            after: 'Nothing is picked for you. The limits cover OMC, also omc commands in your own terminal. They do not cover Claude Code\'s own tools, such as Read and Bash, or models from a provider profile. Strict mode is saved in settings.json, single limits in OMC\'s own config file. A change works after you restart Claude Code.',
            youNeed: 'Nothing else.',
        },
        'state-location': {
            does: 'OMC keeps its plans, notes and progress in a folder named .omc. This bundle keeps these files out of a workspace under /tmp, which the system may empty, and refuses to copy old session files through a linked folder. You can also keep all .omc folders in one place, or split one.',
            when: 'You work under /tmp in a workspace, a folder marked with a file .omc-workspace, or you want all OMC files in one place.',
            after: 'You may notice no change: on most Linux systems OMC avoids /tmp already, and linked folders matter only to one rarely used tool. Files already written are not moved. Off at first: Keep OMC state in one directory, which needs a folder from you, and Separate OMC files per repository, which splits notes shared on purpose.',
            youNeed: 'Nothing else.',
        },
        'command-guard': {
            does: 'Stops some commands before they start: broken ones, searches through the whole disk or your home folder, and changes to system devices. Others, such as cloud deletion, terraform destroy or opening a .env file, are only written to a log until you tell the rules to refuse.',
            when: 'Claude works with your real servers or cloud account, and you do not read every command before it runs.',
            after: 'Run omc tool-policy review to see how often the rules matched, then omc tool-policy mode enforce to make them refuse. The rules read the text of a command, so a script file that deletes something still runs. File changes by agents that should only read are only logged; Guard for read-only helper agents can refuse them.',
            youNeed: 'OMC installed as a Claude Code plugin, and bash for the check of broken commands.',
        },
    },
    features: {
        security: {
            does: 'One switch for all six limits. Most OMC file tools stay in the project, research runs execute no Python, project skills and silent updates are off, and OMC refuses remote tool servers and workers such as Codex. Models from a provider profile still work. Ralph loops end sooner.',
            when: 'You start Claude in a repository you do not trust yet and want every OMC limit on, without choosing them one by one.',
            example: 'Claude tries to start a Codex worker with omc team 1:codex. OMC refuses and says that the provider is blocked by security policy.',
            after: 'Codex and Gemini workers and picture and speech tools stop working. No single limit can be loosened while this is on. Ralph loops end after 200 rounds. Claude Code\'s Read, Bash and the tool servers you added to it are not limited. omc commands in your own terminal are. A change works after you restart Claude Code.',
            with: [
                { feature: 'security-disable-external-llm', why: 'This limit alone, if you only want to keep out other AI services.' },
            ],
        },
        'security-restrict-tool-paths': {
            does: 'OMC tools that search code or open a document, archive, database, picture or program refuse a path outside the project folder. A link inside the project that leads outside is refused as well.',
            when: 'Next to the project lie private papers or work for other clients that OMC tools should not open.',
            example: 'Claude asks the tool document_read for a contract in your Documents folder. The answer is "Path is outside the project root".',
            after: 'This is no wall around the project: Claude Code\'s own Read and Bash, the language server tools and Python code can still open other files. In a folder without git, the code structure search (ast_grep) refuses every path. Restart Claude Code after a change.',
            with: [
                { feature: 'tool-policies', why: 'Its rule against edits outside the project covers Write and Edit of Claude Code.' },
            ],
        },
        'security-python-sandbox': {
            does: 'Refuses research_exec, a tool that runs Python cells in a notebook with the same access to files and network as you have. Claude is told to use python_repl, where code cannot import modules or open files.',
            when: 'Claude should calculate something in Python, but that code must not reach your files or the network.',
            after: 'Data work with pandas and other modules stops, because python_repl imports nothing. Python that Claude starts in Bash is not limited. If research runs are off, which is normal, you will notice no difference. Restart Claude Code after a change.',
            with: [
                { feature: 'tools-research', why: 'Its Python cells are what this limit refuses.' },
            ],
        },
        'security-disable-project-skills': {
            does: 'Skills that come with a repository in .omc/skills or .agents/skills are left out. A skill is a file with instructions for Claude, so a stranger\'s repository could otherwise tell Claude what to do. Tool servers that project skills declare are not started either.',
            when: 'You clone a repository from the internet, and its instructions should not reach Claude through OMC.',
            after: 'If your team shares skills in .omc/skills, they stop working too. Claude Code loads .claude/skills by itself, so read that folder before you trust a repository. Skills in your own user folder still load. Restart Claude Code after a change.',
            with: [
                { feature: 'trust-project-skills', why: 'It has no effect while this limit is on.' },
            ],
        },
        'security-disable-auto-update': {
            does: 'Keeps OMC on its version until you run omc update yourself. Without this, an OMC installed without the plugin can download and install a new version in the background when a session starts.',
            when: 'You tested one version of OMC at work, and it must not change on any computer before you decide.',
            after: 'Corrections in new versions also wait until you update. Nothing changes when OMC runs as a Claude Code plugin, because the plugin does not use this update, or when you never turned silent updates on.',
            with: [
                { feature: 'auto-update-silent', why: 'This limit wins: no silent update runs even when that switch is on.' },
            ],
        },
        'security-disable-remote-mcp': {
            does: 'OMC refuses tool servers that are reached over the network. Such a server, called a remote MCP server, gives Claude extra tools and receives what Claude sends to it. The limit covers omc mcp add, calls to a web address with omc mcp, and servers that skills reach over http.',
            when: 'Your company does not want questions about its code to reach outside services such as Exa or Context7.',
            after: 'Servers that you added to Claude Code itself, in its settings or in .mcp.json, keep working, and so does OMC\'s web search. Exa and Context7 are removed only from sessions that OMC starts, with omc serve or ACP. Skill servers that run as a program on your computer still start. Restart Claude Code after a change.',
            with: [
                { feature: 'skill-mcp', why: 'Its servers that run as a program still work; those reached over http are refused.' },
            ],
        },
        'security-disable-external-llm': {
            does: 'OMC turns away most AI services other than Claude. Team workers and council seats such as Codex and Gemini are refused. So are omc ask, the tools that make pictures, video, music and speech or describe pictures, and memory services outside your computer, except Hindsight.',
            when: 'Your contract lets you send code to Anthropic but to no other AI company.',
            example: 'Run omc team 1:gemini. It stops with the error: External LLM provider "gemini" is blocked by security policy.',
            after: "Data can still leave: models from a provider profile, web search except with Perplexity, the Hindsight memory tools and Bash are not blocked. Speech tools are refused even with a voice program on your computer. Memory search by meaning and Jev, OMC's judging model, may use only a local address.",
            with: [
                { feature: 'council', why: 'A council then starts only when every seat is Claude.' },
            ],
        },
        'state-tmp-roots-sensitive': {
            does: 'OMC no longer keeps plans and notes in a workspace under /tmp, a folder that the system may empty. A workspace is a folder that you marked with a file named .omc-workspace. The files go to .omc in your home folder, or in the git repository if you work in one.',
            when: 'On a Mac you try an idea in a marked folder under /tmp, and the plans must still be there after a restart.',
            after: 'It changes nothing on most Linux systems, where /tmp is the normal temp folder and OMC avoids it already. It matters on a Mac or when TMPDIR names another folder. Git repositories under /tmp still keep .omc inside. Without the plugin, OMC hooks ignore this switch and still write under /tmp.',
            with: [
                { feature: 'state-dir', why: 'Puts the files of all projects, also those under /tmp, in a folder you choose.' },
            ],
        },
        'state-migrate-refuse-symlink-ancestors': {
            does: 'The tool state_migrate_non_git copies the old OMC files of one session into the folder that OMC uses now. With this on, it refuses when a folder on the way there is a symbolic link, so the files cannot land in a place you did not expect.',
            when: 'A folder in your home is a link to another disk, and old session files should not be copied through it.',
            after: 'If nobody calls this tool, you will notice no difference. Only folders between your home folder and the target are checked, so a target elsewhere on the disk is not. Some links are refused without this switch too, for example when .omc itself is one. Normal reading and writing of OMC files does not change.',
            with: [
                { feature: 'state-dir', why: 'The check matters most when you put OMC\'s files behind a link with this setting.' },
            ],
        },
        'state-dir': {
            does: 'Plans, notes and progress of every project go to one folder that you choose, with a subfolder for each project. Normally they lie in .omc inside the project and disappear when you delete that copy of it.',
            when: 'You make a separate working copy (git worktree) for each task, delete it afterwards, and want to keep its plans and notes.',
            example: 'Write "OMC_STATE_DIR": "/home/you/omc-state" in the env block of settings.json and restart Claude Code. New plans appear in that folder.',
            after: 'Copy the files from the old .omc folders first; OMC no longer sees them. omc in your own terminal does not read this value from settings.json: set it in the shell too, or it goes on using .omc. Worktrees of one repository share a subfolder, and so do clones with the same folder name and remote address.',
            with: [
                { feature: 'disable-multirepo', why: 'Gives each repository of a marked workspace its own subfolder here.' },
            ],
        },
        'disable-multirepo': {
            does: 'Every git repository uses its own .omc folder. Without this, a file named .omc-workspace in a parent folder makes all repositories below it share one set of plans, notes and progress.',
            when: 'An old .omc-workspace file was left in a parent folder, and plans from one project show up in another.',
            after: 'Plans and notes in the shared .omc folder are not moved, so OMC no longer sees them. Folders without git use .omc in your home folder. If you have no .omc-workspace file, nothing changes.',
            with: [
                { feature: 'state-dir', why: 'If set, it still decides the place, and each repository gets its own subfolder there.' },
            ],
        },
        'tool-policies': {
            does: 'Before Claude runs a shell command or edits a file, OMC compares the call with the rules you enabled, for example no sudo. A match is refused, asked about or only logged. Thirteen ready rules come with OMC, and you can add your own files or packs of rules.',
            when: 'Claude may run commands without asking you each time, but a few commands must never run.',
            example: 'omc tool-policy test --tool Bash --command "sudo ls" --expect deny shows what your rules decide. The command itself does not run.',
            after: 'With one shell rule set to refuse, OMC also refuses commands it cannot read. Enabled rules work even if you never touch this switch; off stops them all. In auto mode, rules about deletion ask instead of refusing. PowerShell, Monitor and sandbox commands are not checked. OMC must be installed as a Claude Code plugin.',
            with: [
                { feature: 'guard-set', why: 'Adds five of the ready rules at once; they only log at first.' },
            ],
        },
        'guard-set': {
            does: 'Adds five ready rules in one step. They watch for kubectl delete, terraform destroy, delete commands of the aws, gcloud and az clouds, text piped straight into a shell or a language such as Python, and calls that name a .env file. At first they only write a log.',
            when: 'You want protection from costly mistakes, but first want to see whether the rules would get in the way of your work.',
            example: 'After a few days, omc tool-policy review shows how often each rule matched. Then omc tool-policy mode enforce makes them refuse.',
            after: 'Nothing new is refused until you run omc tool-policy mode enforce, or omc tool-policy enable <rule> for one rule in the current project. After enable, this cannot be switched off in that project until you disable the rule there. The rules watch all your projects. OMC must be installed as a Claude Code plugin.',
            with: [
                { feature: 'tool-policies', why: 'Must not be turned off, or none of these rules is checked.' },
            ],
        },
        'shell-checks': {
            does: 'Catches a Bash command that cannot work, such as one with a missing quote, before it starts. It also refuses commands and edits that delete or overwrite something under /dev, the folder of system devices. A deleted /dev/null can break the whole computer.',
            when: 'You use Windows, and long commands from Claude lose their end or fail with a strange message.',
            example: 'Claude runs echo "done and forgets the closing quote. OMC refuses the command and shows the error, so Claude can correct it.',
            after: 'On Windows, commands over about 7,200 characters are refused because Git Bash would cut them, and syntax is checked only above 200 characters. On a Mac the syntax check needs bash from Homebrew. PowerShell commands get only warnings. Sending output to /dev/null is fine. OMC must be installed as a Claude Code plugin.',
            with: [],
        },
        'root-search-guard': {
            does: 'Claude cannot start a search through every file on the disk or in your home folder. OMC refuses it and tells Claude to search the project or a smaller folder instead.',
            when: 'Claude looks for one lost file with find / and the session hangs while the whole disk is read.',
            example: 'find / -name config.json is refused. find ~/projects -name config.json runs.',
            after: 'If you start Claude in your home folder, a search without a folder name is refused too. If you ask for such a search, Claude can run it once with OMC_ALLOW_ROOT_SEARCH=1 in front. Searches at most three levels deep pass. Searches inside script files are not noticed. OMC must be installed as a Claude Code plugin.',
            with: [],
        },
        'cli-redirection-guard': {
            does: 'Closes a gap in ultragoal, a mode in which Claude works through a list of goals. While Claude Code\'s /goal does not match that list, OMC refuses all tools except a few, such as the command omc cancel. With this on, such a command is refused too when it uses > or < with a file.',
            when: 'An ultragoal run goes on for hours without you, and a redirected omc command must not overwrite your files while its goal is missing.',
            example: 'omc cancel > notes.txt is refused, because it could overwrite a file. omc cancel alone still works.',
            after: 'Harmless forms such as omc cancel 2>/dev/null are refused as well, so Claude has to repeat the command without that part. Nothing changes outside an ultragoal run or while the goal matches. The signs > and < inside quotes do not count. OMC must be installed as a Claude Code plugin.',
            with: [
                { feature: 'ultragoal-ask-guard', why: 'A blocker recorded with > or < then no longer allows Claude to ask you a question.' },
            ],
        },
        'role-bash-guard': {
            does: 'Checks what helper agents that should only read, such as the code reviewer and the architect, do in the shell and with files. The log mode writes down what would be refused. In the refuse mode they can run only listed reading commands and cannot edit files.',
            when: 'You ask for a code review, and the reviewing agent should report problems and not repair them itself.',
            example: 'In the refuse mode the code reviewer tries git commit. OMC refuses it with the reason "git commit is not read-only".',
            after: 'The refuse mode also stops harmless commands, such as loops. The verifier and the scientist may still run scripts that write files, so this is not a sandbox. PowerShell commands are only logged. Your main session is not checked. The log mode is on by default. OMC must be installed as a Claude Code plugin.',
            with: [
                { feature: 'team-read-guard', why: 'Guards read-only Claude workers of omc team, whatever is set here.' },
            ],
        },
    },
    options: {
        OMC_TOOL_POLICY_NO_DOWNLOAD: 'A pack is a set of ready rules. With this on, download it yourself, look into it and add it from disk with omc tool-policy add. It also covers omc commands you type in your own terminal.',
        'policy:block-sudo': 'Turn it on where Claude should not use sudo. It is found also behind env or timeout and inside bash -c, but su, doas and sudo inside a script file pass. If an installation needs it, you run that command yourself.',
        'policy:block-rm-rf': 'For anyone who could lose files to a wrong path. Only node_modules, dist, build, .next, __pycache__, coverage and .turbo directly in the current folder may be deleted. rm without -r still works, and so does deleting from a script file.',
        'policy:block-sql-destructive': 'Choose it when Claude can reach a database with real data. It reads only SQL written in the command itself. SQL in a file, sent through docker exec or run by your own program is not checked.',
        'policy:block-curl-pipe-sh': 'Protects you from install scripts that run unread. It is wider than downloads: echo x | python3 is refused too. Claude can save the script to a file, read it and then run it. The plain form cat file | python3 is allowed.',
        'policy:block-var-exec': 'For people who want to see which program runs. It gets in the way if Claude often writes commands such as $PYTHON test.py, because these are refused too. Variables after the program name are fine.',
        'policy:block-chmod-777': 'Useful on shared computers and servers, where another account could change such a file. Settings that give others no right to write, such as 755 or u+w, still pass.',
        'policy:infra-kubectl-delete': 'For people whose Claude can reach a Kubernetes cluster, computers that run applications together. Turned on here, the rule refuses at once; the standard guard rules only log at first. Other programs, such as helm, are not checked.',
        'policy:infra-terraform-destroy': 'For projects that create servers with Terraform. Every -destroy option is refused, also terraform plan -destroy, which only shows what would be removed. A plain terraform apply still runs, and it can delete things too.',
        'policy:infra-docker-destroy': 'Turn it on if containers on this computer hold data you need. Forced rm of volumes, images and networks and docker compose rm -f are refused too. docker rmi -f, docker volume prune and docker compose down still run.',
        'policy:infra-cloud-delete': 'For people whose Claude is signed in to a cloud account. It looks for the words delete, delete-..., rm and terminate-instances. Commands with other words pass, for example aws s3 rb, which removes a whole storage bucket.',
        'policy:protect-env-files': 'Choose it when real keys lie in .env. Files such as .env.example stay open. The protection has gaps: cat .env* in the shell or a text search through a whole folder can still show the content.',
        'policy:block-outside-project': 'For people who let Claude work alone and want its edits to stay in one project. It checks Write, Edit, MultiEdit and NotebookEdit. Refused are also links that lead outside, and Claude\'s plan and memory files in ~/.claude.',
        'policy:warn-package-manager': 'For projects that install packages with pnpm instead of npm. OMC knows them by the file pnpm-lock.yaml in the project folder. It is only advice: the npm command is not refused and still runs.',
    },
};
