export const bundles = [
    {
        id: 'controlled-browser',
        title: 'Browser for Claude',
        summary: 'Let Claude open web pages, click and type in a Chrome or Firefox kept apart from your own.',
        group: 'browser',
        core: [
            {
                feature: 'browser',
                onBecause: 'Its own Chrome profile starts empty, so Claude has only the logins made in that profile.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'page-recovery',
                without: 'On a blocked page Claude gets no hint to look for an archived copy.',
                startsOff: 'It leads Claude to send the address of the blocked page to archive sites.',
            },
            {
                feature: 'cookie-export',
                without: 'You cannot save the login of one site to a file for the browser.',
                startsOff: 'It writes working login cookies to a file; whoever has the file has the login.',
            },
        ],
        uses: [],
        skills: [
            'browser',
            'blocked-page-recovery',
            'web-dogfood',
        ],
    },
    {
        id: 'phone-calls',
        title: 'Phone calls by Claude',
        summary: 'Let Claude place billed phone calls for you. Needs setup: without a calls.json file no real call is made.',
        group: 'browser',
        core: [
            {
                feature: 'voice-call',
                onBecause: 'The phone tool does not appear without it. With no calls.json no real call is placed.',
            },
            {
                feature: 'tools-voice',
                onBecause: 'It is the tool Claude calls with. Real calls need your own provider account in calls.json.',
            },
        ],
        choices: [],
        addons: [],
        uses: [],
        skills: [],
    },
    {
        id: 'meeting-notes',
        title: 'Meeting notes',
        summary: 'Keep a meeting transcript and let Claude write notes from it. You add the lines; no call is recorded.',
        group: 'browser',
        core: [
            {
                feature: 'meetings',
                onBecause: 'Claude writes the notes, so it gets the text. A round with no new lines is skipped.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'tools-meetings',
                without: 'Claude has no meeting tool; lines are added with omc meet transcript add.',
            },
            {
                feature: 'discord-voice',
                without: 'Speech in Discord voice channels does not reach the transcript.',
                startsOff: 'It needs a Discord bot, Reply to notifications (reply-enabled) and a speech recognizer.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'remote-hosts',
        title: 'Work on other computers over SSH',
        summary: 'Let Claude run commands and edit files on the computers you list, for example your server.',
        group: 'browser',
        core: [
            {
                feature: 'tools-ssh',
                onBecause: 'It reaches the computers on your SSH list and on any list the project keeps in .omc/ssh-hosts.json.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'tools-ssh-files',
                without: 'Claude can change remote files only through shell commands.',
                onBecause: 'It reaches only the folder set for each computer on those lists.',
            },
            {
                feature: 'tools-remote',
                without: 'Claude cannot hand a whole task to OMC on another host.',
                startsOff: 'The other computer must run OMC, and each task there uses its Claude account.',
            },
            {
                feature: 'egress-tunnel',
                without: 'A host without internet access cannot use this computer\'s connection.',
                startsOff: 'It lets the remote host reach the internet through this computer.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'make-media',
        title: 'Create images, sound and video',
        summary: 'Let Claude create images, speech, songs or video. Each kind needs a provider and may cost money.',
        group: 'browser',
        core: [],
        choices: [
            {
                id: 'media-kind',
                title: 'What Claude can create',
                pick: 'any',
                of: [
                    {
                        feature: 'tools-media',
                    },
                    {
                        feature: 'tools-image',
                    },
                    {
                        feature: 'tools-tts',
                    },
                    {
                        feature: 'tools-music',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'video-provider',
                without: 'Video jobs cannot use Letta Cloud; other providers you set still work.',
                startsOff: 'It needs Create video and music (tools-media) and a paid Letta Cloud account. You set it by hand.',
            },
        ],
        uses: [],
        skills: [
            'media-gen',
        ],
    },
    {
        id: 'read-media',
        title: 'Read images, audio and video',
        summary: 'Let Claude use audio and video named in a prompt, or ask a vision model about images and PDF pages.',
        group: 'browser',
        core: [],
        choices: [
            {
                id: 'media-reader',
                title: 'What Claude can read',
                pick: 'any',
                of: [
                    {
                        feature: 'media-understanding',
                    },
                    {
                        feature: 'tools-vision',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'image-downscale',
                without: 'Large PNG images are read at full size, which takes more of the context.',
            },
            {
                feature: 'media-memory',
                without: 'OMC keeps no record of the media files Claude read earlier.',
                onBecause: 'Audio leaves this computer only through a speech service or command that you set.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'desktop-control',
        title: 'Control desktop apps',
        summary: 'Let Claude use the apps on your desktop, by screen and keyboard or through Linux window data.',
        group: 'browser',
        core: [],
        choices: [
            {
                id: 'desktop-route',
                title: 'How Claude reaches the apps',
                pick: 'any',
                of: [
                    {
                        feature: 'computer',
                    },
                    {
                        feature: 'desktop',
                    },
                ],
            },
        ],
        addons: [],
        uses: [],
        skills: [
            'computer-use',
        ],
    },
    {
        id: 'web-search',
        title: 'Search the web',
        summary: 'Let Claude search the web through a search provider you choose. Needs a provider key or address.',
        group: 'browser',
        core: [
            {
                feature: 'tools-web',
                onBecause: 'Search words must go to your provider, which may charge for them.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'tools-x',
                without: 'Claude cannot read or search posts on X.',
                startsOff: 'It needs an xAI key, and xAI charges for each request.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'mcp-servers',
        title: 'Find and check MCP servers',
        summary: 'Find MCP servers, which give Claude extra tools, and let Claude know when a required one is down.',
        group: 'browser',
        core: [],
        choices: [
            {
                id: 'mcp-help',
                title: 'What OMC does with MCP servers',
                pick: 'all',
                of: [
                    {
                        feature: 'mcp-registry',
                        without: 'Nothing is lost: this search has no switch and works anyway.',
                        onBecause: 'It contacts Smithery only when you search for a server or add one.',
                    },
                    {
                        feature: 'mcp-health',
                        without: 'You learn that a required server is not connected only when Claude tries to use it.',
                    },
                    {
                        feature: 'ext-manager',
                        without: 'Servers you seldom use start with every session, like all others.',
                        startsOff: 'You must first mark servers as dormant in a file and run omc setup again.',
                    },
                    {
                        feature: 'mcp-call',
                        without: 'omc mcp tools and omc mcp call refuse to run in the terminal.',
                        startsOff: 'Claude could call servers through Bash, past your permission rules for them.',
                    },
                ],
            },
        ],
        addons: [],
        uses: [],
        skills: [
            'mcp-call',
        ],
    },
    {
        id: 'special-files',
        title: 'Open special file formats',
        summary: 'Let Claude read databases and archives, query JSON and edit config values and text in old encodings.',
        group: 'browser',
        core: [],
        choices: [
            {
                id: 'file-kinds',
                title: 'File kinds',
                pick: 'all',
                of: [
                    {
                        feature: 'tools-sqlite',
                        without: 'Claude has no tool of its own for SQLite databases.',
                    },
                    {
                        feature: 'tools-archive',
                        without: 'Claude must unpack zip and tar files to read them.',
                    },
                    {
                        feature: 'tools-jq',
                        without: 'To filter JSON, Claude must use Bash with the jq program or omc jq.',
                    },
                    {
                        feature: 'tools-path',
                        without: 'Claude cannot change one config value by its address.',
                    },
                    {
                        feature: 'tools-encoding',
                        without: 'Claude has no tool that edits files in old encodings, which the normal edit refuses.',
                    },
                    {
                        feature: 'enable-legacy-office',
                        without: 'The document tool of OMC refuses old .doc, .xls and .ppt files.',
                        startsOff: 'It needs LibreOffice installed on this computer.',
                    },
                ],
            },
        ],
        addons: [],
        uses: [],
        skills: [],
    },
];
export const standalone = [
    {
        feature: 'mobile',
        kind: 'OWN_SERVICE',
        reason: 'Needs the Android or iPhone test tools and a device, emulator or simulator.',
    },
    {
        feature: 'mcp-sdk2',
        kind: 'DEV_ONLY',
        reason: 'Changes only the library inside the OMC tool server; for people who develop or test it.',
    },
    {
        feature: 'webchat',
        kind: 'ONE_COMMAND',
        reason: 'One command copies code for a web chat and applies the answer from the clipboard.',
    },
    {
        feature: 'tools-mermaid',
        kind: 'SINGLE_TOOL',
        reason: 'One tool that draws Mermaid diagrams as text; works after a restart of Claude Code.',
    },
    {
        feature: 'tools-geoip',
        kind: 'SINGLE_TOOL',
        reason: 'One tool that finds the place of an IP address; it downloads its own city database.',
    },
];
