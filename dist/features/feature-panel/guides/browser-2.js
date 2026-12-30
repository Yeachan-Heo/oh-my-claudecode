export const guide = {
    bundles: {
        'desktop-control': {
            does: 'Claude can read the windows of programs on your desktop and click and type in them. You pick the way: with pictures of the screen, through a separate driver program, or, on Linux, through the text that programs give to screen readers.',
            when: 'The work is in a program that has no commands and no web page, such as an old accounting program.',
            after: 'Claude acts on your real desktop, and what it reads goes into the conversation. Neither way asks before a click. The screen way blocks only launching terminals and password managers, not using open ones. Turning it off ends that block but keeps the driver: remove it by hand. Restart Claude Code after changes.',
            youNeed: 'For the screen: the program qwen-cua-driver, installed by you. For Linux windows: python3-gi, gir1.2-atspi-2.0 and xdotool. On Linux both ways need X11.',
        },
        'web-search': {
            does: 'Claude can search the web through a search service where you have an account, or through your own search server. Claude Code has a web search too; this one works beside it. Reading posts on X, formerly Twitter, can be added.',
            when: 'You ask about a library released last month, and the search built into Claude Code is not available to you.',
            after: 'Nothing can be searched until a key or address is set. Several keys mean several services: if the first fails, your words go to the next. The same search within 15 minutes is answered from memory and costs nothing more. Search on X stays off until you turn it on, because it needs its own key.',
            youNeed: 'A key in BRAVE_API_KEY, PERPLEXITY_API_KEY, OPENROUTER_API_KEY, EXA_API_KEY or TAVILY_API_KEY, or the address of a SearXNG server in SEARXNG_BASE_URL. Then restart Claude Code.',
        },
        'mcp-servers': {
            does: 'You can search a public list of MCP servers, the programs that give Claude extra tools, and add one from the terminal. Claude is also told at session start when a server that you listed as required is not connected.',
            when: 'You use several servers and notice only in the middle of a task that one of them is not running.',
            after: 'The search works even with this bundle off. The warning normally says nothing until you list your servers under mcp.required in ~/.claude/.omc-config.json, and it shows the last check, not the current moment. Starting servers on request and calling them from the terminal stay off until you turn them on.',
            youNeed: 'For the warning: OMC as a Claude Code plugin and a project in git. For servers from the list: npx, which comes with Node.js.',
        },
        'special-files': {
            does: 'Claude can look into SQLite databases and into zip and tar archives without unpacking them. It also gets tools that pick values out of JSON files, change one value in a settings file and edit text saved in an old encoding.',
            when: 'A customer sends a database file, a zip with logs and a text file whose accented letters look broken.',
            after: 'Two of the tools change files: the one for settings and the one for old encodings. The others only read. What Claude reads goes into the conversation, and most of the tools also open files outside the project. Old Word, Excel and PowerPoint files stay closed until you turn on Old Office files (.doc, .xls, .ppt).',
            youNeed: 'A restart of Claude Code after you turn it on. Old Office files also need LibreOffice.',
        },
    },
    features: {
        computer: {
            does: 'Claude takes pictures of your screen, which go into the conversation, reads the parts of a window, clicks, types and starts programs. The work is done by qwen-cua-driver, a separate program that OMC adds to the tool servers of Claude Code and Codex.',
            when: 'You want Claude to check a desktop program the way a person would: open it, press a button and look at the result.',
            after: 'The driver never asks. The OMC plugin only refuses to open a terminal or password manager and to type text like an API key. Windows already open and plain passwords are not protected; Codex has no check. Turning this off keeps the driver: delete qwen-cua-driver from the OMC, Claude and Codex settings. Linux needs X11.',
            with: [
                { feature: 'desktop', why: 'On Linux, reads windows as text and needs no separate driver.' },
            ],
        },
        desktop: {
            does: 'A window reaches Claude as text: its buttons, its fields and what is written in them, without a picture of the screen. Claude can then press a button, fill in a field, click or send keys.',
            when: 'You work on Linux and want Claude to fill in a form in a desktop program and read what the window says afterwards.',
            example: 'Ask Claude to read the window titled Notes, write hello in its text field and press Ctrl+S. The title must match exactly.',
            after: 'Window text goes into the conversation. Keys go to whichever window is active; a covered element is not clicked. Not yet tested on a real desktop. It needs Linux with X11, python3-gi, gir1.2-atspi-2.0 and, for clicks and keys, xdotool. Apps with no screen reader data cannot be read. Restart Claude Code.',
            with: [
                { feature: 'computer', why: 'Works from pictures of the screen, also on other systems than Linux.' },
            ],
        },
        'tools-web': {
            does: 'Claude gets a second web search, beside the one built into Claude Code. It asks a search service that you choose and returns titles, links, short extracts and dates. If you set up several services, the next one is asked when one fails.',
            when: 'The web search of Claude Code is missing or used up, and you have a key for another search service.',
            after: 'Your search words go to the service, which may charge you; after a failure they go to the next one too. OMC_WEB_SEARCH_PROVIDER=brave, for example, allows only that one. Without a key or a SearXNG address every search fails. Strict mode (OMC_SECURITY=strict) refuses Perplexity. Set the key, then restart Claude Code.',
            with: [
                { feature: 'tools-x', why: 'Adds posts on X with their replies. Needs an xAI key.' },
            ],
        },
        'tools-x': {
            does: 'You can give Claude a link to a post on X and get the thread and its replies, or have it look at a profile or a hashtag. It also searches posts by words, account and date. The service xAI does the reading and answers in text.',
            when: 'Someone sends you a long thread on X, and you want a summary and what other people say about it.',
            after: 'Links and search words go to xAI, and each request is charged to your xAI key. Set the key in OMC_X_API_KEY or XAI_API_KEY, then restart Claude Code. An AI model of xAI writes the answers, so compare a quote with the post. Strict mode (OMC_SECURITY=strict) refuses it. Claude cannot write posts this way.',
            with: [
                { feature: 'tools-web', why: 'Searches web pages; this one covers only posts on X.' },
            ],
        },
        'mcp-registry': {
            does: 'From the terminal you look for ready-made MCP servers, programs that give Claude more tools, and add the one you want. For each server you see a description, how often it is used and which settings it asks for. Before it is added, OMC shows the entry and asks you.',
            when: 'You want Claude to work with a service such as GitHub or a database and wonder if somebody has already made a server for it.',
            example: 'omc mcp search github lists matching servers. omc mcp add @owner/server shows what will be written and waits for y.',
            after: 'There is no switch: the commands always work. Search words and server names go to Smithery. An added server is a program by someone else that runs through npx, by default in Codex too. A key you enter is stored as plain text in the settings files. Strict mode (OMC_SECURITY=strict) refuses to add servers.',
            with: [
                { feature: 'mcp-health', why: 'Can tell Claude when a server that you listed as required is not connected.' },
            ],
        },
        'mcp-health': {
            does: 'Claude learns at the start that a server it needs is down, and does not count on its tools. An MCP server is a program that gives Claude extra tools. OMC runs claude mcp list in the background, and the next session gets the result.',
            when: 'A task depends on your database server, and Claude should know that it is down before the work begins.',
            example: 'Put "mcp": {"required": ["github"]} in ~/.claude/.omc-config.json. If the server is down, Claude reads "github: failed (required)".',
            after: 'Without that list it normally says nothing: other servers are named only if tool search in Claude Code is off. The result comes from an earlier check, up to 24 hours old, so the first session shows nothing. It needs OMC as a plugin and a git project. omc doctor mcp checks at once, even with this off.',
            with: [],
        },
        'ext-manager': {
            does: 'MCP servers that you seldom use stay out of your sessions until Claude needs one. Such a server is a program that gives Claude extra tools. Claude searches the servers you marked as dormant, starts one and can stop it again.',
            when: 'You have ten servers, need most of them once a month, and all of them start with every session.',
            after: 'First add "dormant": true to a server in ~/.config/omc/mcp-registry.json (macOS and Windows: ~/.omc/mcp-registry.json), run omc setup and restart Claude Code. Only servers started by a command can be woken; one with a web address stays unavailable. After you turn this off, run omc setup again to get them back.',
            with: [],
        },
        'mcp-call': {
            does: 'You run one tool of an MCP server, a program made to give Claude extra tools, without asking Claude. omc mcp tools lists what a server offers, and omc mcp call runs one of its tools and prints the answer.',
            when: 'A nightly script should fetch data from a server, or you want to try a new server before Claude uses it.',
            example: 'omc mcp call github search_repositories query=omc --json prints the repositories found, if you have a server named github.',
            after: 'Claude can run these commands too, through Bash, and your permission rules for single MCP tools do not apply there. A server that needs a login in the browser does not work without a token in its headers. Servers from the .mcp.json of a project need --allow-project-servers. The screen control server is refused.',
            with: [],
        },
        'tools-sqlite': {
            does: 'Claude opens a SQLite database, a whole database in one file as many apps use it. It lists the tables, shows rows and answers your question with a query. The tool only reads.',
            when: 'A bug report comes with the database file of the app, and you want to know what is stored in it.',
            example: 'Ask: how many orders in data/shop.db have no customer? Claude looks at the tables, runs one query and gives you the number.',
            after: 'The rows Claude reads go into the conversation, personal data included. Files outside the project can be read too. Tables show at most 40 characters of a value; a single row shows more. A query is stopped after 10 seconds. It needs Node.js 22.13 or later, or the library better-sqlite3. Restart Claude Code to get it.',
            with: [
                { feature: 'security-restrict-tool-paths', why: 'Keeps this tool to files inside the project.' },
            ],
        },
        'tools-archive': {
            does: 'Claude sees what is in a zip or tar archive and opens single files from it, as if it were a folder. Nothing is unpacked to your disk.',
            when: 'Someone sends you a zip full of logs, and you want to know what is inside before you unpack it.',
            after: 'Only text is shown; of a picture or a program Claude sees just the size. Password-protected files, archives over 256 MB, tar.gz files over 64 MB when unpacked and single files over 16 MB are refused. Archives outside the project can be read too. Claude gets the tool after you restart Claude Code.',
            with: [
                { feature: 'security-restrict-tool-paths', why: 'Limits this tool to archives inside the project.' },
            ],
        },
        'tools-jq': {
            does: 'Claude takes only the values it needs from a JSON file and does not read the whole file. JSON is a common format for settings and exported data, and jq is a small language for filtering it. You do not have to install jq.',
            when: 'An export of 5 MB contains one price list that you need, and the whole file would fill the conversation.',
            after: 'Claude decides when to use it, so name jq if it keeps reading whole files. The file must be in the project and at most 10 MB, and an answer is cut at 64 KB. The file is not changed. The command omc jq does the same in a terminal, even with this off. Claude gets the tool after you restart Claude Code.',
            with: [],
        },
        'tools-path': {
            does: 'One setting in a file changes, and in most cases your comments and layout stay as they were. Claude names the value by its address, for example plugins, then github, then enabled. It can also search for values and check that a file is written correctly.',
            when: 'A long settings file full of your comments needs one new number, and nothing else in it should move.',
            after: 'A change is written at once; ask for a dry run to see it first. Files outside the project can be changed too. Some changes in YAML, such as a list or a new entry, reformat the whole file. It takes .json, .jsonc, .jsonl, .yaml, .yml and .md files in UTF-8. Claude gets the tool after you restart Claude Code.',
            with: [
                { feature: 'security-restrict-tool-paths', why: 'Stops this tool from changing files outside the project.' },
            ],
        },
        'tools-encoding': {
            does: 'Old text files keep their letters and line ends when Claude edits them. An encoding is the way letters are stored as numbers. The normal edit refuses files that are not in UTF-8, the usual encoding today; these two tools read and change them.',
            when: 'You look after a program from 2005 whose files contain accented letters in an old Windows encoding.',
            after: 'If the encoding can only be guessed, nothing is written until Claude names it, so tell Claude if you know it. A letter that the encoding does not have is refused. Editing works only inside the project, reading also outside it. Files over 16 MB are refused. Restart Claude Code to get the two tools.',
            with: [],
        },
        'enable-legacy-office': {
            does: 'Claude can read the text of .doc, .xls and .ppt files, the older formats of Microsoft Office. LibreOffice, a free office program, makes a temporary copy in the newer format, and Claude reads that. Your file stays as it is.',
            when: 'A customer sends a price list as an .xls file from an old computer, and Claude should work with the numbers.',
            after: 'LibreOffice must be installed so that the command soffice works in a terminal. A conversion may take up to two minutes. The newer .docx, .xlsx and .pptx files can be read without this. It is part of the document tool of OMC, so OMC_DISABLE_TOOLS=document turns off both. Restart Claude Code after the change.',
            with: [],
        },
        mobile: {
            does: 'Claude opens your app on an Android phone, an emulator or an iPhone simulator, taps, types and takes screenshots to check the result. The tools come from mobile-mcp, a separate program that OMC adds to Claude Code and Codex.',
            when: 'You changed the login screen of your app and want it tried out before you publish the new version.',
            example: 'Start an emulator and run /oh-my-claudecode:mobile-qa. Claude goes through the screens and reports what it did, expected and saw.',
            after: 'What is on the device screen goes into the conversation. The tools can also install and remove apps. Android needs adb from the Android platform tools; iPhone simulators need a Mac with Xcode. The program comes through npx. Turning this off can remove your own server named mobile. Restart Claude Code afterwards.',
            with: [],
        },
        'mcp-sdk2': {
            does: 'The tools of OMC reach Claude through a newer version of the library that connects them. MCP is the way Claude talks to tool programs, and this library, the MCP SDK, handles the talking. The list of tools stays the same.',
            when: 'You develop OMC, or a program that connects to its tool server, and want to test version 2 of the library.',
            after: 'According to its documentation, it has not been tried in a live Claude Code session. If tools are missing, turn it off and restart Claude Code. If the connecting program supports MCP tasks, long Python research runs go on in the background and their state is saved. The OMC servers for teams and chat stay on version 1.',
            with: [],
        },
        webchat: {
            does: 'You can use a chat in the browser on your code without copying files one by one. omc webchat copy puts the files you name and your request on the clipboard. omc webchat paste takes the answer from the clipboard and changes the files.',
            when: 'You pay for a chat that cannot see your project, and its answer should go straight into two of your files.',
            example: 'omc webchat copy --add src/cart.ts "fix the total", paste into the chat, copy the answer, then run omc webchat paste --dry-run to see the changes.',
            after: 'What you paste into the chat goes to its provider; OMC hides keys it knows and refuses .env and key files. omc webchat paste writes at once, also to files you did not add; --dry-run shows the changes first. If one part does not fit, nothing is written. It needs a git project; on Linux, wl-clipboard, xclip or xsel.',
            with: [],
        },
        'tools-mermaid': {
            does: 'You see a flow chart drawn with lines and boxes where there was only its source text. Mermaid is a way to describe diagrams in words, often used in README files.',
            when: 'A README describes the steps of a program as a Mermaid diagram, and you read it in a terminal that cannot draw it.',
            example: 'Ask Claude to draw the diagram from README.md. The drawing is also saved, and the last line of the result names the file.',
            after: 'The drawing has no colours, and a wide one is hard to read in a narrow window. Every drawing is saved in .omc/artifacts/mermaid in the project; Claude gets at most 16 KB of it. If you do not see it, ask Claude to show it or open the file. The tool appears after you restart Claude Code.',
            with: [],
        },
        'tools-geoip': {
            does: 'Claude tells you which city, region and country an IP address belongs to. An IP address is the number of a device on the internet. The search runs on your computer, so the addresses are not sent to a lookup service.',
            when: 'A server log shows hundreds of failed logins, and you want to know which countries they came from.',
            after: 'The first lookup downloads a free city database from db-ip.com, and a copy older than 30 days is replaced. To avoid that, set OMC_GEOIP_DB to a file of your own. Private addresses give no place. If you publish results, name DB-IP as the source. It needs the npm package maxmind, an optional part of OMC, and a restart.',
            with: [],
        },
    },
    options: {
        OMC_WEB_SEARCH_ALLOW_PRIVATE: 'For people who run SearXNG, a search server of their own, at home or at work. Without it OMC refuses such an address. It works only with Web search through a provider and SEARXNG_BASE_URL; the server must allow JSON answers.',
        OMC_GEOIP_DOWNLOAD: 'On by default. Turn it off if this computer must not download files on its own. Lookups then need a copy from an earlier download or your own MMDB file, named in OMC_GEOIP_DB. With such a file nothing is downloaded anyway.',
    },
};
