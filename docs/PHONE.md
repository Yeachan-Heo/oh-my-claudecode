# Phone

The phone lets you call a phone number and talk with a Claude Code session on your computer. The session answers
in the middle of the call: it can read files, run commands and work on the project while you talk to it. Your speech
goes to speech recognition, the session answers, and the answer is read aloud with a voice you chose.

The phone is off by default. OMC does not need Python, Docker or any phone account to work without it. You switch it
on only when you want it.

## What it needs

- **Accounts:** a paid Twilio account with a voice-capable phone number, an OpenAI API key (speech recognition), a Fish
  Audio API key and the id of a voice, and a LiveKit Cloud project (its address, API key and API secret). With the model `claude-api` you also need an Anthropic API key (see [Models](#models)).
- **Twilio geographic permissions:** the country of your phone must be on in the Geo permissions of your Twilio account.
  A trial account may call only verified numbers.
- **Python 3.12 to 3.14** on the `PATH`. Setup looks for `python3.14`, `python3.13`, `python3.12` and `python3`.
- **Claude Code 2.1.345 or newer**, logged in with your account. Older versions are refused.
- **Linux.** This is the platform the phone is checked on. macOS and WSL2 are not verified for this version. Windows
  without WSL2 is refused.
- **External models enabled in OMC.** Setup and start refuse when external models are disabled, because the phone
  uses OpenAI and Fish Audio.

## Setup, step by step

Turn the phone on for the shell in which you run OMC:

```sh
export OMC_PHONE=1
omc phone setup
```

Setup asks for what it cannot find. A value from the environment is used without asking:

| Question | Environment variable that answers it |
|---|---|
| Twilio Account SID (starts with `AC`) | none |
| Twilio Auth Token (typed hidden, unless set in the environment or already in secrets.env) | `OMC_TWILIO_AUTH_TOKEN` |
| LiveKit server address (`wss://...`) | `LIVEKIT_URL` |
| LiveKit API key and secret (typed hidden) | `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` |
| OpenAI API key (typed hidden) | `OPENAI_API_KEY` |
| Anthropic API key (typed hidden, unless set in the environment or already in secrets.env; asked only when `phone.model` is `claude-api`) | `ANTHROPIC_API_KEY` |
| Fish Audio API key (typed hidden) | `OMC_FISH_API_KEY` |
| Twilio number to call from, when the account has several | none |
| Your own phone number, in the international form (`+48...`) | none |
| Language of the spoken answers (`pl-PL` or `en-US`) | none |
| Fish Audio voice id | none |
| Working folders of the session, separated by commas, as absolute paths. They are not a barrier, see "What the session may do" | none |
| Save the text of calls, yes or no. An empty answer means no, which is the default | none |

Then setup does the following, in this order:

1. **Trust.** It creates the session folder and checks that Claude Code trusts it. If the folder is not trusted, setup
   prints the command `cd <folder> && claude`. Run it once, accept the trust question, quit Claude Code and press Enter
   in setup.
2. **Python packages.** It builds a private virtual environment with pinned versions of the packages the voice process
   needs. This takes a few minutes the first time.
3. **Keys and settings.** It writes the keys to a file that only you can read and the other settings to `calls.json`.
4. **Twilio trunk.** It creates a SIP trunk named `omc-phone` that connects Twilio to LiveKit.
5. **Summary.** It prints where the keys are stored, whether the account is a trial account, and the cost lines below.

Setup changes nothing until every question is answered. A refusal in the middle rolls back what it already wrote. Running
setup again does not create a second trunk or a second install: it keeps the stored values, except the ones taken from the
environment, and asks only for what is missing. It refuses to run during a call, and while the trunk of a failed first setup is not removed (see [Removing the phone](#removing-the-phone)).

Start the voice process, then place a first call:

```sh
omc phone start
omc phone call
```

`start` starts the voice process in the background and checks the session. If the session cannot answer, `start` prints
the reason and exits with code 3 (see "Why a call does not start" below). The voice process keeps running until you stop
it, so you do not start it again for each call.

## Changing settings and updating

The settings are the `phone` object of `calls.json`, in `.omc/voice/` of the Claude config directory (`CLAUDE_CONFIG_DIR`, by
default `~/.claude`), outside the phone folder. Change them there. Setup asks only for what is missing and keeps the saved
settings. The exception is a value taken from the environment (see the table above): it replaces the saved key or LiveKit address. Setup asks for the LiveKit key and secret when the address moves onto a loopback address that is not your own LiveKit (see [Your own LiveKit](#your-own-livekit)), also when it moves from another loopback address; there you type the pair. When the address moves off a loopback address, setup asks too, and Enter keeps the pair stored in `secrets.env`. Setup asks because that pair may be the loopback server's own, so its value is not shown. When the address does not move, the first setup included, setup takes the stored pair and asks only when there is none, so a loopback server that omc did not install keeps using the pair in `secrets.env`. The environment sets the pair whenever it has it, except for your own LiveKit (see below). Setup sees a move only when `LIVEKIT_URL` in the environment names an address other than the `livekitUrl` in `calls.json`. After you edit `livekitUrl` in `calls.json` by hand, setup sees no move and keeps the stored pair; for that run, set `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` in the environment. Your own LiveKit (`livekit install`) always uses `livekit/keys.json`: setup asks nothing there and ignores the environment pair.
The voice process reads them as follows:

- The voice settings, the owner number and `storeText` apply to the next call. `omc phone call` writes them to the phone
  folder before it dials, and `omc phone start` does the same when the voice process runs already.
- A change of `session.*`, `directories`, `journal`, `ownerName`, `addressForm` or the language makes the next `omc phone start`
  or `omc phone call` replace the waiting session with a new one. The new session does not remember earlier calls and takes
  longer to answer the first time.
- The port, the LiveKit address and the keys in `secrets.env`: the voice process reads them when it starts. After a change,
  run `omc phone stop`, then `omc phone start`.

**SIP password.** Setup makes the password of the SIP trunk the first time and keeps it in `secrets.env` as
`OMC_PHONE_SIP_PASSWORD`. Running setup again keeps that password. To get a new one, remove the `OMC_PHONE_SIP_PASSWORD`
line from `secrets.env` and run `omc phone setup`: setup makes a new password, gives it to the Twilio credential and creates
the LiveKit trunk again with it. Setup restarts the voice process if it runs.

**Twilio edge and destination country.** Setup does not ask for these two settings. Put them in the `phone` object of
`calls.json`, then run `omc phone setup`, which makes the trunks again with them:

- `twilioEdge`, for example `frankfurt`: a Twilio SIP edge. Setup puts it into the domain of the Twilio trunk that LiveKit
  dials, so `omc-phone-....pstn.twilio.com` becomes `omc-phone-....pstn.frankfurt.twilio.com`. Without it, OMC names no edge and
  the domain is the one Twilio gives the trunk. OMC does not check the name against the edges of Twilio.
- `destinationCountry`, a two-letter ISO 3166-1 code, for example `PL`: setup sends it to LiveKit with the outbound trunk, for the
  LiveKit Cloud route. Without it, the field is not sent.

Twilio's Geo permissions still apply. When Twilio refuses the trunk with HTTP 403, setup asks you to check the destination
country in Geo permissions.

The voice process keeps the version of OMC it started with. After an update of OMC, run `omc phone stop`, then
`omc phone start`; the new version runs from then on. `stop` ends a call in progress first.

## Models

The voice of a call comes from one model. `phone.model` in `calls.json` chooses it, and these are its values:

| `phone.model` | Answers with | Key in `secrets.env`, besides the speech keys | Settings in the `phone` object of `calls.json` |
|---|---|---|---|
| `agent` (default) | The Claude Code session, which has the tools. The words come from the session. | none | none |
| `openai` | An OpenAI model through the Responses API. The calls are not stored at OpenAI. | `OPENAI_API_KEY` | `openaiModel` (default `gpt-6.1-terra`), `openaiEffort` (default `medium`) |
| `claude-api` | Claude through the Anthropic API. | `ANTHROPIC_API_KEY` | `claudeModel` (default `claude-sonnet-5-6`) |
| `claude-p` | Claude through `claude -p`, one process per call. | none | `claudeModel` (default `sonnet`), `claudeEffort` (default `low`) |

LiveKit, OpenAI and Fish Audio keys are needed for every model. The Claude Code session of the phone has its own model:
`phone.session.model` (default `sonnet`) and `phone.session.effort` (default `medium`).

A setting that is not in `calls.json` takes its default. An unknown `phone.model`, or an empty model setting, stops the command
with an error that names the setting. The voice process reads these settings when it starts, so after a change run
`omc phone stop`, then `omc phone start`.

**Anthropic key.** Setup asks for `ANTHROPIC_API_KEY` only when `phone.model` is `claude-api`: it takes the key from the
environment when it is set there, else from `secrets.env`, else it asks for it hidden. For any other model setup takes no key
from the environment and keeps a key already in `secrets.env`. Only the voice process of `claude-api` gets the key; the session
never does. The package `livekit-plugins-anthropic` is one of the pinned packages that setup installs.

## Silence guard

With a direct model (`phone.model` other than `agent`), the voice process has a guard against the agent's own silence. It works
in outgoing and in incoming calls.

- **When it acts:** after the owner's words, when the agent stays silent for 6 seconds. The count starts when the owner's turn
  is added and when the agent starts to think, and stops when the agent starts to speak. If the owner is still speaking when
  the count ends, the count starts again.
- **What it says:** one short sentence of apology in the language of the call, then the answer to the owner's last question.
  The log gets a warning with the 6 seconds and no words of the call.
- **Consent:** while a consent question is open, the guard stays silent. The owner answers that question first (see
  [Consent by voice](#consent-by-voice)).
- **Not the voicemail check:** an outgoing call ends when the owner says nothing for 45 seconds after the greeting. That
  check is separate and applies to every model.
- **Agent model:** the guard is not installed. The session waits as described in
  [What the session may do](#what-the-session-may-do-and-what-it-refuses).

## Your first call

1. Run `omc phone status`. It should show `Voice process: running` and a session state of `waiting`.
2. Run `omc phone call`. Your phone rings from the Twilio number.
3. Answer. The session greets you. Speak in the language you chose at setup.
4. Hang up when you are done. The call ends and the session stays available for the next call.

Make the first call a short test: hang up once the greeting has played, so you know the phone works before a longer call.

A call starts when you run `omc phone call`, or when you ask the session for a call (see "What the session may do"
below). Every call goes to your own number, set at setup. The phone does not take calls that come in, unless the incoming calls are on (see [Incoming calls](#incoming-calls)).

`omc phone call` only requests the call: it returns once the voice agent has joined the call room, before your phone rings.
If the phone does not ring, or nobody answers, read `run/voice.log` in the phone folder. It holds the refusal of the phone
network, for example SIP code 403 for a country that is not allowed, and the line `outgoing call failed` with the SIP code
when the call is not answered. The phone rings for 40 seconds at most. The table below lists the reasons `omc phone call`
prints.

## Costs

Prices are list prices from the providers' websites in USD, not checked against a bill. Your bill decides.

| Item | Price |
|---|---|
| Twilio SIP, number from the EEA region | 0.0675 per minute |
| Twilio SIP, other numbers | 0.2162 per minute |
| OpenAI `gpt-live-transcribe` (speech recognition) | 0.017 per minute |
| Fish Audio `s3-pro` (voice) | about 0.01 per minute, not checked |
| LiveKit Cloud, Build plan | 0 up to 1000 minutes a month, then a hard limit |
| Polish mobile number at Twilio | 4.00 a month |
| Claude Code session | your subscription or tokens; the price per minute is unknown |

## Limits

- **One call at a time.** `omc phone call` does not dial while another call of the phone runs: it says `A call is in progress.` for a call of the agent model or an answered incoming call, and `Another phone call is already running. Not dialing.` while any other `omc-phone-*` room has a participant. An incoming call is refused while another call holds the claim (see [Incoming calls](#incoming-calls)).
- **Calls started by a session agent are limited to 10 an hour.** A shell under Claude Code, where `CLAUDECODE` or
  `CLAUDE_PID` is set, counts as an agent. The count survives a restart. Calls you start from your own shell are not
  counted against this limit.
- **Who answers.** With the `agent` model, only the Claude Code session answers: every answer, tool call and file change happens in that session. With a direct model (`openai`, `claude-api`, `claude-p`), the model answers. Besides `end_call`, it has `prepare_command`; a command it prepares for a session waits for your consent by voice (see [Consent by voice](#consent-by-voice)).
- **Sessions.** The phone reads the state of Claude Code sessions with `claude agents --json`. A direct model gets no tool that returns a session's screen. With the `agent` model, the session can read another session's screen with `claude logs <id>`, and that output is not masked.
- **Language.** Polish is the checked language. English is not checked on a real call yet, so listen to the first call.
- **Delay.** Silence is the time from the end of your speech to the first sound of the answer. The aim is a median of
  4.0 seconds or less. `omc phone status --latency` shows the median, the 90th percentile and the maximum from the saved
  turns.
- **Stop waits.** `omc phone stop` waits for a call in progress to end. It can take up to about 90 minutes.
- **Platform.** Linux only, as checked for this version.

## Why a call does not start

`omc phone call` and `omc phone start` check the session before they dial. When the session cannot answer, the call
does not start, the reason is printed, and the exit code is 3.

| Reason | What it means | What to do |
|---|---|---|
| `untrusted` | Claude Code does not trust the session folder. | Run `cd <folder> && claude`, accept the trust question, quit, and run the command again. |
| `limit` | The Claude subscription limit is used up. | Wait until the limit resets, then try again. |
| `blocked` | The session is blocked and does not answer, and no limit was recognized. | Open the session at the computer and check it. |
| `busy` | The session is working and did not come back to the phone within 120 seconds. | Wait a moment and call again. |
| `start_failed` | A new session did not answer within 60 seconds, or the start failed. | Try again. If it repeats, run `omc phone status` and check Claude Code. |
| `claude_too_old` | Claude Code is older than 2.1.345. | Update Claude Code. |

Other refusals exit with code 1 and print the reason:

| Message | What to do |
|---|---|
| The phone is off. Set OMC_PHONE=1 to use it. | Set `OMC_PHONE=1` in the shell. |
| External models are disabled for OMC. | Enable them. The phone needs OpenAI and Fish Audio. |
| The voice process did not register with LiveKit; its log is ... | Read the end of that log: a port in use, a wrong LiveKit key or address, or no network. `start` has stopped the process again. |
| The voice process is not running. Run omc phone start. | Run `omc phone start`. |
| A call is in progress. | Wait for it to end. |
| Another call is being placed. | Try again in a moment. |
| The limit of 10 calls an hour from the session agent is reached. | Wait. The limit counts the last hour. |
| The call did not start, with a short hint from the dialer, for example: the voice agent did not join the call room within 10 seconds. | Read the hint. A refusal of the phone network is not in the hint: read `run/voice.log`. SIP code 403 means the destination country is off in Geo permissions, or the trial account may not call that number. |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Done. For `omc phone prompt`, every state of the reply exits 0; the state is in its JSON line. For `omc phone check`, every answer exits 0, `ok: false` included; the answer is in its JSON line. |
| 3 | Refused. The reason and the next step are printed. For `call` and `start` the session cannot answer. For `try`, `prompt`, `missed-call on`, `incoming-call on`, `livekit install`, `livekit start` and `call-note on`, any refusal, including the switch being off. For `check`, only the switch being off. For `incoming-call off`, a refusal when a call is in progress or when the voice process runs without the switch. |
| 1 | Any other refusal or failure. For `setup`, `start`, `call` and `service install`, this includes the switch being off. |
| 78 | The voice supervisor (`supervise`) cannot run: the phone is off, external models are disabled, or no version is installed. The phone service does not start it again. |

## Commands

| Command | What it does |
|---|---|
Commands that start something, call, or set up a change need `OMC_PHONE=1`. The commands that stop, undo, inspect or remove
work without it, so a phone that is switched off can still be stopped, inspected, undone and removed.

| Command | What it does | Needs `OMC_PHONE=1` |
|---|---|---|
| `omc phone setup` | Installs the phone and asks for the settings. | yes |
| `omc phone start` | Starts the voice process, waits up to 30 seconds until it is registered with LiveKit, and checks the session. | yes |
| `omc phone stop` | Stops the voice process. A call in progress ends first. | no |
| `omc phone status` | Shows the switch, the installation, the voice process, the call, the session, the missed call, the incoming calls, the call notes and LiveKit. Shows no numbers and no keys. | no |
| `omc phone status --latency` | Also shows the silence before the answers, from the saved turns. | no |
| `omc phone call` | Calls your own number. An agent runs it only when you asked for a call in this conversation. | yes |
| `omc phone prompt` | Sends one prompt to a session and prints its answer as one JSON line. See [Prompts to a session](#prompts-to-a-session). | yes |
| `omc phone check --session <id>` | Says whether a prompt to that session could go now, with the coordinator checks, and sends nothing. Prints one JSON line: `ok`, and the `code` of the check that refuses. It exits 0 on every answer, `ok: false` included, and 3 only when the switch is off. See [Prompts to a session](#prompts-to-a-session). | yes |
| `omc phone try [--questions FILE]` | Runs a trial call that dials no number. See [Trial call](#trial-call). | yes |
| `omc phone missed-call on <address>` | Answers a call from your own number with a busy signal, then calls you back. See [Missed call](#missed-call). | yes |
| `omc phone missed-call off` | Gives the Twilio number its saved settings back and stops the receiver. | no |
| `omc phone incoming-call on` | Lets a call from your own number reach a direct model. See [Incoming calls](#incoming-calls). | yes |
| `omc phone incoming-call off` | Removes the LiveKit rule of the incoming calls and gives the Twilio number its saved trunk back. | no, unless the voice process runs |
| `omc phone livekit install` | Writes the files of your own LiveKit and prints the firewall rules for Twilio. Starts nothing. See [Your own LiveKit](#your-own-livekit). | yes |
| `omc phone livekit start` | Starts your own LiveKit. | yes |
| `omc phone livekit stop` | Stops your own LiveKit. Its files stay. | no |
| `omc phone livekit remove` | Removes the containers of your own LiveKit and its files. | no |
| `omc phone call-note on` | Writes a note after each call. See [Call notes](#call-notes). | yes |
| `omc phone call-note off` | Stops writing notes. The notes that exist stay. | no |
| `omc phone service install` | On Linux, writes the systemd user unit of the phone and starts it, so the voice process runs without `omc phone start`. See [Running as a service](#running-as-a-service). | yes |
| `omc phone service uninstall` | Stops the service and removes its unit. A call in progress ends first. | no |
| `omc phone service status` | Shows whether the service runs, whether it starts at login, and whether its program still exists. | no |
| `omc phone remove` | Stops and removes the service, when omc wrote its unit. Ends the call and the session, turns the missed call off, turns the incoming calls off when they are on, deletes the trunks, removes your own LiveKit and deletes the files. | no |

## Trial call

`omc phone try` runs a trial: a session answers in a LiveKit room, as it does in a call, but no phone number is dialed and
no phone network is involved.

- **Default:** seven fixed questions from the language pack. `--questions FILE` asks the questions of that text file instead,
  one per line.
- **Sends:** the text of the questions goes to Fish Audio, which speaks it in a synthetic voice. That voice goes to the LiveKit room and to OpenAI for recognition, and the answers go to Fish Audio to be spoken. These are the same services as in a call, with the same keys. With the model `claude-api` the trial also needs the Anthropic key. With a direct model the trial also reads the state of the sessions, the pull requests and the journal, as a call does.
- **Needs:** `OMC_PHONE=1`, an installed phone with its keys and LiveKit address (see setup), external models enabled in OMC,
  a session folder that Claude Code trusts (see the first setup), and no call in progress. During a trial the session refuses
  `Edit`, `Write` and `NotebookEdit`, and it refuses at once any action that would need the owner's permission, since no owner
  answers in a trial.
- **Prints:** the number of turns, how many were not answered, and the silence median, 90th percentile and maximum.
- **Undo:** nothing to undo. A trial keeps no number and dials nothing. Its session folder `session-try` and its inbox
  `run/try-bridge` are in the phone folder, and `omc phone remove` deletes them.

## Missed call

`omc phone missed-call on <address>` answers a call from your own number at your Twilio number with a busy signal. Ten
seconds later the phone calls you back. Any other caller, and a hidden number, gets the busy signal and nothing else.

- **Default:** off.
- **`<address>`:** the public `https://` address at which Twilio reaches the receiver on this computer. You forward that
  address to the receiver's port on `127.0.0.1` (`phone.missedCallPort`, 8093 by default); OMC does not do it for you.
- **Sends:** to the Twilio REST API: it reads your number and sets its voice address to `<address>/voice/twilio`. It also
  sends one signed test request to `<address>` from Twilio's test number, which places no call, to check the address.
  After that, Twilio sends each call to your number to that address.
- **Needs:** `OMC_PHONE=1`, a set up phone (account, number and your own number), the Twilio Auth Token (`OMC_TWILIO_AUTH_TOKEN` in the environment, else in `secrets.env`, else typed hidden when asked;
  OMC does not store it), and a number that no Twilio
  application answers. A refusal changes nothing in the number.
- **Resume:** when the missed call is on and its receiver does not run, for example after a restart when the phone service is not installed, `omc phone missed-call on <address>` with the same address starts the receiver again and changes nothing in the number. Another address is refused: run `omc phone missed-call off` first.
- **SIP trunk:** a number that is on a SIP trunk is refused, because Twilio does not send the calls of such a number to the voice address. If the incoming calls put it there, run `omc phone incoming-call off`.
- **Limit:** ten callbacks an hour. The count is kept in `run/missed-call-count.json`, so a restart does not reset it.
- **Undo:** `omc phone missed-call off`. The number gets the voice settings it had before, and the receiver stops. The copy of
  those settings is in `run/`. If there is no copy, the number is not changed, and the command says so. When Twilio gave no answer to the change, the copy stays, and `missed-call off` puts the settings back; when Twilio refused the change with an error, the copy is removed. `omc phone remove` does the same when the missed call is on, or when only the copy of the number's voice settings is kept.
- **Status:** `omc phone status` shows `Missed call` and `Missed-call receiver`. While the missed call is on and the receiver does not run, it also shows `Missed-call receiver reason:`, the last reason the voice supervisor wrote.
- **With incoming calls:** the two cannot be on together. `missed-call on` is refused while the incoming calls are on, and
  `incoming-call on` is refused while the missed call is on.
- **Log:** the receiver logs the reason of a refusal only. Your number is written as `[owner number]`.

## Incoming calls

`omc phone incoming-call on` lets a call from your own number to your Twilio number reach a direct model, which answers you.
Any other caller gets no model: the call ends.

- **SIP address:** Incoming calls need the SIP address of your LiveKit Cloud project. Copy it from the SIP URI on the Project settings page, or run `lk project list --json`, take the ProjectId without its `p_` prefix and write `sip:<id>.sip.livekit.cloud`. Put it in calls.json as `phone.livekitSipUri`. It is not derived from `phone.livekitUrl`.
- **Default:** off. The setting is `incomingCall` in the `phone` object of `calls.json`.
- **Who can call:** only your own number (`phone.ownerNumber`). The LiveKit inbound trunk takes calls from that number only, and
  only from Twilio's signalling addresses. The voice process also checks the caller's number before a model starts. A caller
  that has not joined after 15 seconds ends the call.
- **Model:** a direct model answers (`phone.model` other than `agent`). The `agent` model takes no incoming call: the command
  refuses it, and the voice process refuses the call too. Choose a direct model first (see [Models](#models)).
- **Needs:** `OMC_PHONE=1`, a set up phone (account, number, your own number and the Twilio trunk `omc-phone` from setup), a LiveKit
  Cloud address, `https://<project>.livekit.cloud`, the Twilio Auth Token (`OMC_TWILIO_AUTH_TOKEN` in the environment, else in
  `secrets.env`, else typed hidden when asked; OMC does not store it), a number that no Twilio application answers, and the
  missed call off. An address that is not LiveKit Cloud's is refused, so your own LiveKit (see [Your own LiveKit](#your-own-livekit)) cannot take incoming calls. If turning the incoming calls on fails, the steps already done are undone. If the undo fails too, the saved trunk of the number stays in the phone folder and the command says so: run `omc phone incoming-call off` to finish.
- **Sends:** to the Twilio REST API: it reads your number, adds the origination address of your LiveKit Cloud project to the
  trunk `omc-phone`, and moves your number onto that trunk. The number's previous trunk is saved in `run/incoming-call-number.json`.
  To LiveKit Cloud: it creates an inbound SIP trunk and a dispatch rule, both named `omc-phone-incoming`, which start the phone
  agent for each call.
- **Cost:** Twilio bills the incoming call to your number as it bills any call to that number. That price is not in the Costs
  table, and OMC does not compute it. The speech and room services in the Costs table bill the call too.
- **Restart:** `on` and `off` restart the voice process when it runs, so that it reads the setting. A call in progress refuses the
  change before anything changes (exit 3); run it after the call ends. When the restart fails, the command exits 1 and names the
  next step: `omc phone stop`, then `omc phone start`.
- **Undo:** `omc phone incoming-call off`. It removes the LiveKit rule, removes the origination address from the trunk, and puts
  the number back on the trunk it had, or on none. It runs without `OMC_PHONE=1` only while the voice process is stopped. It also works when the phone trunk or the number is no longer in Twilio. When the trunk the number had is gone, the number is not moved back to it, and the command says so. `omc phone remove` does the same when the incoming calls are on, or when only a copy of the number is kept.
- **PIN:** `omc phone incoming-call on` needs `OMC_PHONE_INCOMING_PIN`, a PIN of 6 to 12 digits, set in the environment or in `secrets.env`. Without it the command refuses before it changes anything. The voice process takes the PIN from the environment, or from `secrets.env`, only while `incomingCall` is on. A service started by systemd does not see the variables of your shell, so there the PIN must be in `secrets.env`.
- **Access code:** the voice process says the prompt before each try. The caller types the code on the keypad and ends each try with the hash key; there are three tries and 30 seconds in all. A call is answered only when the right code is typed. Without the variable, or with a value that is not 6 to 12 digits, no incoming call is answered. The code is never written to the log, to the notes of a call or to the model, and the digits typed are not kept.
- **Caller's number:** the caller's number can be faked on the telephone network. The number alone does not prove who is calling: the voice process checks the number first, then the PIN, and answers only when both are right.
- **Mark:** a call answered with the access code is marked in the bridge folder (`incoming-call`) until the call ends. If the voice process is killed before the call ends, the mark stays.
- **One call at a time:** an incoming call is refused while another call holds the claim `incoming-claim` in the bridge folder, and while a call of the agent model runs (its `call` file is there). A call with a direct model takes the claim when it starts and holds it until it ends; a claim whose process is gone does not block a call. The voice process does not refuse an outgoing call because of the claim: when another call holds it, the dialed call goes on without one, and that dialed call does not block an incoming one. `omc phone call` does not dial while another call of the phone runs (see [Limits](#limits)).
- **Calls in a row:** a call that reaches the PIN and ends without the right one counts. After three such calls in a row, the next incoming calls are disconnected for 15 minutes before any PIN is asked, and the count starts again when that lock runs out. A right PIN clears the count. The count is kept in `incoming-pin.json` in the phone folder, beside `runtime.json`, and holds numbers only.
- **Status:** `omc phone status` shows `Incoming calls: on` or `off`.
- **Remove:** `omc phone remove` turns the incoming calls off when they are on, as `omc phone incoming-call off` does, before it
  deletes the trunks. You do not need to run `omc phone incoming-call off` first. It also turns the incoming calls off after an unfinished `incoming-call on`.

## Your own LiveKit

By default the phone uses LiveKit Cloud, as setup asks. The `livekit` commands in the table above run LiveKit on this computer
instead: its server, its SIP service and Redis, as three Docker containers named `omc-phone-livekit`, `omc-phone-sip` and
`omc-phone-redis`.

- **Default:** not installed.
- **`install`:** needs Linux, Docker and the Docker Compose plugin. It writes the files to `livekit/` in the phone folder: the
  Compose file, the configuration of the server and of SIP, the Redis configuration (mode 0600) and the Redis data folder
  (mode 0700). It makes the own key pair and keeps it in `livekit/keys.json` (mode 0600), apart from the LiveKit Cloud keys in `secrets.env`; a second install keeps it. The same pair is also written to `livekit/livekit.yaml` and `livekit/sip.yaml` (mode 0600), which the server and SIP read. Then it
  pulls the images. It checks ports 5060 (TCP and UDP), 6379, 7880 and 7881 first, and a busy port stops the install before any file
  is written. It starts nothing.
- **Firewall:** `install` prints the firewall rules that let Twilio's SIP addresses reach port 5060. It applies none of them. Check
  the list against Twilio's own documentation before you apply it.
- **Network:** the LiveKit API (port 7880) listens on 127.0.0.1 only. The RTC ports (7881, 50000-50100) and the SIP ports (5060, 10000-10500) listen on all addresses: keep them behind the firewall and allow SIP only from the Twilio addresses.
- **Images:** livekit-server v1.14.1, livekit/sip v1.30.0 and redis 8.2.13, pinned by digest in `compose.yaml`.
- **Sends:** nothing outside this computer, except that Docker pulls the images from its registry.
- **`start`:** starts the three containers. It refuses when LiveKit is not installed or a port is busy. Then it waits a few seconds, checks that the three containers run, and names any that does not.
- **`stop`:** stops the containers and keeps the files, so `start` brings them back. Refused when LiveKit is not installed.
- **`remove`:** removes the containers, their volumes and the `livekit/` folder. The LiveKit Cloud keys in `secrets.env` are not touched.
- **Not checked:** the commands do not change `calls.json`, the Twilio trunk or the LiveKit address of the phone. A call through
  your own LiveKit has not been checked on a real line in this version.

## Call notes

With `omc phone call-note on` a note of each call is written in `calls/notes/` in the phone folder, one file per call.

- **Default:** off. The setting is `callNote` in the `phone` object of `calls.json`.
- **When:** when a call ends, while `omc phone start` runs, and when that voice process stops. A call that is still in
  progress gets no note until it has ended.
- **Content:** the start and the end in UTC, the length in seconds and the number of turns. The start and the end are the earliest and the latest of the times in the turn records: the end of the owner's speech and the first sound of an answer. The length is the time between them. The words of the call are in the
  note only when `storeText` is on. The note says that decisions and open items are not recorded: the turn records hold
  neither, and no model is called to make the note.
- **Sends:** nothing. The note is built from `calls/turns.jsonl` on this computer.
- **Files:** the folder `calls/notes` is mode 0700 and each note is mode 0600. `omc phone remove` deletes them.
- **Undo:** `omc phone call-note off` stops new notes. The notes that exist stay until you delete `calls/notes` or run
  `omc phone remove`.

## Prompts to a session

`omc phone prompt --session <id> --body-file <file>` sends the text of the file as one prompt to the Claude Code session with
that full id, and waits for the turn to end. The prompt is read from the file, and the coordinator passes it to `claude --bg --resume` as its last argument. While that command runs, the prompt is in the process list, where other users of the computer can see it, so do not put a secret in a prompt.

- **Default wait:** 900000 milliseconds (15 minutes); `--wait-ms` sets another wait, at most 900000.
- **`--turn <turn>`** takes the `turn` of an earlier reply that said `working`, and waits for that turn again. It sends nothing.
- **Output:** one JSON line with `state`, `turn` and `text`. The states are `done` (`text` holds the answer), `working` (the
  wait ran out; wait again with its `turn`), `blocked` (the session waits for an answer at the computer), `lost` (the turn
  was lost) and `failed` (the session was not registered or the prompt was not sent, for example because the session is busy).
- **Needs:** `OMC_PHONE=1`, and the session registered with the coordinator, which needs `coordinator.enabled` in
  `.omc-config.json`.
- **Sends:** the prompt to that session only. The session runs it with its own permissions.
- **Check:** `omc phone check --session <id>` runs the same coordinator checks and sends nothing. It prints one JSON line, with `ok` and the `code` of the check that refuses, and exits 0 on every answer, so a script reads `ok` rather than the exit code.
- **Undo:** none. A prompt that was sent cannot be taken back; the session keeps its turn in its log.

## What is stored, and how to switch it off

Most of what the phone writes is in one folder for the phone under the OMC state directory, the bridge inbox included. Two
things lie outside it: the `phone` object of `calls.json`, and the transcript of the session (see below).

| What | Where | Notes |
|---|---|---|
| Settings without keys | `runtime.json` in the phone folder, mode 0600 | Includes your numbers, the Twilio account id, the language and the voice id. |
| Keys | `secrets.env` in the phone folder, mode 0600 | LiveKit, OpenAI, Fish Audio and the SIP password, and the Anthropic key when the model is `claude-api`. Setup never writes the Twilio Auth Token; a token already there, such as one you put in by hand, stays. |
| Phone settings | the `phone` object of `calls.json`, in `.omc/voice/` of the Claude config directory | Other keys of `calls.json` belong to OMC and are not touched by the phone. |
| Turns of calls | `calls/turns.jsonl` in the phone folder, mode 0600 | Timings of each turn. With `storeText` on, also the words of both sides. |
| Session folder | `session/` in the phone folder | Holds `CLAUDE.md` and the trust Claude Code gave the folder. |
| Installed code | `versions/` in the phone folder | A copy of the phone code and its virtual environment. |
| Run files | `run/` in the phone folder | Lock files, the pid of the voice process and the hourly counter. |
| Missed call | `run/` in the phone folder: `missed-call.pid`, `missed-call.log`, `missed-call-count.json` and the copy of the number's voice settings | The copy is removed when the missed call is turned off. |
| Bridge inbox | `run/bridge` in the phone folder | Short messages between the call and the session. The folder is cleared when the voice process starts. |
| Trial | `session-try` and `run/try-bridge` in the phone folder | The session folder and the inbox of `omc phone try`. |
| Call notes | `calls/notes` in the phone folder: a folder of mode 0700 with one file of mode 0600 per call | Written when `phone.callNote` is on. The words of a call are in them only with `storeText`. |
| Commands | `commands` in the phone folder: one folder of mode 0700 per command that is not finished, with files of mode 0600 | The text of a command until its final outcome is said by the direct model, whatever `storeText` says. A command that is blocked, has no result or was lost keeps its text until a final result is said by the direct model, until a call reads it seven days or more after it was sent, or until `omc phone remove` runs. A sentence that only says it is blocked does not remove the text. Then only `sent-<digest>.json`, the time it was sent, kept for the ten-minute duplicate window, and only when the command was sent. A command that is blocked, has no result or was lost and is read by a call seven days or more after it was sent says that sentence once; its folder, text included, goes at the next check. In a command, each underscore is read aloud as a word, and a command with square brackets `[..]` or an angle-bracket tag `<..>` is refused. |
| Your own LiveKit | `livekit` in the phone folder: the Compose file, the configuration files (mode 0600) and `redis-data` (mode 0700) | The own LiveKit keys are in `livekit/keys.json`, and the same pair is in `livekit/livekit.yaml` and `livekit/sip.yaml`; the LiveKit Cloud keys are in `secrets.env`. |
| Service unit | `~/.config/systemd/user/omc-phone.service` (Linux) | Written by `omc phone service install`, removed by `omc phone service uninstall` and by `omc phone remove`. It holds no keys. |
| Transcript of the session | `projects/` in the Claude config directory, in the folder named after `session/` | The words of both sides of each call, whatever `storeText` says. |

**Keys.** The keys lie in `secrets.env` and, for your own LiveKit, in `livekit/keys.json`, in files that your own account can read. The session's permissions deny reading both files, and the gate refuses a command that runs a program and names either of them. The own pair is also in `livekit/livekit.yaml` and `livekit/sip.yaml`; that refusal does not cover those two files. That guards against a mistake, not against someone who wants to get around it.

**Text of calls.** Setup asks whether to save the text of calls. By default the text is not saved: an empty answer, or a missing
`storeText` key in the `phone` object of `calls.json`, means no. Answer yes, or set `"storeText": true` in that object, to save it;
`"storeText": false` stops saving it. The timings are saved in every case. That setting covers only `calls/turns.jsonl`. A command the owner asks the session to run is kept as its text in `commands/` in the phone folder until its final outcome is said by the direct model, whatever `storeText` says; a command that is blocked, has no result or was lost keeps its text until a final result is said by the direct model, until a call reads it seven days or more after it was sent, or until `omc phone remove` runs. A sentence that only says it is blocked does not remove the text. Then only the time it was sent is kept, for the ten-minute duplicate window. A command that is blocked, has no result or was lost and is read by a call seven days or more after it was sent says that sentence once; its folder, text included, goes at the next check. In a command, each underscore is read aloud as a word, and a command with square brackets `[..]` or an angle-bracket tag `<..>` is refused. The words of a call
also stay in the transcript of the Claude Code session, under `projects/` in the Claude config directory, and `omc phone remove`
does not delete them. The folder of that transcript is named after the session folder (`session/` in the phone folder), with
every character other than a letter or a digit replaced by `-`; a name longer than 200 characters is cut and a hash is added.
Delete the transcript files in that folder to remove the words. To remove the text in `calls/turns.jsonl`, delete that file, or
run `omc phone remove`.

**LiveKit recording.** The phone turns off LiveKit's own recording of the call for its sessions, so LiveKit does not keep the sound or the transcript.

**Switching the phone off.** Leave `OMC_PHONE` unset. Run `omc phone stop` to stop the voice process. Then run
`omc phone remove` to delete all of it: it also stops and removes the service, turns the missed
call off and removes your own LiveKit, so you do not need `omc phone service uninstall`, `omc phone missed-call off` or `omc phone livekit remove` first.

## Consent by voice

Some actions need the owner's consent. When the session tries one of them during a call, the phone reads the action to the
owner and waits for his answer.

- **Which actions:** sending a message, a payment, a deletion, stopping production and publishing, as listed in
  [What the session may do](#what-the-session-may-do-and-what-it-refuses). Sending a command to another Claude Code session asks for
  consent only when a direct model prepares it with `prepare_command`. A session of the `agent` model sends its own prompts with
  its own tools; the gate does not ask for consent for them, and the auto mode classifier decides.
- **The answer:** a yes in the words that the language pack of the call counts as consent. In English these are "yes", "send",
  "confirm", "agreed" and "go", with only "good", "sure", "okay", "ok" and "please" besides. In Polish they are "tak",
  "wyślij", "wysyłaj", "potwierdzam", "dawaj" and "zgoda", with only "dobra", "jasne", "okej", "ok", "no", "to" and "proszę"
  besides. Any other words refuse the action, for example "yes, but wait".
- **Time:** the answer counts only when it starts after the question has been read, and within 30 seconds of the end of the
  question. Silence, a hang-up or an interrupted question refuses the action.
- **One action:** a yes covers that one request. A repeated request is asked again.
- **Not asked:** outside a call nobody can answer, so such a request is refused at once. A permission request that is not one of
  these actions is refused without a question.

## What the session may do, and what it refuses

The session runs in Claude Code's auto permission mode. Ordinary tools run without a question. The project folders you gave at
setup are the working folders of the session, not a barrier: it can reach other files as a session at the computer can. It runs
with your Claude Code login. It does not receive the
Twilio, Fish Audio, OpenAI, LiveKit or SIP keys.

Some actions are irreversible. The session does them only with the owner's consent by voice during a call (see
[Consent by voice](#consent-by-voice)). Otherwise it refuses them, and says on the call that it did not do them:

- **Messages:** sending mail, `sendmail`, `gh pr comment`, `gh pr review`, `gh issue comment`.
- **Payments:** tool names with `pay`, `purchase`, `checkout`, `refund` or `transfer` in them.
- **Deletions:** `rm -r`, `git clean`, `git reset --hard`, a forced `git push`, deleting a remote branch, `find ... -delete`,
  `DROP`, `TRUNCATE`, `gh repo delete`, and tool names with `delete` or `remove` in them.
- **Production:** `systemctl` or `service` with `stop`, `restart` or `disable`; `docker` with `stop`, `restart`, `rm` or
  `compose down`; `kubectl delete` and `kubectl rollout`; `terraform apply` and `terraform destroy`; `shutdown`; `reboot`.
- **Publishing:** `npm publish`, `gh release create`.

The check reads the whole text of a command, including commands after `&&` and inside `bash -c`. It does not recognize every
way to do these things, for example a script of your own that does them. For those cases the auto mode classifier and the
instructions of the session apply. Nothing here is a guarantee.

Your own `ask` rules in Claude Code settings end in a refusal during a call, because nobody can answer a question
on the phone. The session runs with OMC hooks off (`DISABLE_OMC=1`) so that they do not slow each turn. The check before a start that no managed setting switches the gate off reads only the managed settings files (`managed-settings.json` and `managed-settings.d/`), not settings that an organization delivers from its server or by device management.

The session places a call only when you ask for one in words such as "dzwoń" (call). That is an instruction to the session,
not a lock: the lock is the limit of 10 calls an hour from a session agent (see Limits). When you say "poczekaj" (wait), the
session keeps waiting through silence until you speak or the call ends, but no longer than 90 minutes, the length limit of a
call. Without that word, it stops after 3 silent waits in a row; each wait lasts 4 minutes and then reports `SILENCE`.

**Trust.** The session can do what your Claude Code account can do on this computer. Treat a call as you would treat a
session at the computer.

## Running as a service

On Linux, `omc phone service install` runs the voice process as a systemd user service. It then starts at login, and
`omc phone start` is not needed.

- **Needs:** Linux with systemd user units, `OMC_PHONE=1`, an installed phone (see setup), and external models enabled in OMC.
- **Writes:** the unit `~/.config/systemd/user/omc-phone.service`, which carries the marker `Installed by omc service`. Its program
  is the phone supervisor. The supervisor starts the voice process and restarts it when it fails; systemd restarts the
  supervisor 5 seconds after it exits. The unit holds no keys: the supervisor reads `secrets.env` itself.
- **Install:** writes the unit, enables it and starts it. When the unit already exists and has changed, install restarts it, and
  a call in progress ends first. Install refuses while a voice process from `omc phone start` runs, unless the unit is already
  installed: run `omc phone stop` first. It refuses a unit file that omc did not write.
- **Boot:** the service starts at login. To start it at boot as well, run `loginctl enable-linger <user>`. Install prints this
  line when lingering is off.
- **Stop:** with the service installed, `omc phone stop` stops it until your next login (at boot when lingering is on). To turn it off for good, run `omc phone service uninstall`.
- **Voice log:** with the service, the voice log is the journal: run `journalctl --user -u omc-phone.service`. Without it, the log is `run/voice.log` in the phone state folder, and a start of the voice process moves it aside to `voice.log.old` when it is over 1 MiB.
- **After an update:** `omc phone start` refuses a service that starts another OMC or a program that is gone, and says to run `omc phone service install`. It refuses only while the voice process is stopped: with the process running, start reports it as running. After `omc phone stop`, run `omc phone service install`, so that the service points at this version.
- **Exit 78:** the unit does not start a supervisor again after exit code 78, which means the phone cannot run: it is off, external models are disabled, or no version is installed. Fix the cause, then run `omc phone service install`.
- **Voice process left behind:** when a supervisor dies without ending its voice process, the next `omc phone start`, `omc phone stop` or restart of the service ends that process first: SIGTERM, then SIGKILL after about 91 minutes.
- **Status:** `omc phone service status` prints the unit and its state: `running`, `stopped`, `not installed`,
  `not written by omc` or `unknown`. It adds `starts at login` when the unit is enabled, and a reason when the program of the
  unit no longer exists; then run `omc phone service install` again.
- **Uninstall:** `omc phone service uninstall` disables the unit, stops it and removes the file. A call in progress ends first;
  the stop can take up to about 90 minutes, as `omc phone stop` does. A unit that omc did not write is left as it is.
- **Other systems:** on macOS and Windows every service command refuses, and names `omc phone start`.
- **Remove:** `omc phone remove` stops and removes the service as its first step, when omc wrote the unit. See [Removing the phone](#removing-the-phone).

## Removing the phone

```sh
omc phone remove
```

Remove does this, in order:

1. Stops and removes the service of `omc phone service install`, when omc wrote its unit: it disables the unit, stops it and removes the file, as `omc phone service uninstall` does. A call in progress ends first. A unit that omc did not write is left as it is.
2. Waits for a call in progress to end, and stops the voice process.
3. Ends the session.
4. Turns the missed call off, when it is on or when only a copy of the number's voice settings is kept: the Twilio number gets the voice settings it had before, and the receiver stops. See [Missed call](#missed-call).
5. Turns the incoming calls off, when they are on or when only a copy of the number is kept, as `omc phone incoming-call off` does. It takes the Twilio Auth Token as step 6
   does, and needs the phone's Python environment; a refusal keeps the settings. See [Incoming calls](#incoming-calls).
6. Deletes the trunks, when setup may have made one: the Twilio trunk `omc-phone` with its credential list `omc-phone`, and the LiveKit trunk `omc-phone-twilio`. Setup may have made one when `calls.json` names a trunk or `runtime.json` exists, because setup writes `runtime.json` before it creates the trunk. Without either, this step is skipped and prints nothing. It takes the Twilio Auth Token from `OMC_TWILIO_AUTH_TOKEN`, then from `secrets.env`, and asks for it only when neither has it; it is not stored. The LiveKit trunk is deleted through LiveKit, so when your own LiveKit is installed and stopped, start it first with `OMC_PHONE=1 omc phone livekit start`.
7. Removes your own LiveKit, when `omc phone livekit install` made one: its containers, their volumes and the `livekit/` folder.
8. Deletes the phone folder, the bridge inbox in it, and the `phone` object of `calls.json`. Every other key of `calls.json` stays.

When the service of `omc phone service install` does not stop, nothing in Twilio or on disk changes, and the message says so. Run `omc phone remove` again once the service has stopped.

When a first setup fails after it has created a trunk and cannot remove that trunk itself, it keeps the phone files, so `omc phone remove` can delete the trunk. Until `omc phone remove` has removed those files, a new setup refuses to run, before it asks anything. Otherwise a failed setup removes the files it created and gives back the bytes of the files it changed.

If Twilio or LiveKit refuses, or a step fails, remove stops there and keeps the settings. The message says so. Run
`omc phone remove` again to finish. One exception is an install that never finished, whose `calls.json` has no trunk id.
When its trunks cannot be removed, remove asks `Delete the phone files anyway? (yes/no)`. Only `yes` deletes the files, because setup refuses to run while they stay; after `yes` a second remove cannot find those trunks, so it prints the trunks to delete by hand (the SIP trunk and the credential list `omc-phone` in the Twilio
console, and the outbound trunk `omc-phone-twilio` in LiveKit), then exits with code 1; any other answer keeps the settings. The same question comes when the phone's
Python environment is missing and the install never finished. The settings are kept when the Twilio Auth Token is empty,
and after any other failure of a step.

Remove turns the incoming calls off when they are on, as step 5 says (see [Incoming calls](#incoming-calls)).

Remove does not close your Twilio or LiveKit accounts, does not release your phone number, and does not delete the
voice you chose at Fish Audio. It changes no other number of your Twilio account: only the number of the missed call, and the trunks named `omc-phone`, are touched.
