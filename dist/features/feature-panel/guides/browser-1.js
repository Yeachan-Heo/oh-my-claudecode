export const guide = {
    bundles: {
        'controlled-browser': {
            does: 'Claude can use a website the way a person does: open a page, click, type and look at the result. It works in a Chrome with its own data folder, so your everyday tabs and logins stay out of reach. You can choose Firefox instead.',
            when: 'Claude changed the contact form on your website, and you want it to fill the form in and check that sending works.',
            after: 'The browser shows no window unless you change that in its profile. What Claude reads goes to the model, and a page can hold orders for Claude. Restart Claude Code to load the browser. Off at first: Find copies of blocked pages, which sends page addresses to archive sites, and Save one site\'s login to a file.',
            youNeed: 'Node.js 22 or newer with npx, and Chrome. Chromium, Brave, Edge and Opera may work too. For Firefox: an installed Firefox that is not the Snap package.',
        },
        'phone-calls': {
            does: 'Claude can ring a number, talk with the person about a task you give it and report what was said. The call goes through your account at Twilio, Telnyx or Plivo, companies that place calls for programs. Only with Twilio does Claude hear the answers.',
            when: 'You want to know whether a restaurant has a free table tonight, and you are in the middle of other work.',
            after: 'The provider bills every call, and Claude\'s answers use your model quota. The other person\'s words go to the provider and to Claude. Without calls.json OMC only pretends to call. Until you change defaultPolicy in that file, Claude says only lines you order. The tool appears in the next Claude Code session.',
            youNeed: 'An account and number at Twilio, Telnyx or Plivo, its key as an environment variable, a public https address that leads to this computer, and ~/.claude/.omc/voice/calls.json (see docs/TOOLS.md).',
        },
        'meeting-notes': {
            does: 'OMC keeps what was said in a meeting as text. Every five minutes Claude turns it into notes with participants, decisions, tasks and risks. The lines come from you or from Claude; OMC does not listen to your call.',
            when: 'You type the main points while people talk, and want a list of decisions and tasks when the call ends.',
            after: 'No notes are written until you run omc meet transcript start with a name for the meeting. Each round of notes sends the text to Claude and uses your quota. The files stay in ~/.claude/.omc/meetings until you delete them. Speech from Discord stays off, because it needs a bot and more setup.',
            youNeed: 'The claude program in your terminal, and a terminal that stays open during the meeting.',
        },
        'remote-hosts': {
            does: 'Claude gets tools to run commands on another computer and to read, change and search files there. They use SSH, the usual secure way to log in to a server. You give each computer a short name in OMC\'s list, and Claude uses that name.',
            when: 'Your website on a server shows an error, and you want Claude to read the log there and correct the settings.',
            after: 'Commands run with the rights of the account you list, so Claude can change or delete things there. The list is not a fence: Claude may still run ssh in its ordinary shell. File tools stay inside the folder set with --root. Handing over whole tasks and sharing your internet connection stay off.',
            youNeed: 'The ssh program, a login by key without a password question, and each computer added with omc ssh add <name> <host> --root <folder>. To edit files, the other computer needs python3.',
        },
        'make-media': {
            does: 'Claude makes a picture, a spoken recording, a song or a short video from your description and puts the file in the project. You choose which kinds to turn on. The work is done by an outside service such as OpenAI, Google, fal or Letta Cloud.',
            when: 'A project page needs a picture, a spoken introduction and a short tune, and you want to describe them instead of searching for them.',
            after: "Most services bill each request, including results you do not like. Your description, and any picture you want edited, goes to the service. Keys are environment variables that you set yourself. Video and music tools appear only with a provider in ~/.claude/.omc-config.json, or Letta's variables for video.",
            youNeed: 'An account and key for each kind: pictures (OpenAI, Gemini, OpenRouter or Alibaba), speech (OpenAI or xAI), songs (Letta Cloud), video (fal or Letta Cloud).',
        },
        'read-media': {
            does: 'You name a recording or a video in your message, and Claude gets its spoken text or a sheet of pictures from it. Ask a model about images and PDFs does something else: another AI model tells Claude what is in an image or on a PDF page. You choose one or both.',
            when: 'A colleague sent a voice message and a screen recording of a bug, and you want Claude to work from them.',
            after: 'Images and PDF pages for the other model leave this computer, and that service bills them. Audio leaves it only if you set a speech service. Large PNG files may open as smaller copies (never in auto mode), so small text can be unreadable. OMC also keeps the text it gets from media files in the project.',
            youNeed: 'For audio: whisper, parakeet-mlx or a speech service. For video: ffmpeg. For images and PDF pages: a model that sees pictures in your OMC provider profile.',
        },
    },
    features: {
        browser: {
            does: 'Claude gets tools to open web pages, read them, click and type. OMC uses the browser makers\' own connectors: Google\'s for Chrome, Mozilla\'s for Firefox. A profile, a named set of browser settings and logins, decides which browser runs.',
            when: 'A page builds its content with scripts, so a plain download is empty and Claude has to see the page as a visitor does.',
            example: 'Ask: open http://localhost:3000, sign in with the test account and tell me what breaks. Claude clicks through the pages and reports.',
            after: 'The standard profile shows no window and keeps its logins in ~/.omc/browser/omc; all sessions share its Chrome. A profile in attach mode gives Claude your own running browser with its logins. Restart Claude Code after turning this on, and turn it on again after a plugin update. Firefox from Snap is refused.',
            with: [
                { feature: 'page-recovery', why: 'When a site blocks a download, Claude first looks for an archived copy.' },
                { feature: 'cookie-export', why: 'Saves one site\'s login to a file that a browser profile can load.' },
            ],
        },
        'page-recovery': {
            does: 'When a site refuses a page that Claude tries to download, OMC points Claude to a script that looks for saved copies on archive.org and archive.today. Claude can then read the page as it was on a given day and quote it with that date.',
            when: 'Claude says that an article returned error 403 or a robot check, and you still need what it says.',
            example: 'An article gives error 403. Claude asks whether it may search the archives, finds a copy from 1 August and quotes it with that date.',
            after: 'The page address goes to archive.org, archive.today and, with JINA_API_KEY, Jina. The hint tells Claude to ask you first. If you agree, the script may also send up to six requests to the blocked site. Addresses with ? or # are refused by default. Copies may be old or missing. Only WebFetch downloads trigger the hint.',
            with: [
                { feature: 'browser', why: 'The last resort when no archive has a copy: Claude opens the page itself.' },
            ],
        },
        'cookie-export': {
            does: 'A script copies the cookies of one site from a browser profile to a file. Cookies are small records that keep you signed in. A profile of the controlled browser can load the file, so Claude starts on that site already signed in.',
            when: 'Claude should test pages behind a login, and you do not want to sign in by hand in its browser each time.',
            example: 'node ~/.claude/plugins/cache/omc/oh-my-claudecode/<version>/scripts/cookie-export.mjs --browser firefox --profile <dir> --domain example.com prints the path of the file and the number of cookies.',
            after: 'Whoever gets the file can use the login until it expires. Your everyday profile is refused; use a separate one. Chrome cookies are read only on Linux; Firefox session cookies are not exported. Loading the file (storageState) runs Playwright. It needs better-sqlite3 and, in a plain terminal, OMC_COOKIE_EXPORT=1.',
            with: [
                { feature: 'browser', why: 'A profile with storageState set to this file starts signed in.' },
            ],
        },
        'voice-call': {
            does: 'OMC can place phone calls and receive the phone company\'s messages about them. You describe your account in ~/.claude/.omc/voice/calls.json. With Twilio, every caller hears a busy signal, and only your own number is then called back.',
            when: 'You are away from the computer, ring the Twilio number, and OMC calls you back so that you can talk to Claude.',
            example: 'calls.json for Twilio, token in OMC_TWILIO_AUTH_TOKEN: {"provider":"twilio","accountId":"AC...","from":"+15555550100","publicBaseUrl":"https://calls.example.com"}. The Docs page lists all fields.',
            after: 'Real calls cost money. This switch alone gives Claude no tool. The phone company must reach this computer over public https. For callbacks add ownerNumber and defaultPolicy safe-read-only or owner, and keep omc voice serve running: at most 5 an hour, 20 a day, and no other calls meanwhile. Text is saved in calls.jsonl.',
            with: [
                { feature: 'tools-voice', why: 'Gives Claude the tool that places the calls.' },
            ],
        },
        'tools-voice': {
            does: 'Claude rings a number with a task from you, can say a line you give it, end the call and write a report. On a Twilio call it also hears the other person and can answer within the task.',
            when: 'The dentist\'s office takes appointments only by phone, and you want Claude to ask for the next free time.',
            example: 'Ask: call the garage and find out whether my car is ready. Claude steers the call, ends it and saves a report in a file.',
            after: 'Phone call service must be on and calls.json filled in. With Telnyx and Plivo the other person\'s words are not captured. With the default policy none, Claude says only lines you order; safe-read-only or owner lets it answer by itself. While it answers, it has no other tools, so it cannot look anything up.',
            with: [
                { feature: 'voice-call', why: 'Required: without it Claude does not get the tool.' },
            ],
        },
        meetings: {
            does: "omc meet keeps what was said, line by line, with the speaker's name. You or Claude add each line, or Discord voice if you set it up. While omc meet transcript start runs, Claude writes a notes file every five minutes and at the end: participants, decisions, tasks and risks.",
            when: 'You lead a weekly call, and afterwards somebody has to send round what was decided.',
            example: 'Run omc meet transcript start weekly in one terminal. In another: omc meet transcript add weekly Anna "We ship on Friday". The notes list it under Decisions.',
            after: 'Each round of notes is a Claude run that uses your quota; it reads only the newest 60 KB of the transcript. It needs the omc and claude commands, not the plugin. omc meet join only opens a Teams or Zoom call; it needs playwright, which you install. Files stay in ~/.claude/.omc/meetings until you delete them.',
            with: [
                { feature: 'tools-meetings', why: 'Claude can add lines and read the notes from the chat.' },
                { feature: 'discord-voice', why: 'Fills the transcript with speech from a Discord voice channel.' },
            ],
        },
        'tools-meetings': {
            does: 'From the chat, Claude can add a line with the name of the speaker to a meeting transcript, count the lines, read the notes written so far and end the meeting.',
            when: 'During a call you tell Claude in the chat who said what, and it should end up in the meeting notes.',
            after: 'This tool writes no notes: omc meet transcript start does that, and you run it in a terminal. Claude gets the tool only when Meeting transcripts and notes is on, from the next Claude Code session.',
            with: [
                { feature: 'meetings', why: 'Required: it keeps the transcript and writes the notes.' },
            ],
        },
        'discord-voice': {
            does: 'Your Discord bot sits in a voice channel, turns the speech of the people you list into text and adds it to a meeting transcript. You call it in with /vc join in Discord and send it away with /vc leave.',
            when: 'Your group holds its weekly talk on Discord and wants a written record of it.',
            after: 'Voices go to your speech recognizer. Set OMC_DISCORD_VOICE_CHANNELS and OMC_DISCORD_VOICE_FOLLOW; empty lists mean none. Only people allowed to reply (OMC_REPLY_DISCORD_USER_IDS) may use /vc. It needs tmux or Herdr, Node.js 22.12 and Discord packages OMC does not install. Restart the reply listener after a change.',
            with: [
                { feature: 'meetings', why: 'Required: it stores the speech; notes need its start command.' },
                { feature: 'reply-enabled', why: 'Required: the bot runs inside its background program.' },
                { feature: 'discord', why: 'Its bot token is used here too; a webhook is not enough.' },
            ],
        },
        'tools-ssh': {
            does: 'Claude runs a command on another computer and reads what it prints. You add each computer once under a short name. On the first contact OMC notes its system and shell, so that Claude writes commands that work there.',
            when: 'A program works on your laptop and fails on the server, and Claude should compare the two.',
            example: 'Run omc ssh add shop example.com --user deploy, then ask: is the disk on shop full? Claude runs df -h there and answers.',
            after: 'Commands have all the rights of the account used. A command stops after 60 seconds, or after up to 10 minutes if Claude asks for more, and cannot wait for typed answers. Unknown or changed computer keys are refused; omc ssh add --trust-host accepts one only when adding a computer. Login must work without a password.',
            with: [
                { feature: 'tools-ssh-files', why: 'Claude edits files there without building shell commands.' },
                { feature: 'tools-remote', why: 'Hands over a whole task instead of single commands.' },
            ],
        },
        'tools-ssh-files': {
            does: 'Claude works with files on another computer much as with local ones: it reads them, replaces a piece of text, writes new files and searches. You set one folder for each computer with --root, and OMC refuses paths outside it.',
            when: 'The settings of your website exist only on the server, and you want one value changed there.',
            example: 'Run omc ssh add app example.com --root /srv/app, then ask Claude to raise the upload limit in config/site.conf on app.',
            after: 'A change is saved on the other computer at once, and OMC keeps no earlier version. A computer added without --root is refused. The other side needs python3 and a Unix-like shell. Files that belong to another account cannot be changed unless you log in as root, and writing inside .git is refused.',
            with: [
                { feature: 'tools-ssh', why: 'Runs commands there, for example a restart after an edit.' },
            ],
        },
        'tools-remote': {
            does: 'Claude sends a task over SSH, a second Claude works on it on the other computer, in a folder you allowed there, and the answer comes back to your session. With a named group of computers, OMC takes the first one with a free place.',
            when: 'The full test run needs the strong computer under your desk, and you are working on a laptop.',
            after: 'Each task uses the other computer\'s Claude account. Add it here with omc ssh add; there it needs a key line from omc remote grant and the folder in remote-workspaces.json. By default nobody there approves actions, so edits can be refused. A task may run 10 minutes, or up to an hour if Claude asks.',
            with: [
                { feature: 'tools-ssh', why: 'For single commands on a computer that does not run OMC.' },
            ],
        },
        'egress-tunnel': {
            does: 'A server without a working way to the internet opens https sites through your computer. The command omc egress-tunnel starts a small relay here and keeps an SSH connection to the server open; the server\'s requests go out from your side.',
            when: 'A server cannot download packages because its network blocks the site, and your laptop can reach it.',
            example: 'omc egress-tunnel --ssh-host myserver --local-port 18080 prints a line that starts with export HTTPS_PROXY. Run that line on the server.',
            after: 'The relay asks for no password: any program on the server that reaches the port can use your connection. Only https (port 443) to public addresses works. This switch only allows the command; you start it in a terminal and it runs until you stop it.',
            with: [],
        },
        'tools-media': {
            does: 'Claude orders a video or a piece of music from a service and goes on working while it is made. It can ask how the job is going, and the finished file is saved in the project. If a service refuses the job, OMC can try the next one on your list.',
            when: 'You need a short clip for a product page, and making it takes several minutes.',
            after: 'Each job is a paid request. The tools appear after you set a provider in the media section of ~/.claude/.omc-config.json (fal with FAL_KEY, a gateway or your program), or for video the Letta variables. A file over 16 MB is not saved, though paid; the job only says where it is. maxMb in that section raises the limit.',
            with: [
                { feature: 'video-provider', why: 'Adds Letta Cloud as a service for videos.' },
                { feature: 'tools-music', why: 'Makes songs with Letta Cloud and waits for the finished file.' },
            ],
        },
        'tools-image': {
            does: 'Claude turns a description into a picture, or changes pictures you point it to, and saves the result in the project. It can also build an animated GIF from PNG files and split a GIF into frames, which needs no outside service.',
            when: 'Your app needs a picture for an empty list, in the style of the two you already have.',
            example: 'Ask: draw a flat blue icon of a paper boat on white. Claude saves the picture in .omc/artifacts/images and gives you its path.',
            after: 'The service bills each request and receives your text and the pictures to edit. Set OMC_IMAGE_PROVIDER, OMC_IMAGE_MODEL and the key of the service; without them each request fails. Claude gets the path of the file and sees the picture only if it opens it. The GIF tools replace files that have the same name.',
            with: [],
        },
        'tools-tts': {
            does: 'A speech service reads a text aloud, and Claude saves the recording in the project. You can choose the voice. If the first service is not set up or fails, OMC tries the next one.',
            when: 'You want a spoken introduction for a video, or a long summary to listen to on a walk.',
            example: 'Ask: read docs/intro.md aloud and save it as audio/intro.mp3. Claude reports the path and size of the file.',
            after: 'The text goes to the service, which bills it. Set OMC_TTS_API_KEY and OMC_TTS_MODEL for OpenAI, or XAI_API_KEY for xAI. A text can have up to 15000 characters, with OpenAI 4096. The target folder must already exist in the project, and an MP3 or WAV file with the same name is replaced.',
            with: [
                { feature: 'tools-telegram', why: 'Claude can send the recording to your Telegram chat.' },
            ],
        },
        'tools-music': {
            does: 'Claude describes a song to Letta Cloud, a paid AI service, and saves the result as an MP3 file in the project. The description can name the style, mood, instruments and lyrics, or list the parts of the song and their lengths.',
            when: 'Your holiday video needs a calm guitar tune that lasts exactly 40 seconds.',
            after: 'Each song uses your Letta organization\'s paid credits. Claude waits for it, up to 15 minutes. The folder must exist, and an MP3 with the same name is replaced. It needs LETTA_BASE_URL and LETTA_API_KEY in your shell or user settings; an address set only by the project is refused.',
            with: [
                { feature: 'tools-media', why: 'Makes music in the background, with other services.' },
            ],
        },
        'video-provider': {
            does: 'Video jobs go first to Letta Cloud, a paid AI service, and only then to other services you set up. Claude can then also choose the length, the resolution and the shape of the picture.',
            when: 'You already pay for Letta Cloud and want an upright eight-second clip from it.',
            after: 'This panel cannot switch it on. Set OMC_VIDEO_PROVIDER=letta, LETTA_BASE_URL and LETTA_API_KEY yourself. Each video is a paid job, and your description goes to Letta. A length or resolution that the chosen model does not offer is refused before anything is paid.',
            with: [
                { feature: 'tools-media', why: 'Required: it gives Claude the tool that starts videos.' },
            ],
        },
        'media-understanding': {
            does: 'Write the name of a recording or a video in your message, and Claude can use it. From sound it gets the spoken words as text. From a video it gets one sheet with 16 pictures, and it can ask for a single picture at a chosen time.',
            when: 'A customer sent a voice message, and you want its requests turned into a task list.',
            example: 'Write: turn @voice/customer.m4a into a task list. The spoken text is added to your message before Claude answers.',
            after: 'With OMC_VOICE_STT_URL set, sound goes to that address. Your message waits until the files are read, at most 110 seconds. Sound needs whisper, parakeet-mlx or your own recognizer; video needs ffmpeg. The limit is three files a message, sound up to 20 MB, video up to 50 MB. Works only with the OMC plugin.',
            with: [
                { feature: 'tools-vision', why: 'For images and PDF pages, which are not read here.' },
            ],
        },
        'tools-vision': {
            does: 'Claude sends a picture or chosen PDF pages to another AI model and gets an answer in words. It can add a question, such as what an error window says. The model comes from your provider profile, the OMC file that lists the AI services you use.',
            when: 'Your main model reads only text, and the task comes with a screenshot or a scanned letter.',
            after: 'The file leaves your computer, and the service bills the request. The profile needs an extra model with vision: true; OMC_VISION_MODEL picks one of several. Files can have up to 20 MB: PNG, JPEG, WebP, GIF, or 20 pages of a PDF. PDFs also need the npm package pdf-lib and a model with the Anthropic interface.',
            with: [
                { feature: 'vision-bridge', why: 'Does this by itself when Claude opens an image its model cannot see.' },
            ],
        },
        'image-downscale': {
            does: 'When Claude opens a large PNG from the project, it gets a copy with at most 768 pixels on the longer side. The picture then uses less of the context, the amount of text and images Claude can hold at once. A note gives Claude the original path and both sizes.',
            when: 'Claude looks at many full-screen screenshots in one session, and the conversation fills up fast.',
            after: 'Small text can become unreadable; OMC_IMAGE_MAX_PX sets a larger size. No copy is made in auto permission mode, in WSL, under a company policy, outside git, in a session started in a subfolder, or if your settings have a deny or ask rule for Read. Other image formats stay as they are. Works only with the OMC plugin.',
            with: [],
        },
        'media-memory': {
            does: 'When Claude opens an image, OMC saves the text in it together with its type and size. For sound and video it saves the length and, if you set a speech service, the spoken words of sound files. Claude can look this up later in the project.',
            when: 'Early in a long session Claude opened a scanned invoice, and an hour later you ask for its total.',
            example: 'In a terminal, omc media-memory add scan.png --session <id> saves a file without opening it in the chat and prints its short code, such as media:1a2b3c4d.',
            after: 'With OMC_VOICE_STT_URL set, sound goes to that address. Text in images needs the program tesseract, sound and video need ffprobe; without them that part stays empty. Opening a media file can take up to 30 seconds. Claude gets the lookup tool in the next session. Automatic saving works only with the OMC plugin.',
            with: [
                { feature: 'media-understanding', why: 'Reads sound and video at once when you name them in a message.' },
            ],
        },
    },
    options: {
        'voice-calls:defaultMode': 'For Twilio users who find the pauses in calls too long. Twilio adds about 0.07 USD a minute, and you must accept its AI features addendum in its console. Restart Claude Code afterwards. Calls through other providers stay in the normal mode.',
        OMC_DISCORD_VOICE_AUTOJOIN: 'For groups that forget to type /vc join. The bot comes in when a person from OMC_DISCORD_VOICE_FOLLOW enters an allowed channel, and the speech of the people on that list then goes to your speech recognizer.',
        OMC_MEDIA_ASK_REMOTE: 'For people who set a remote OMC_VOICE_STT_URL for other uses. Recognizers on this computer still read the files. It does not cover a command in OMC_VOICE_STT_CMD, voice notes, meetings, calls or media memory.',
        OMC_MEDIA_REMOTE: 'It matters only while OMC_MEDIA_ASK_REMOTE=1. Turn it on when your recordings may go to the address in OMC_VOICE_STT_URL, for example because this computer has no recognizer of its own.',
        OMC_MEDIA_VIDEO_SPEECH: 'For talks, lessons and screen recordings with a voice. At most 10 minutes of sound are read, and your message waits longer. Claude also gets a tool to read a chosen part of a video. The sound may go to the speech service you set.',
        OMC_MEDIA_RECALL: 'For sessions with many pictures or recordings of one subject. When other files have saved text, each new or changed file starts a paid call to a small Claude model, which gets its name and that text. It needs media memory.',
    },
};
