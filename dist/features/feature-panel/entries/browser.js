/**
 * Browser, media and tools: the features of the browser group, and the settings of the features that sit in other groups
 * but are named here by the scan. Each entry is read from the code at the file named in its comment.
 */
const file = {
    features: [
        {
            id: 'browser',
            group: 'browser',
            title: 'Controlled browser for Claude',
            summary: 'Lets Claude drive a Chrome-based or Firefox browser through a profile you choose.',
            // scripts/browser-mcp.mjs: enable adds the server with claude mcp add; run starts Chrome with a debugging port.
            switch: { kind: 'command', adapter: 'browser' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Adds the omc-browser entry to the Claude config and keeps profile data and launcher state under ~/.omc/browser.',
                },
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'Starts a managed Chrome with a debugging port on 127.0.0.1 (18800-18899) and npx for Playwright MCP; an attach profile starts no Chrome.',
                },
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Pages Claude opens are read into the model context.',
                },
                {
                    kind: 'removes-protection',
                    when: 'on',
                    text: 'A profile in attach mode, set in the user config, drives your own browser with its logins and cookies.',
                },
            ],
            surface: 'session',
            // Node 22 and npx are needed in every mode: enable and run refuse Node below 22, and Playwright MCP starts through npx.
            // The browser check follows the launcher's search; a firefox profile does not need Chrome, so the check is not exact for it.
            needs: [
                { kind: 'node', major: 22 },
                { kind: 'program', anyOf: ['npx'] },
                { kind: 'check', name: 'browser-found' },
            ],
            docs: 'skills/browser/SKILL.md',
        },
        {
            id: 'mobile',
            group: 'browser',
            title: 'Mobile device testing',
            summary: 'Lets Claude test Android or iOS apps; what it sees on the device screen goes into the model context.',
            // src/cli/index.ts registers `omc mobile` only when OMC_MOBILE=1; src/cli/commands/mobile.ts enables the server.
            switch: { kind: 'command', adapter: 'mobile', env: { env: 'OMC_MOBILE', on: '1', off: '0' } },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Writes the mobile entry to the OMC registry and the Claude and Codex configs (user scope, as the panel switch does); omc mobile enable --scope project writes .mcp.json instead. The panel switch or omc mobile disable --scope user removes it; the npx package stays in the npm cache.',
                },
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'Claude Code starts the mobile server through npx, pinned to @qwen-code/mobile-mcp 0.1.5.',
                },
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Screenshots of the device screen and its element list go into the model context.',
                },
            ],
            surface: 'both',
            needs: [
                { kind: 'program', anyOf: ['npx'] },
                { kind: 'program', anyOf: ['adb', 'xcrun'] },
            ],
            docs: 'docs/REFERENCE.md',
        },
        {
            id: 'computer',
            group: 'browser',
            title: 'Computer use: screen and keyboard',
            summary: 'Claude sees and controls the screen. Turning it off keeps the driver; in the plugin it also drops the guard.',
            // scripts/lib/computer-use.mjs reads OMC_COMPUTER === '1'; the gui command installs the driver entry.
            switch: { kind: 'command', adapter: 'gui', env: { env: 'OMC_COMPUTER', on: '1', off: '0' } },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Writes qwen-cua-driver to the OMC MCP registry and syncs it to the Claude and Codex MCP configs (omc gui install).',
                },
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'Claude Code starts qwen-cua-driver, which can see and control the screen.',
                },
                {
                    kind: 'blocks',
                    when: 'on',
                    text: 'Plugin only: the computer-guard hook denies launch_app of listed terminals and password managers, and typing secrets of a known format such as API tokens; plain passwords and key presses are not caught.',
                },
                {
                    kind: 'removes-protection',
                    when: 'on',
                    text: 'The driver starts in standard mode, with no permission prompts before it acts.',
                },
                {
                    kind: 'removes-protection',
                    when: 'off',
                    text: 'Turning it off leaves the driver entry in standard mode, with no permission prompts; in the plugin it also switches the computer-guard hook off.',
                },
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Screenshots and window elements go into the model context.',
                },
                {
                    kind: 'less-context',
                    when: 'on',
                    text: 'The element tree of each computer result is cut to a budget, keeping the focused rows; screenshots are not cut.',
                },
            ],
            surface: 'session',
            needs: [
                { kind: 'program', anyOf: ['qwen-cua-driver'] },
                { kind: 'command', run: 'omc gui install' },
            ],
            docs: 'docs/REFERENCE.md#omc-gui-install',
        },
        {
            id: 'desktop',
            group: 'browser',
            title: 'Desktop windows on Linux',
            summary: 'Lets Claude read and act on desktop windows through the Linux accessibility tree.',
            // src/tools/desktop/index.ts reads OMC_DESKTOP === '1' when the server loads; atspi-backend.ts starts python3.
            switch: { kind: 'env', env: 'OMC_DESKTOP', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'The text of the windows Claude reads goes into the model context.',
                },
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'Starts python3 for each read; click and key run xdotool, which acts on the window under the pointer or the focused window.',
                },
            ],
            surface: 'session',
            // xdotool is needed only for click and key; reads work without it.
            needs: [
                { kind: 'platform', os: ['linux'] },
                { kind: 'program', anyOf: ['python3'] },
            ],
            docs: 'docs/TOOLS.md#desktop',
        },
        {
            id: 'cookie-export',
            group: 'browser',
            title: 'Export browser cookies to a file',
            summary: "Copies one site's login cookies to a file; Chromium on Linux only. In a plain shell, set OMC_COOKIE_EXPORT=1.",
            // scripts/cookie-export.mjs refuses to run unless OMC_COOKIE_EXPORT === '1'.
            switch: { kind: 'env', env: 'OMC_COOKIE_EXPORT', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Writes live session cookies to ~/.local/state/omc/cookies/<domain>.json (XDG_STATE_HOME moves it), mode 0600; needs better-sqlite3.',
                },
                {
                    kind: 'removes-protection',
                    when: 'on',
                    text: 'Copies login cookies out of a browser profile into a file; Chromium cookies are unlocked with the system keyring.',
                },
            ],
            surface: 'session',
            needs: [],
            docs: 'docs/REFERENCE.md',
        },
        {
            id: 'page-recovery',
            group: 'browser',
            title: 'Recover blocked pages',
            summary: 'Plugin only: on a blocked page, points Claude to a script that sends the page address to archive sites.',
            // scripts/post-tool-use-failure.mjs and scripts/recover-page.mjs read OMC_PAGE_RECOVERY === '1'.
            switch: { kind: 'env', env: 'OMC_PAGE_RECOVERY', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'The hint tells Claude to ask you first. The page address goes to archive.org and archive.today, and to Jina with JINA_API_KEY. With --pivot, recover-page also sends up to six same-host requests to the blocked site.',
                },
            ],
            surface: 'session',
            needs: [],
            docs: 'docs/REFERENCE.md',
        },
        {
            id: 'connectors',
            group: 'browser',
            title: 'GitHub source routing and evidence',
            summary: 'Reads public GitHub issues and PRs with your gh login; source-map keeps cards from repository search.',
            // src/cli/commands/connectors.ts refuses every command unless OMC_CONNECTORS === '1'.
            switch: { kind: 'env', env: 'OMC_CONNECTORS', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'git-or-github',
                    when: 'on',
                    text: 'Reads GitHub issues, pull requests, replies and repository search results with gh api GET, using your gh login; nothing is posted.',
                },
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Writes evidence cards and cursors under the OMC state directory; publish-gate appends the draft body to audit.jsonl there.',
                },
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'omc connectors install-check runs agent-reach doctor --json; it needs Agent-Reach on PATH.',
                },
            ],
            surface: 'cli',
            needs: [{ kind: 'program', anyOf: ['gh'] }],
            docs: 'docs/REFERENCE.md',
        },
        {
            id: 'mcp-call',
            group: 'browser',
            title: 'Call MCP servers from the shell',
            summary: 'Lets omc mcp tools and omc mcp call reach MCP servers from a terminal; omc mcp servers needs no switch.',
            // src/cli/commands/mcp-call.ts refuses every omc mcp tool or call unless OMC_MCP_CALL === '1'.
            switch: { kind: 'env', env: 'OMC_MCP_CALL', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Tool arguments go to the MCP server named in the Claude config, over the network when it is an http or sse server.',
                },
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Creates the data folder of a plugin server before the server starts.',
                },
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'Starts the MCP server from the config, or the --stdio command you give, as a child process.',
                },
                {
                    kind: 'removes-protection',
                    when: 'on',
                    text: 'With OMC_MCP_CALL=1 in a session, Claude can call MCP tools through Bash, past the per-tool MCP permission rules; the computer server is refused.',
                },
            ],
            surface: 'cli',
            needs: [],
            docs: 'docs/REFERENCE.md',
        },
        {
            id: 'mcp-health',
            group: 'browser',
            title: 'Check MCP servers at session start',
            summary: 'Plugin only: warns about disconnected MCP servers listed in mcp.required; others only with tool search off.',
            // scripts/session-start.mjs reads OMC_MCP_HEALTH === '1'.
            switch: { kind: 'env', env: 'OMC_MCP_HEALTH', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Writes the MCP health record under the global OMC state directory, not in the project.',
                },
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'Runs claude mcp list in a detached background process when the health record is missing, older than an hour, or shows a notice.',
                },
            ],
            surface: 'session',
            needs: [{ kind: 'program', anyOf: ['claude'] }],
            docs: 'docs/REFERENCE.md',
        },
        {
            id: 'ext-manager',
            group: 'browser',
            title: 'Extension manager for dormant servers',
            summary: 'Lets Claude start stdio servers you marked "dormant": true in the MCP registry, on request.',
            // src/mcp/ext-manager.ts starts a stdio server from the registry on ext_enable; it writes no file.
            switch: { kind: 'env', env: 'OMC_EXT_MANAGER', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'When Claude asks, starts a server from the MCP registry as a child process.',
                },
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'At the next omc setup, dormant servers are left out of the Claude and Codex MCP configs.',
                },
                {
                    kind: 'writes-files',
                    when: 'off',
                    text: 'At the next omc setup, dormant servers are written back to the Claude and Codex MCP configs.',
                },
            ],
            surface: 'both',
            needs: [],
            docs: 'docs/TOOLS.md#extension-manager',
        },
        {
            id: 'sparkshell',
            group: 'browser',
            title: 'Short summaries of command output',
            summary: 'Runs one command and prints a short summary of its output, made by a model.',
            // src/cli/commands/sparkshell.ts refuses to run unless OMC_SPARKSHELL === '1'.
            switch: { kind: 'env', env: 'OMC_SPARKSHELL', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Each run sends the masked output of the command to a model for its summary.',
                },
                {
                    kind: 'costs-money',
                    when: 'on',
                    text: 'Each summary is one model call.',
                },
                {
                    kind: 'less-context',
                    when: 'on',
                    text: 'Claude gets the model summary and the matching lines, not the whole output of the command.',
                },
            ],
            surface: 'cli',
            needs: [{ kind: 'program', anyOf: ['claude'] }],
            docs: 'docs/REFERENCE.md',
        },
        {
            id: 'voice-call',
            group: 'browser',
            title: 'Voice calls for the owner',
            summary: 'Phone calls through a voice provider; for Claude to place them, turn on the voice tool group too.',
            // src/voice/calls/config.ts reads OMC_VOICE_CALL === '1'; the provider comes from calls.json.
            switch: { kind: 'env', env: 'OMC_VOICE_CALL', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'costs-money',
                    when: 'on',
                    text: 'Calls placed through Twilio, Telnyx or Plivo are billed by that provider; realtime and fast mode also bill the model, fast mode on Twilio also bills Conversation Relay per minute, and stream mode also bills Deepgram and Fish Audio. The mock provider places no call.',
                },
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Call audio goes to the phone provider; realtime mode sends it to the OpenAI realtime API with OMC_VOICE_REALTIME_API_KEY; stream mode sends the callee speech to Deepgram and the agent text to Fish Audio.',
                },
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'With a real provider, listens on a local port for its webhooks and, unless the policy is none, runs a claude turn for each reply.',
                },
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Writes calls.jsonl and a report per call under the OMC voice state folder.',
                },
            ],
            surface: 'session',
            // `omc voice serve` needs OMC_VOICE_CALL=1 and also ownerNumber in calls.json for every provider (src/cli/commands/voice-serve.ts:51). Provider secrets and publicBaseUrl are needed for a real provider only; the mock provider needs neither.
            needs: [],
            docs: 'docs/TOOLS.md#voice-calls',
        },
        {
            id: 'voice-telegram',
            group: 'browser',
            title: 'Voice notes in Telegram',
            summary: 'Turns Telegram voice notes into text for Claude; needs reply listening and a configured speech recognizer.',
            // src/notifications/reply-listener.ts reads OMC_VOICE_TELEGRAM === '1'.
            switch: { kind: 'env', env: 'OMC_VOICE_TELEGRAM', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Voice notes go to OMC_VOICE_STT_CMD, or else to OMC_VOICE_STT_URL; a remote URL gets no audio when the session is off-record or disableExternalLLM is set. With neither set, or on failure, the note is dropped: no local recognizer runs, and only the log says so.',
                },
            ],
            surface: 'session',
            // ffmpeg converts the voice reply to Opus; a recognizer is needed for transcription (see the sends-data effect).
            needs: [
                { kind: 'feature', anyOf: ['telegram'] },
                { kind: 'feature', anyOf: ['reply-enabled'] },
                { kind: 'program', anyOf: ['ffmpeg'] },
                { kind: 'env', anyOf: ['OMC_VOICE_STT_CMD', 'OMC_VOICE_STT_URL'] },
            ],
            docs: 'docs/FEATURES.md#variables',
        },
        {
            id: 'discord-voice',
            group: 'browser',
            title: 'Discord voice channels',
            summary: 'Lets the bot follow voices in Discord channels and write them into meeting transcripts.',
            // src/meetings/discord-voice.ts: discordVoiceEnabled needs OMC_MEETINGS and OMC_DISCORD_VOICE both '1'.
            switch: { kind: 'env', env: 'OMC_DISCORD_VOICE', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Voices from the followed channels go to the speech-to-text service you configure.',
                },
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Writes what the followed users say into meeting transcripts under the OMC state directory.',
                },
            ],
            surface: 'session',
            needs: [
                { kind: 'feature', anyOf: ['meetings'] },
                { kind: 'feature', anyOf: ['reply-enabled'] },
                { kind: 'env', anyOf: ['OMC_VOICE_STT_CMD', 'OMC_VOICE_STT_URL'] },
            ],
            docs: 'docs/FEATURES.md#meetings',
        },
        {
            id: 'media-understanding',
            group: 'browser',
            title: 'Read media named in a prompt',
            summary: 'Adds the text of audio named in your prompt, and frames of video, to the context.',
            // scripts/lib/media-understanding.mjs (called from scripts/skill-injector.mjs) reads OMC_MEDIA_UNDERSTANDING === '1'.
            switch: { kind: 'env', env: 'OMC_MEDIA_UNDERSTANDING', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Audio named in a prompt goes to OMC_VOICE_STT_CMD or OMC_VOICE_STT_URL when set; without them, or when that fails, a local recognizer runs and whisper downloads its model on first use.',
                },
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Keeps transcripts under .omc/state/media-cache and video frames under .omc/artifacts/media, both in the project.',
                },
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'Starts ffmpeg for video frames, and a local recognizer for audio when the configured one is absent or fails.',
                },
            ],
            surface: 'session',
            // Needs depend on the input: video needs ffmpeg; audio needs a recognizer, OMC_VOICE_STT_CMD or _URL or a local one.
            needs: [],
            docs: 'docs/TOOLS.md#media-frames',
        },
        {
            id: 'meetings',
            group: 'browser',
            title: 'Meeting transcripts and notes',
            summary: "meet transcript start writes notes from lines you add or Discord voice adds; joining a call records nothing.",
            // src/cli/commands/meet.ts requireEnabled reads OMC_MEETINGS === '1'.
            switch: { kind: 'env', env: 'OMC_MEETINGS', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'costs-money',
                    when: 'on',
                    text: 'Each notes pass runs a claude -p call, which uses model usage.',
                },
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Writes the transcript and notes of each meeting under the Claude config folder (.omc/meetings).',
                },
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Each notes pass sends the meeting lines to a claude -p run.',
                },
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'meet transcript start runs a loop until stop. join and slack-huddle open a Playwright browser profile and click through the join controls in the call; nothing is recorded. The playwright package is not in the default install, so both fail until it is installed.',
                },
            ],
            surface: 'both',
            needs: [{ kind: 'program', anyOf: ['claude'] }],
            docs: 'docs/TOOLS.md#meetings',
        },
        {
            id: 'image-downscale',
            group: 'browser',
            title: 'Smaller copies of large PNG files',
            summary: 'Smaller copy of a large project PNG; none in auto mode, WSL, or with Read deny/ask rules or org policy.',
            // scripts/pre-tool-enforcer.mjs and scripts/lib/png-resize.mjs read OMC_IMAGE_DOWNSCALE === '1'.
            switch: { kind: 'env', env: 'OMC_IMAGE_DOWNSCALE', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Writes a smaller copy of each large PNG that is read, under the OMC state directory.',
                },
                {
                    kind: 'less-context',
                    when: 'on',
                    text: 'Claude reads a smaller copy of each large PNG, so the image has fewer pixels than the file.',
                },
            ],
            surface: 'session',
            needs: [],
            docs: 'docs/JEV.md#environment-variables',
        },
        {
            id: 'vision-bridge',
            group: 'browser',
            title: 'Image descriptions for text models',
            summary: 'Describes images and PDF pages with a vision model when the session model cannot read them.',
            // scripts/vision-bridge.mjs reads OMC_VISION_BRIDGE === '1'; the vision model is set in providers.jsonc.
            switch: { kind: 'env', env: 'OMC_VISION_BRIDGE', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Images and PDF pages that Claude reads go to the vision model of the provider profile, only when the session model has no image input; none are sent when disableExternalLLM is set or OMC_SECURITY is strict.',
                },
                {
                    kind: 'costs-money',
                    when: 'on',
                    text: 'Each described image or PDF is one paid call to the vision model.',
                },
                {
                    kind: 'less-context',
                    when: 'on',
                    text: 'Claude gets a text description in place of an image or PDF, when the session model has no image input.',
                },
            ],
            surface: 'session',
            needs: [{ kind: 'check', name: 'vision-model' }],
            docs: 'docs/TOOLS.md#vision',
        },
        {
            id: 'webchat',
            group: 'browser',
            title: 'Code context for a web chat',
            summary: 'Copies project files to the clipboard for a web chat and applies the answer you paste back.',
            // src/cli/commands/webchat.ts webchatEnabled reads OMC_WEBCHAT === '1'.
            switch: { kind: 'env', env: 'OMC_WEBCHAT', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Paste writes the edits from the answer to the project files; paste --dry-run writes nothing.',
                },
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Copy puts the chosen files and the map into the clipboard; sending them to the web chat is your step.',
                },
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'Copy and paste run the system clipboard program (pbcopy, wl-copy, xclip, xsel or PowerShell), or OMC_WEBCHAT_COPY_CMD and OMC_WEBCHAT_PASTE_CMD.',
                },
            ],
            surface: 'cli',
            needs: [{ kind: 'program', anyOf: ['git'] }],
            docs: 'docs/REFERENCE.md',
        },
        {
            id: 'enable-legacy-office',
            group: 'browser',
            title: 'Legacy Office files (.doc, .xls)',
            summary: 'Opens old Word, Excel and PowerPoint files with LibreOffice installed on this computer.',
            // src/tools/document/legacy.ts converts the file in a temporary directory that is removed afterwards.
            switch: { kind: 'env', env: 'OMC_ENABLE_LEGACY_OFFICE', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'Runs soffice, LibreOffice converter, on each legacy file; its profile and output sit in a temporary folder removed afterwards.',
                },
            ],
            surface: 'session',
            needs: [{ kind: 'program', anyOf: ['soffice'] }],
            docs: 'docs/TOOLS.md',
        },
        // Features outside the closed list of this group. Each is a real switch with no parent feature in the closed list.
        {
            id: 'mcp-sdk2',
            group: 'browser',
            title: 'Standalone MCP server on SDK 2.x',
            summary: 'Serves the standalone MCP tools on the newer MCP SDK 2.x; the default stays on SDK 1.x.',
            // src/mcp/standalone-server.ts selects the SDK 2.x path when OMC_MCP_SDK is 2.
            switch: { kind: 'env', env: 'OMC_MCP_SDK', on: '2', off: '1' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'A python_repl research run from a client with the MCP tasks extension saves its task state under mcp-tasks/ in the global OMC state directory.',
                },
            ],
            surface: 'session',
            needs: [],
            docs: 'docs/MCP-SDK2.md',
        },
        {
            id: 'exa',
            group: 'browser',
            title: 'Exa web search',
            summary: 'Exa web search; it works only in SDK sessions (createOmcSession), not in Claude Code.',
            // src/index.ts (createOmcSession) reads config.mcpServers.exa.enabled; the loader defaults it on (src/config/loader.ts).
            switch: { kind: 'config', file: 'omc-jsonc', path: 'mcpServers.exa.enabled', on: true, off: false },
            whenUnset: { state: 'on' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Search queries go to the Exa search service.',
                },
                {
                    kind: 'costs-money',
                    when: 'on',
                    text: 'Exa searches are billed by Exa under your key.',
                },
            ],
            surface: 'session',
            needs: [{ kind: 'env', anyOf: ['EXA_API_KEY'] }],
            docs: 'docs/REFERENCE.md',
        },
        {
            id: 'context7',
            group: 'browser',
            title: 'Context7 library documentation',
            summary: 'Context7 library docs; it works only in SDK sessions (createOmcSession), not in Claude Code.',
            // src/index.ts (createOmcSession) reads config.mcpServers.context7.enabled; the loader defaults it on (src/config/loader.ts).
            switch: { kind: 'config', file: 'omc-jsonc', path: 'mcpServers.context7.enabled', on: true, off: false },
            whenUnset: { state: 'on' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Library names and questions go to the Context7 documentation service.',
                },
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'SDK sessions start the server with npx -y @upstash/context7-mcp, an unpinned npm package.',
                },
            ],
            surface: 'session',
            needs: [],
            docs: 'docs/REFERENCE.md',
        },
    ],
    settings: [
        {
            kind: 'option',
            name: 'voice-calls:defaultMode',
            feature: 'voice-call',
            title: 'Fast phone calls',
            summary: 'Calls use Twilio Conversation Relay; works only with Twilio, other providers keep the classic mode.',
            // The voice_call tool uses defaultMode from the voice calls file when a call gives no mode.
            switch: { kind: 'config', file: 'voice-calls', path: 'defaultMode', on: 'fast', off: 'classic' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'costs-money',
                    when: 'on',
                    text: 'Twilio Conversation Relay costs 0.07 USD per minute on top of the call price (price seen on the Twilio page on 2026-12-27).',
                },
                {
                    kind: 'costs-money',
                    when: 'on',
                    text: 'A model turn is used even when nobody answers the call, unless the call policy is none.',
                },
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: "The callee's speech goes to Twilio and its speech providers, and the text of the conversation goes to Claude.",
                },
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'The Predictive and Generative AI/ML Features Addendum must be accepted in the Twilio console.',
                },
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'Runs one claude process for each call unless the call policy is none.',
                },
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'The report of each call gives the reason when the fast mode cannot go on; the call then continues in classic mode when Twilio allows it.',
                },
                {
                    kind: 'writes-files',
                    when: 'on',
                    text: 'Setting it writes defaultMode in the voice calls file; the change takes effect after the MCP server is restarted.',
                },
            ],
        },
        {
            kind: 'option',
            name: 'OMC_MEDIA_ASK_REMOTE',
            feature: 'media-understanding',
            title: 'Hold back remote speech for media',
            summary: 'Holds a remote speech URL back from the media hook and media_read only; other audio still goes there.',
            switch: { kind: 'env', env: 'OMC_MEDIA_ASK_REMOTE', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'blocks',
                    when: 'on',
                    text: 'For the media hook and media_read only: with no OMC_VOICE_STT_CMD, a speech URL that is not on loopback is removed from the speech step, so no audio is sent, unless OMC_MEDIA_REMOTE=1 is set. Voice notes, meetings, voice calls and media memory are not affected.',
                },
            ],
        },
        {
            kind: 'option',
            name: 'OMC_MEDIA_REMOTE',
            feature: 'media-understanding',
            title: 'Allow audio to a remote speech URL',
            summary: 'With OMC_MEDIA_ASK_REMOTE=1, lets audio go to a remote OMC_VOICE_STT_URL.',
            switch: { kind: 'env', env: 'OMC_MEDIA_REMOTE', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'With OMC_MEDIA_ASK_REMOTE=1 and no OMC_VOICE_STT_CMD, the audio of a media file read by the hook or media_read goes to the remote OMC_VOICE_STT_URL. Voice notes, meetings, voice calls and media memory are not affected by these switches.',
                },
            ],
        },
        {
            kind: 'option',
            name: 'OMC_MEDIA_VIDEO_SPEECH',
            feature: 'media-understanding',
            title: 'Transcribe the audio of videos',
            summary: "Adds a video's transcript below its contact sheet; its audio may go to OMC_VOICE_STT_URL.",
            switch: { kind: 'env', env: 'OMC_MEDIA_VIDEO_SPEECH', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'runs-program',
                    when: 'on',
                    text: 'Runs the speech recognizer on the audio of each video, in the media hook and in media_read. Both need OMC_MEDIA_UNDERSTANDING=1; the media_read tool exists only when OMC_MEDIA_VIDEO_SPEECH=1 is set too.',
                },
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'With OMC_MEDIA_UNDERSTANDING=1, video audio goes to OMC_VOICE_STT_CMD, or to OMC_VOICE_STT_URL when no command is set. A remote URL gets no audio when OMC_MEDIA_ASK_REMOTE=1 is set and OMC_MEDIA_REMOTE is not 1.',
                },
            ],
        },
        {
            kind: 'option',
            name: 'OMC_DISCORD_VOICE_AUTOJOIN',
            feature: 'discord-voice',
            title: 'Join channels by itself',
            summary: 'Bot joins an allowed voice channel when a user in OMC_DISCORD_VOICE_FOLLOW enters it.',
            // src/meetings/discord-voice.ts reads OMC_DISCORD_VOICE_AUTOJOIN === '1'.
            switch: { kind: 'env', env: 'OMC_DISCORD_VOICE_AUTOJOIN', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'Voices in a channel the bot joins by itself go to the speech-to-text service.',
                },
            ],
        },
        {
            kind: 'option',
            name: 'OMC_HA_WATCH_ALL',
            feature: 'homeassistant',
            title: 'Watch every Home Assistant entity',
            summary: 'Sends state changes of all non-ignored entities to the model; needs the homeassistant channel source.',
            // src/mcp/sources/homeassistant.ts reads OMC_HA_WATCH_ALL === '1'.
            switch: { kind: 'env', env: 'OMC_HA_WATCH_ALL', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'With OMC_CHANNEL=1 and the homeassistant channel source (omc channel launch --sources inbox,homeassistant), entity state changes go into the model context: at most one per entity per OMC_HA_COOLDOWN_SECONDS window; attribute-only changes and OMC_HA_IGNORE_ENTITIES are skipped.',
                },
                {
                    kind: 'costs-money',
                    when: 'on',
                    text: 'Each change passed is a message to the session and uses model tokens.',
                },
            ],
        },
        {
            kind: 'option',
            name: 'OMC_VOICE_REWRITE',
            feature: 'voice-telegram',
            title: 'Speech text rewritten by a model',
            summary: 'Telegram voice replies only: a model rewrites the text before it is spoken. Off uses the plain rules.',
            // src/voice/speech-text.ts reads OMC_VOICE_REWRITE === 'model'.
            switch: { kind: 'env', env: 'OMC_VOICE_REWRITE', on: 'model', off: 'rules' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'costs-money',
                    when: 'on',
                    text: 'Each spoken text runs a claude -p call to rewrite it.',
                },
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'The text to speak is sent to the model for the rewrite.',
                },
            ],
        },
        {
            kind: 'option',
            name: 'OMC_VOICE_TELEGRAM_REPLY',
            feature: 'voice-telegram',
            title: 'Voice note after a reply',
            summary: 'For 10 min after a Telegram voice message, sends the reply as a voice note; needs OMC_NOTIFY_LAST_REPLY=1.',
            // src/notifications/index.ts reads OMC_VOICE_TELEGRAM_REPLY === '1' on session-idle.
            switch: { kind: 'env', env: 'OMC_VOICE_TELEGRAM_REPLY', on: '1', off: '0' },
            whenUnset: { state: 'off' },
            effects: [
                {
                    kind: 'sends-data',
                    when: 'on',
                    text: 'The reply text is turned into speech and sent to the Telegram chat.',
                },
            ],
        },
        { kind: 'value', name: 'OMC_DISCORD_VOICE_CHANNELS', feature: 'discord-voice' },
        { kind: 'value', name: 'OMC_DISCORD_VOICE_FOLLOW', feature: 'discord-voice' },
        { kind: 'value', name: 'OMC_VOICE_LANG', feature: 'discord-voice' },
        { kind: 'value', name: 'OMC_GBRAIN_BIN', feature: 'memory-publish' },
        { kind: 'value', name: 'OMC_GBRAIN_SLUG_PREFIX', feature: 'memory-publish' },
        { kind: 'value', name: 'OMC_GEMINI_DEFAULT_MODEL', feature: 'provider-model-catalog' },
        { kind: 'value', name: 'OMC_GROK_DEFAULT_MODEL', feature: 'provider-model-catalog' },
        { kind: 'value', name: 'OMC_HA_COOLDOWN_SECONDS', feature: 'homeassistant' },
        { kind: 'value', name: 'OMC_HA_IGNORE_ENTITIES', feature: 'homeassistant' },
        { kind: 'value', name: 'OMC_HA_WATCH_DOMAINS', feature: 'homeassistant' },
        { kind: 'value', name: 'OMC_HA_WATCH_ENTITIES', feature: 'homeassistant' },
        { kind: 'value', name: 'OMC_IMAGE_API_KEY', feature: 'tools-image' },
        { kind: 'value', name: 'OMC_IMAGE_BASE_URL', feature: 'tools-image' },
        { kind: 'value', name: 'OMC_IMAGE_MODEL', feature: 'tools-image' },
        { kind: 'value', name: 'OMC_IMAGE_PROVIDER', feature: 'tools-image' },
        { kind: 'value', name: 'OMC_IMAGE_MAX_PX', feature: 'image-downscale' },
        { kind: 'value', name: 'OMC_INJECTION_CLASSIFIER_ENDPOINT', feature: 'security' },
        { kind: 'value', name: 'OMC_INJECTION_CLASSIFIER_TOKEN', feature: 'security' },
        { kind: 'value', name: 'OMC_VISION_MODEL', feature: 'vision-bridge' },
        { kind: 'value', name: 'OMC_VOICE_STT_CMD', feature: 'media-memory' },
        { kind: 'value', name: 'OMC_VOICE_STT_KEY', feature: 'voice-telegram' },
        { kind: 'value', name: 'OMC_VOICE_STT_URL', feature: 'voice-telegram' },
        { kind: 'value', name: 'OMC_VOICE_TTS_WAV_CMD', feature: 'voice-telegram' },
        { kind: 'value', name: 'OMC_WEBCHAT_COPY_CMD', feature: 'webchat' },
        { kind: 'value', name: 'OMC_WEBCHAT_PASTE_CMD', feature: 'webchat' },
        { kind: 'value', name: 'OMC_WEBCHAT_MAP_BYTES', feature: 'webchat' },
        { kind: 'value', name: 'omc-jsonc:browser.profiles', feature: 'browser' },
        { kind: 'value', name: 'omc-jsonc:mcpServers.exa.apiKey', feature: 'exa' },
        { kind: 'value', name: 'OMC_BROWSER_PROFILE', feature: 'browser' },
        { kind: 'value', name: 'OMC_ENDPOINT_PROFILES_FILE', feature: 'jev' },
        { kind: 'value', name: 'OMC_JOBS_DIR', feature: 'team-runtime' },
        { kind: 'value', name: 'OMC_LARK_CLI', feature: 'feishu' },
        { kind: 'value', name: 'OMC_MCP_REGISTRY_PATH', feature: 'mcp-registry' },
    ],
    internal: [
        {
            name: 'OMC_ENABLE_TOOLS',
            reason: 'Written through the tool-group list entries in tool-groups.ts, which hold the switch of each group.',
        },
    ],
};
export default file;
