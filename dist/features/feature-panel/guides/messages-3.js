export const guide = {
    bundles: {
        'chat-control': {
            does: 'You answer a Claude session from your phone. Reply to one of its notices, and OMC types your text into that session. A reply of /stop interrupts Claude, and a reply that could not be typed is tried again. You can also answer from any terminal with omc attention reply.',
            when: 'Claude stops and waits while you are away from the computer, and you want to answer from the chat.',
            after: 'Anyone you allow to reply can steer Claude on your computer, so keep that list short. A background program reads your chat while sessions are open. The session must run in tmux or Herdr, programs that keep terminals open. Permission prompts still have to be answered in the session itself.',
            youNeed: 'Chat notifications that already work, OMC installed as a plugin, and tmux or Herdr. Most apps also need a list of the user ids that may reply; a private Telegram chat with your bot does not.',
        },
        'session-channel': {
            does: 'Claude hears about things that happen in other programs. You start the session with omc channel launch and name what it listens to: comments you write in the code, changes in Microsoft 365, or devices in Home Assistant, a smart home system. Each event appears as a message.',
            when: 'Claude should react in the open session when a meeting transcript is ready or when you mark a line of code for it.',
            after: 'Sessions started the usual way get no events; name your sources after --sources when you start one. The start command skips the usual list of approved channels. An event can make Claude work, which uses your limit. The panel cannot turn the sources on. Code comments also need omc watch comments --sink channel.',
            youNeed: 'Channels allowed by your organization, and one source: a git project for code comments; an app registered with Microsoft and a public https address; or a Home Assistant access token and Node.js 22.',
        },
        'mail-to-session': {
            does: 'Claude gets its own mailbox. Mail from people you list appears in the open session, attachments are saved in the project, and Claude can answer in the same thread. OMC reads and sends the mail through himalaya, a mail program that works in the terminal.',
            when: 'You want to send Claude a task or a file by mail and get the answer back in the same thread.',
            after: 'The session must be started with omc channel launch --sources inbox,email. Anyone can write to a mailbox, so mail from people not on your list is dropped, and so is mail that fails the sender check. The tool that answers mail can also post in your chats. Use a separate mailbox, never your main one.',
            youNeed: 'himalaya 3.x, a separate mailbox, a list of allowed senders, and your mail provider\'s id for the sender check (authserv-id). The skill /oh-my-claudecode:agent-mailbox guides you through all of it.',
        },
    },
    features: {
        'reply-enabled': {
            does: 'Your answer in the chat is typed into the Claude session that sent the notice. You use the reply function of the chat app, so OMC knows which session you mean. A small background program, the reply listener, reads the chat while sessions are open.',
            when: 'Claude stopped with a question while you are on the train, and a short answer from your phone would let it go on.',
            example: 'Telegram says that Claude is waiting. You reply to that message: use the second option and run the tests. The session goes on with your text.',
            after: 'People you allow can steer Claude. The session must run in tmux or Herdr, which keep terminals open. Permission prompts cannot be answered this way. Replies are cut at 500 characters. For ntfy, SMS, IRC and some others also add a chat route: see the Docs page below. New settings count after all sessions end.',
            with: [
                { feature: 'notify', why: 'Sends the notices that you reply to.' },
                { feature: 'telegram', why: 'The quickest start: a private chat with your bot needs no list of allowed people.' },
                { feature: 'reply-stop', why: 'Adds /stop, which interrupts Claude instead of typing text.' },
            ],
        },
        'reply-stop': {
            does: 'Claude stops its current work when you reply /stop to a notice. OMC presses the Escape key in that session instead of typing the word. The session stays open and waits for your next message.',
            when: 'A notice shows that Claude is on the wrong track, and you are not at the computer to stop it.',
            example: 'In Telegram you reply /stop to the last notice. The bot answers "Interrupt sent to the session."',
            after: 'Only a reply that is exactly /stop works; a longer text such as /stop please is typed into the session. Files that Claude has already changed stay changed. It needs Reply to notifications and obeys the same list of allowed people.',
            with: [
                { feature: 'reply-enabled', why: 'Carries your /stop to the session; without it nothing happens.' },
                { feature: 'chat-sessions', why: 'Has its own command, /session cancel, for sessions started from the chat.' },
            ],
        },
        'channels-ops': {
            does: 'A chat reply that could not be typed into the session is kept and tried again. The command omc channel also shows whether the listener works, which replies failed for good, and which chats and people it has seen. You can send a failed reply once more.',
            when: 'You answered from your phone, nothing happened in the session, and you want to know where the reply went.',
            example: 'omc channel status --probe shows how many replies wait and which chat app refuses its token. omc channel dead-letters list shows the failed replies.',
            after: 'Retries cover Telegram, Discord and Slack. After five failed tries, within about half a minute, a reply is listed as failed. One that may be partly typed is not repeated. Ids and names of chats and people are saved on this computer. If every chat app refuses its token at the start, the listener stops.',
            with: [
                { feature: 'reply-enabled', why: 'Receives the replies; without it there is nothing to retry.' },
            ],
        },
        attention: {
            does: 'You can answer a waiting session without looking for its window. The command omc attention lists the sessions that need you, and omc attention reply types your text into the one you name. An approval step of an OMC run takes the answer approve or deny.',
            when: 'Five sessions run at once, two of them wait for an answer, and you do not remember in which windows.',
            example: 'omc attention shows a waiting session and its id. omc attention reply <id> "yes, delete the old file" sends the answer.',
            after: 'The list works without this switch; only replies need it. Permission prompts and dialogs are refused: answer them in the session. The session must run in tmux or Herdr and must have sent a notice, and Reply to notifications must be on. A session that ends also disappears from omc mission-board.',
            with: [
                { feature: 'reply-enabled', why: 'Its settings are used to send the reply; without them nothing is sent.' },
                { feature: 'hud', why: 'Its attention element can show in the status line how many sessions wait.' },
            ],
        },
        'chat-sessions': {
            does: 'The chat command /session new starts a Claude session on your computer, in a new tmux window and under a name you choose. You can have up to 8 of them in one chat and switch between them. /approve and /deny answer approval steps of OMC runs, not permission prompts.',
            when: 'You are away from the computer, think of a task, and want Claude to start on it in a session of its own.',
            example: '/session new login-fix --worktree starts a session in a separate copy of the project. Your next messages go to it. /sessions lists all, /session use <name> switches.',
            after: 'Every session uses your Claude limit, and one closed in the chat keeps running in tmux. Anyone on the list of the chat route can start sessions. The route (OMC_REPLY_ROUTES=1) must lead to an open session; new ones start in the same project. Answers to commands come in Telegram, Discord, Slack, Feishu and ntfy.',
            with: [
                { feature: 'reply-enabled', why: 'Reads the chat commands; without it nobody sees them.' },
            ],
        },
        'tools-channels': {
            does: 'Claude can follow a team chat and write in it. A room is a chat that you list in the config file. Its messages are only recorded, so they do not interrupt the session. Claude reads the new ones with the tool room_events and posts with room_send.',
            when: 'Your team discusses a bug in a Slack channel, and Claude should read the discussion and post its result there.',
            example: 'With telegram:-100123 in notifications.reply.rooms, ask Claude: read the room and post a short summary of today\'s fix.',
            after: 'Everyone in the room sees Claude\'s posts, and Claude can post only in the notification chat. Rooms work in Telegram, Discord and Slack; a Discord or Slack room must be that chat. A room needs OMC_ROOM_EVENTS=1 and a chat route (OMC_REPLY_ROUTES=1) to a tmux pane. Only people on the route\'s list are recorded.',
            with: [
                { feature: 'reply-enabled', why: 'Records the messages of the rooms; without it there is nothing to read.' },
            ],
        },
        'voice-telegram': {
            does: 'You can speak your answer instead of typing it. Reply to a Telegram notice with a voice note or an audio file, and OMC turns it into text and types it into the session. The recognition is done by a program or an online service that you choose.',
            when: 'You are out for a walk, and Claude waits for an answer that takes three sentences to explain.',
            after: 'The recording goes to the program in OMC_VOICE_STT_CMD or to the service in OMC_VOICE_STT_URL, which may be outside your computer. If neither is set, the note is dropped and only the log says so. ffmpeg, a sound converter, must be installed. Notes over 2 minutes or 20 MB are dropped.',
            with: [
                { feature: 'telegram', why: 'Sends the notices that you answer by voice.' },
                { feature: 'reply-enabled', why: 'Receives the voice note and types its text into the session.' },
                { feature: 'notify-last-reply', why: 'Needed if Claude should also answer by voice (OMC_VOICE_TELEGRAM_REPLY=1).' },
            ],
        },
        raft: {
            does: 'Claude learns that new messages wait for it in Raft, a program through which agents read and answer messages. OMC starts the helper that comes with Raft. For each signal it types one fixed line into the session, which tells Claude to run raft message check.',
            when: 'Claude takes part in conversations in Raft and should look at a new message without you telling it to.',
            after: 'The signal contains no message text; Claude reads and answers through the raft program. OMC sends no notices to Raft. You need that program, your profile in OMC_RAFT_PROFILE, OMC_RAFT_ALLOWED_USERS=raft-bridge, and a chat route (OMC_REPLY_ROUTES=1) for the platform raft, the chat wake and the sender raft-bridge.',
            with: [
                { feature: 'reply-enabled', why: 'Receives the signals and types the line into the session.' },
            ],
        },
        'follow-through': {
            does: 'A promise such as "I will send it on Friday" ends up on a list instead of being lost in the chat. OMC keeps new messages from the one chat set up for notifications, Claude picks out the promises you made yourself, and you accept or reject each one.',
            when: 'You promise things to people in a chat all day and remember some of them only when they ask.',
            example: 'omc commitments scan looks for promises, omc commitments list shows them, omc commitments accept <id> confirms one and omc commitments done <id> closes it.',
            after: 'Each scan sends the messages to Claude and uses your limit. You start it yourself, and OMC sends no reminders. Accepting a promise posts a confirmation in that chat. It needs Reply to notifications, your user id in notifications.followThrough.ownerId, and the notification chat in followThrough.sources, e.g. tg:123.',
            with: [
                { feature: 'reply-enabled', why: 'Collects the messages; without it there is nothing to scan.' },
            ],
        },
        channel: {
            does: 'Mail, code comments and other events can appear in an open Claude session as messages. You start that session with the command omc channel launch and name the sources it listens to. Sessions started in the usual way get no events.',
            when: 'Something happens in another program, and Claude should react to it without you copying the news into the session.',
            example: 'omc channel launch --sources inbox,homeassistant -- --model sonnet starts Claude with two sources. Everything after the separate -- goes to Claude Code.',
            after: 'The command uses a Claude Code flag for development channels that skips the usual list of approved channels. Channels are a trial feature of Claude Code, and your organization must allow them. Each event adds text to the conversation and can make Claude work. Without --sources only inbox is started.',
            with: [
                { feature: 'channel-inbox', why: 'Source inbox: comments that you write for Claude in the code.' },
                { feature: 'channel-homeassistant', why: 'Source homeassistant: changes of devices in your home.' },
                { feature: 'channel-email', why: 'Source email: mail from a mailbox that you give to Claude.' },
            ],
        },
        'channel-inbox': {
            does: 'Comments that you leave for Claude in the code appear in the open session. The command omc watch comments finds them and puts them in a folder, the inbox. This source takes them from there and passes them to the session.',
            when: 'You work in your own editor and want the Claude session next to it to pick up the comments you mark with AI!',
            example: 'Start omc channel launch in one terminal and omc watch comments --sink channel in another, in the same project. Then write // rename this AI! in a file and save it.',
            after: 'There is nothing to switch on here: the source runs in every session started with omc channel launch, unless --sources leaves out inbox. The session and the watch must be in the same project. A comment that waited for more than a day is put away without reaching Claude.',
            with: [
                { feature: 'watch', why: 'Finds the comments and fills the inbox; without it nothing arrives.' },
                { feature: 'channel', why: 'Must be on before you can start a session with omc channel launch.' },
            ],
        },
        'channel-msgraph': {
            does: 'An open session hears about changes in Microsoft 365. Microsoft Graph, the service that gives programs access to that data, sends a signal to your computer, and Claude gets it as a message. For a meeting transcript Claude also gets the text.',
            when: 'After each Teams meeting Claude should read the transcript and write down the decisions.',
            example: 'omc channel launch --sources inbox,msgraph starts the session. omc msgraph subscribe --resource <resource> --url <address> asks Microsoft to send signals.',
            after: 'While the session runs, a port is open on this computer (OMC_MSGRAPH_PORT), and Microsoft must reach it through a public https address that you provide. You also need an app registered with Microsoft and its secret; omc msgraph validate checks the settings. Subscriptions end after about 3 days unless renewed.',
            with: [
                { feature: 'channel', why: 'Starts the session; name msgraph after --sources.' },
            ],
        },
        'channel-homeassistant': {
            does: 'Claude gets a short line when something changes at home, such as "Hall light: turned on". The changes come from Home Assistant, a system that controls smart home devices. You choose the devices, or whole kinds of devices, that count.',
            when: 'Claude helps you with a home automation, and it should see at once what the automation really does.',
            example: 'With OMC_HA_WATCH_DOMAINS=light,climate, omc channel launch --sources homeassistant reports lights and heating, and nothing else.',
            after: 'Each change adds a line to the conversation and can make Claude work, so choose few devices. If you choose none, nothing is sent. It needs Node.js 22, an access token in HASS_TOKEN, and HASS_URL if the address is not homeassistant.local:8123. Changes of one device within 30 seconds of the last report are skipped.',
            with: [
                { feature: 'channel', why: 'Opens a session to events; name homeassistant after --sources.' },
                { feature: 'tools-homeassistant', why: 'Lets Claude also read the devices and control them.' },
            ],
        },
        watch: {
            does: 'You give Claude tasks from your own editor. The command omc watch comments looks for comments that begin or end with AI! (do this) or AI? (answer this). It types them into the terminal of a session, or sends them through omc channel.',
            when: 'You read code, see three things to fix, and want to mark them on the spot instead of describing each place to Claude.',
            example: 'omc watch comments --pane %3 sends to the session in tmux pane %3. Write # handle the empty list AI! in a file, save it, and Claude gets the comment with its place in the code.',
            after: 'The switch only allows the command: start it in a git project and leave it running. Claude is asked to act on a comment, then delete it. Each one is sent once, only from uncommitted lines. AI must be in capitals; plain AI is not sent alone, only as a note. Text files such as .md are not read.',
            with: [
                { feature: 'channel-inbox', why: 'Passes the comments to the session when you use --sink channel instead of tmux.' },
            ],
        },
        email: {
            does: 'Claude can have its own mailbox. OMC looks for new mail, lets through only the senders you list, checks that the sender is real and saves attachments in the project. Claude\'s answer goes to that sender, in the same thread.',
            when: 'A task reaches you by mail, and forwarding it to Claude would be quicker than opening a terminal.',
            example: '/oh-my-claudecode:agent-mailbox setup goes through the mail program, the sender check and the list of senders, and shows the command that starts the session.',
            after: 'This switch alone reads nothing: start the session with omc channel launch --sources inbox,email. Without OMC_EMAIL_AUTHSERV_ID for the sender check, or without email:you@example.com in OMC_CHANNEL_ALLOWED_SENDERS, all mail is dropped. Answers need OMC_CHANNEL_MESSAGE_TOOL=1. himalaya 3.x must be installed.',
            with: [
                { feature: 'channel-email', why: 'Brings the mail into the session; you need both.' },
                { feature: 'channel', why: 'Allows omc channel launch, the command that starts such a session.' },
                { feature: 'mail-trigger', why: 'Starts a separate run for each mail instead of using the open session.' },
            ],
        },
        'channel-email': {
            does: 'New mail appears in the open session as a message with the sender, the subject and the text. You turn this on by naming the source email in the command that starts the session.',
            when: 'You leave a session open for the day and want to send it tasks by mail while you are out.',
            example: 'omc channel launch --sources inbox,email starts a session that gets both mail and code comments.',
            after: 'Only one session at a time reads the mailbox. Another session does not get the mail while the first one runs. The very first time, only mail from the last 60 minutes is passed on. After that, mail that comes while no session is open waits for the next one. Automatic mail such as newsletters is dropped.',
            with: [
                { feature: 'email', why: 'Allows reading the mailbox; without it the source email is unknown.' },
                { feature: 'channel', why: 'Gives you the start command in which you name the source email.' },
                { feature: 'mail-trigger', why: 'By default it takes the mail, and the open session does not get it.' },
            ],
        },
        'mail-trigger': {
            does: 'Each mail from a sender you trust gets its own short Claude run, apart from the open session. The run reads the mail and writes a short answer for you. The answer is saved in a file and can also go to your Telegram or Discord bot.',
            when: 'You want a short summary of each new mail on your phone, while the open session works on something else.',
            after: 'Each accepted mail costs a Claude run and skips the open session, unless delivery is set to inject. The sender gets no answer. The run cannot change files. It works only while a session with the source email is open. It needs trigger.json with allowedSenders and maxAgeMinutes and, by default, the mailauth package.',
            with: [
                { feature: 'channel-email', why: 'Reads the mailbox; the trigger works only inside this source.' },
                { feature: 'telegram', why: 'Can bring you the answers, with deliver set to true in trigger.json.' },
            ],
        },
    },
    options: {
        OMC_CHANNEL_MEDIA: 'For a screenshot or a PDF sent from your phone. Up to 5 files per message land in .omc/inbox of the project: images to 8 MB, PDF and MP4 to 20 MB. Other types are dropped; audio needs a speech recognizer. Long notices are split, not cut.',
        OMC_REPLY_CARRY_CURSORS: 'For people with chat routes who also write when no session is open. Normally those messages are skipped. With this on they are typed in later, so an old instruction can arrive when it no longer fits. Covers Telegram, Discord and Feishu.',
        OMC_REPLY_INCLUDE_PREFIX: 'On by default, so Claude can tell a chat reply from what you type yourself. Turn it off if a reply must arrive without the mark, for example one that starts with a slash command.',
        OMC_REPLY_ROUTES: 'People you list can steer a session without replying to a notice. Replies in docs/NOTIFICATIONS.md says what a route needs. By default the bot must be mentioned; set activation to always for SMS and IRC. One bad route stops all.',
        OMC_CHANNEL_GROUP_PERSONA: 'For a QQ chat that wants to talk to Claude. Each message from an allowed person is a Claude run on your limit, up to 50 a day per chat. Claude has no tools there and reads none of your files. Notice replies and routes work as before.',
        OMC_ROOM_EVENTS: 'For a team chat that Claude should follow without being interrupted. The newest 50 messages of each room in notifications.reply.rooms are kept. Claude reads them with Chat rooms for Claude (tools-channels). It needs OMC_REPLY_ROUTES=1.',
        OMC_VOICE_REWRITE: 'For voice answers in Telegram. A small model rewords the answer as natural speech, one extra Claude call each time. Without it, fixed rules read a web address as "link" and only name code blocks. Needs OMC_VOICE_TELEGRAM_REPLY=1.',
        OMC_VOICE_TELEGRAM_REPLY: 'For talking with Claude by voice. It works for 10 minutes after your last voice note. It needs OMC_NOTIFY_LAST_REPLY=1, ffmpeg and a program that speaks: say on macOS, espeak-ng on Linux, or your own in OMC_VOICE_TTS_WAV_CMD.',
        OMC_CHANNEL_MESSAGE_TOOL: 'Turn it on if Claude should answer mail. The same tool can also send texts and project files to the chats set up for notifications, so data can leave your computer. It exists only in sessions started with omc channel launch.',
        OMC_MSGRAPH_TRANSCRIPT_RETRY: 'For transcripts that are not ready when the signal comes. OMC tries again after 30 seconds, 2 minutes and 10 minutes. Without it there is one try, and Claude is told that the transcript could not be fetched.',
        OMC_EMAIL_SKIP_ATTACHMENTS: 'Normally attachments are saved in the project, in .omc/email. Turn this on if you do not want files sent by others on your disk, or if only the text of the mail matters.',
        OMC_EMAIL_TRUST_FROM: 'Leave it off if you can. The sender address of a mail is easy to fake: with this on, anyone who knows an allowed address can give Claude tasks. Its only use is a mail provider that adds no check result for OMC_EMAIL_AUTHSERV_ID.',
    },
};
