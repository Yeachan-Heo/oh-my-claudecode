# Phone

The phone lets you call a phone number and talk with a Claude Code session on your computer. The session answers
in the middle of the call: it can read files, run commands and work on the project while you talk to it. Your speech
goes to speech recognition, the session answers, and the answer is read aloud with a voice you chose.

The phone is off by default. OMC does not need Python, Docker or any phone account to work without it. You switch it
on only when you want it.

## What it needs

- **Accounts:** a paid Twilio account with a voice-capable phone number, an OpenAI API key (speech recognition), a Fish
  Audio API key and the id of a voice, and a LiveKit Cloud project (its address, API key and API secret).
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
| Twilio Auth Token (typed hidden) | `OMC_TWILIO_AUTH_TOKEN` |
| LiveKit server address (`wss://...`) | `LIVEKIT_URL` |
| LiveKit API key and secret (typed hidden) | `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` |
| OpenAI API key (typed hidden) | `OPENAI_API_KEY` |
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
settings. The exception is a value taken from the environment (see the table above): it replaces the saved key or LiveKit address.
The voice process reads them as follows:

- The voice settings, the owner number and `storeText` apply to the next call. `omc phone call` writes them to the phone
  folder before it dials, and `omc phone start` does the same when the voice process runs already.
- A change of `session.*`, `directories`, `journal`, `ownerName`, `addressForm` or the language makes the next `omc phone start`
  or `omc phone call` replace the waiting session with a new one. The new session does not remember earlier calls and takes
  longer to answer the first time.
- The port, the LiveKit address and the keys in `secrets.env`: the voice process reads them when it starts. After a change,
  run `omc phone stop`, then `omc phone start`.

The voice process keeps the version of OMC it started with. After an update of OMC, run `omc phone stop`, then
`omc phone start`; the new version runs from then on. `stop` ends a call in progress first.

## Your first call

1. Run `omc phone status`. It should show `Voice process: running` and a session state of `waiting`.
2. Run `omc phone call`. Your phone rings from the Twilio number.
3. Answer. The session greets you. Speak in the language you chose at setup.
4. Hang up when you are done. The call ends and the session stays available for the next call.

Make the first call a short test: hang up once the greeting has played, so you know the phone works before a longer call.

A call starts when you run `omc phone call`, or when you ask the session for a call (see "What the session may do"
below). Every call goes to your own number, set at setup. The phone does not take calls that come in.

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

- **One call at a time.** A second call is refused while one is in progress.
- **Calls started by a session agent are limited to 10 an hour.** A shell under Claude Code, where `CLAUDECODE` or
  `CLAUDE_PID` is set, counts as an agent. The count survives a restart. Calls you start from your own shell are not
  counted against this limit.
- **Only the Claude Code session answers.** Every answer, tool call and file change happens in that session.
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
| 0 | Done. |
| 3 | The session cannot answer. The reason is printed. |
| 1 | Any other refusal or failure. |

## Commands

| Command | What it does |
|---|---|
| `omc phone setup` | Installs the phone and asks for the settings. Needs `OMC_PHONE=1`. |
| `omc phone start` | Starts the voice process, waits up to 30 seconds until it is registered with LiveKit, and checks the session. Needs `OMC_PHONE=1`. |
| `omc phone stop` | Stops the voice process. A call in progress ends first. |
| `omc phone status` | Shows the switch, whether the phone is installed, the voice process, the call and the session. Shows no numbers and no keys. |
| `omc phone status --latency` | Also shows the silence before the answers, from the saved turns. |
| `omc phone call` | Calls your own number. Needs `OMC_PHONE=1`. An agent runs it only when you asked for a call in this conversation. |
| `omc phone remove` | Ends the call and the session, deletes the trunks and the files. |

## What is stored, and how to switch it off

Most of what the phone writes is in one folder for the phone under the OMC state directory, the bridge inbox included. Two
things lie outside it: the `phone` object of `calls.json`, and the transcript of the session (see below).

| What | Where | Notes |
|---|---|---|
| Settings without keys | `runtime.json` in the phone folder, mode 0600 | Includes your numbers, the Twilio account id, the language and the voice id. |
| Keys | `secrets.env` in the phone folder, mode 0600 | LiveKit, OpenAI, Fish Audio and the SIP password. The Twilio Auth Token is never stored. |
| Phone settings | the `phone` object of `calls.json`, in `.omc/voice/` of the Claude config directory | Other keys of `calls.json` belong to OMC and are not touched by the phone. |
| Turns of calls | `calls/turns.jsonl` in the phone folder, mode 0600 | Timings of each turn. With `storeText` on, also the words of both sides. |
| Session folder | `session/` in the phone folder | Holds `CLAUDE.md` and the trust Claude Code gave the folder. |
| Installed code | `versions/` in the phone folder | A copy of the phone code and its virtual environment. |
| Run files | `run/` in the phone folder | Lock files, the pid of the voice process and the hourly counter. |
| Bridge inbox | `run/bridge` in the phone folder | Short messages between the call and the session. The folder is cleared when the voice process starts. |
| Transcript of the session | `projects/` in the Claude config directory, in the folder named after `session/` | The words of both sides of each call, whatever `storeText` says. |

**Keys.** The keys lie in `secrets.env`, in a file that your own account can read. The session is refused reading that file:
its permissions deny reading it, and the gate refuses a command that runs a program and names it. That guards against a mistake, not against
someone who wants to get around it.

**Text of calls.** Setup asks whether to save the text of calls. By default the text is not saved: an empty answer, or a missing
`storeText` key in the `phone` object of `calls.json`, means no. Answer yes, or set `"storeText": true` in that object, to save it;
`"storeText": false` stops saving it. The timings are saved in every case. That setting covers only `calls/turns.jsonl`. The words of a call
also stay in the transcript of the Claude Code session, under `projects/` in the Claude config directory, and `omc phone remove`
does not delete them. The folder of that transcript is named after the session folder (`session/` in the phone folder), with
every character other than a letter or a digit replaced by `-`; a name longer than 200 characters is cut and a hash is added.
Delete the transcript files in that folder to remove the words. To remove the text in `calls/turns.jsonl`, delete that file, or
run `omc phone remove`.

**LiveKit recording.** The phone turns off LiveKit's own recording of the call for its sessions, so LiveKit does not keep the sound or the transcript.

**Switching the phone off.** Leave `OMC_PHONE` unset. Run `omc phone stop` to stop the voice process. To delete all
of it, run `omc phone remove`.

## What the session may do, and what it refuses

The session runs in Claude Code's auto permission mode. Ordinary tools run without a question. The project folders you gave at
setup are the working folders of the session, not a barrier: it can reach other files as a session at the computer can. It runs
with your Claude Code login. It does not receive the
Twilio, Fish Audio, OpenAI, LiveKit or SIP keys.

Some actions are irreversible. The session refuses them in this version, and says on the call that it did not do them and that
the owner can approve them at the computer:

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

## Removing the phone

```sh
omc phone remove
```

Remove does this, in order:

1. Waits for a call in progress to end, and stops the voice process.
2. Ends the session.
3. Deletes the trunks, when setup may have made one: the Twilio trunk `omc-phone` with its credential list `omc-phone`, and the LiveKit trunk `omc-phone-twilio`. Setup may have made one when `calls.json` names a trunk or `runtime.json` exists, because setup writes `runtime.json` before it creates the trunk. Without either, this step is skipped and prints nothing. It asks for the Twilio Auth Token unless `OMC_TWILIO_AUTH_TOKEN` is set, and does not store it.
4. Deletes the phone folder, the bridge inbox in it, and the `phone` object of `calls.json`. Every other key of `calls.json` stays.

When a first setup fails after it has created a trunk and cannot remove that trunk itself, it keeps the phone files, so `omc phone remove` can delete the trunk. Until `omc phone remove` has removed those files, a new setup refuses to run, before it asks anything. Otherwise a failed setup removes the files it created and gives back the bytes of the files it changed.

If Twilio or LiveKit refuses, or a step fails, remove stops there and keeps the settings. The message says so. Run
`omc phone remove` again to finish. One exception is an install that never finished, whose `calls.json` has no trunk id.
When its trunks cannot be removed, remove asks `Delete the phone files anyway? (yes/no)`. Only `yes` deletes the files, because setup refuses to run while they stay; after `yes` a second remove cannot find those trunks, so it prints the trunks to delete by hand (the SIP trunk and the credential list `omc-phone` in the Twilio
console, and the outbound trunk `omc-phone-twilio` in LiveKit), then exits with code 1; any other answer keeps the settings. The same question comes when the phone's
Python environment is missing and the install never finished. The settings are kept when the Twilio Auth Token is empty,
and after any failure of an install that did finish.

Remove does not close your Twilio or LiveKit accounts, does not release your phone number, and does not delete the
voice you chose at Fish Audio.
