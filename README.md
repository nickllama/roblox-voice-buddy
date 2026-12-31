# Robo

**Voice buddy for kids building games in Roblox Studio.** A child holds a button
and speaks, Robo answers out loud in simple words and builds the thing right
inside the open Roblox Studio place.

Under the hood: a local Node process + [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview)
driving `claude` + the built-in [Roblox Studio MCP server](https://create.roblox.com/docs/studio/mcp)
+ a Microsoft Edge app-mode page for speech recognition and neural TTS. Windows 11 x64.
A tool allowlist and a Luau guard keep the agent away from HTTP, purchases, publishing and,
unless the parent turns saving on, DataStores; a PIN-protected parent panel shows the log, edits the prompt and
approves risky actions. Architecture and the reasoning behind it: [docs/plan.md](docs/plan.md).
MIT licensed.

## Install on the child's PC

One line in PowerShell under the child's Windows account:

```powershell
irm https://raw.githubusercontent.com/nickllama/roblox-voice-buddy/main/scripts/bootstrap.ps1 | iex
```

It installs Git and Node.js if they are missing (winget), clones the repository into `C:\Robo`
(or `$env:ROBO_DIR`), installs Claude Code and dependencies, asks for the child's language and
the parent PIN, runs `claude auth login` (open the link on your own PC, paste the code), and
starts Robo. Running it again updates instead of reinstalling.

Two things stay manual: the Claude sign-in code, and once inside Roblox Studio:
**Assistant → … → Manage MCP Servers → Enable Studio as MCP server**.

The "Robo" desktop shortcut starts everything afterwards: update from git, the server, the Edge window.
On every page load Robo checks the browser (speech recognition, voices for the configured
language, audio streaming) and writes hints into the log and the parent panel when a chosen
provider cannot work.

<details>
<summary>Manual install</summary>

```powershell
git clone https://github.com/nickllama/roblox-voice-buddy C:\Robo
cd C:\Robo
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
& "$env:USERPROFILE\.local\bin\claude.exe" auth login   # open the link on your own PC, paste the code here
```

Then set `language` and `parentPin` in `config\config.json` and run `scripts\launch.ps1`.
</details>

### Signing in to Claude from the panel

When Health says Claude is not signed in (or "Claude could not answer"), press **Sign in to Claude**
under Health, also from your phone. Open the link it shows, sign in with your Claude account, paste the
code the page gives you into the panel and press **Send code**. Robo runs `claude auth login` on its PC
for you, types the code in and restarts its conversation. A wrong code shows Claude's message and you
can paste again.

### Staying signed in to Claude

The installer puts Claude Code at `%USERPROFILE%\.local\bin\claude.exe`, which is usually not on
PATH, so call it by that path. A normal sign-in ends after a while ("Not logged in" in Health). For a
one-year sign-in, press **Get a one-year token** under Health in the parent panel: open the link,
sign in, paste the code the page shows. Robo runs `claude setup-token` in a hidden terminal (node-pty)
and keeps the token it prints, without showing it anywhere. A token made elsewhere with
`claude setup-token` (it starts with `sk-ant-oat`) can also be pasted into **Long-lived token**. Robo keeps it in
`config\config.json` only, passes it to Claude as `CLAUDE_CODE_OAUTH_TOKEN` and restarts its
conversation; Health then says "signed in (long-lived token)". **Remove** goes back to the normal
sign-in. The token gives access to your Claude subscription: do not share it.

### Updates

Robo checks GitHub every 10 minutes and, when idle, pulls changes and restarts
itself. The parent panel has "Check" and "Update now" buttons.

- **Public** repository: nothing to configure.
- **Private** repository: the child's PC needs a read-only token.
  GitHub → Settings → Developer settings → Fine-grained tokens → access to the one
  repository, permission Contents: Read-only. Then, once:
  `git remote set-url origin https://<TOKEN>@github.com/nickllama/roblox-voice-buddy`.

### Secrets

Secrets (PIN, ElevenLabs and Deepgram keys) live only in `config\config.json`, which
is not committed to git. The child's name and personal prompt edits go into
`config\prompt.local.md`, also outside git. Before a commit, `npm run check-secrets`
scans tracked files for keys.

## Language

`config.language` in `config\config.json` is a BCP-47 tag (`"en-US"` by default in
`config.example.json`; set `"ru-RU"`, `"de-DE"` and so on as needed). It drives three things:

- the language of speech recognition and TTS in the browser (Web Speech API, Edge voices,
  Deepgram and ElevenLabs);
- the set of child-facing phrases: on-screen statuses and spoken system phrases such as
  "let me think" live in `server/src/i18n.ts` and `ui/i18n.js`, with `en` and `ru` shipped
  and `en` as the fallback;
- the first lines of the system prompt, telling Claude which language the child speaks and that every word is read aloud.

The system prompt `config/prompt.md` is written in English; parents add their own notes in
`config/prompt.local.md` in any language. Sample child utterances for prompt runs are in
`tests/phrases.en.json` and `tests/phrases.ru.json`.

Edge TTS picks a voice matching the regular expression `tts.edge.voiceMatch`
(default `Online \(Natural\)`) among the voices whose `lang` matches `config.language`.

## Checks and keys: the parent panel

Open `http://localhost:3777/parent` (or `http://<child-pc-ip>:3777/parent` from your phone), enter
the PIN. The **Health** block shows, with what to do when something is off:

- Claude: signed in or not (`claude auth status` on the child's PC);
- Roblox Studio: launcher found, and whether an open place answers (Robo asks Studio's MCP launcher
  directly at start and every minute, no Claude involved);
- the Robo window: speech recognition available, voices for the configured language, audio streaming;
- recognition: the last error with a hint, or what the last test heard.

**Test voice** speaks a phrase on the child's PC. **Test recognition** listens for four seconds on the
child's PC and shows the words it heard. **Settings** holds the child's language, the Claude model
(applied at once when Robo is idle, the conversation continues), whether Robo may playtest on its own
(off by default: it plays the game only when the child asks to check it), whether Robo may save player
progress (off by default; on lets it write a DataStore script so coins, levels and builds survive leaving
the game: also enable Game Settings → Security → Enable Studio Access to API Services in Studio for
playtests, and publish again), the play time and break
(45 minutes from the child's first command, then a 15-minute break with a countdown on the child's page;
"Break now" and "Continue now" buttons; the game is kept), the Robo window size and corner
(applied on the next start), the recognition and speech providers, and the Deepgram, Fish Audio and
ElevenLabs keys; keys are written only to `config\config.json`.

Health also shows Claude usage: tokens in and out, steps and duration of the last request, totals since
start with the SDK's list-price estimate (a subscription is not billed per token), and the subscription
window with its reset time. **Days with Robo** is the per-day table kept across restarts in
`workspace\stats.json`: play time (gaps under 10 minutes between the child's commands and Robo's answers,
so time away is not counted), first and last command, commands, requests, steps, tokens, cost estimate
and breaks, for the last 14 days with a total line. **Publish game** sends Alt+P to the Studio window. When the child asks Robo
to publish, Robo gets the game ready (spawn point, one playtest) and asks you in the panel with a one-line
summary; "Allow" sends the same Alt+P once, "No" or two minutes of silence means not now. "Allow this
game" publishes and lets Robo publish later updates of the same game without asking; the panel shows it
under the buttons, and **New game** or **Revoke publishing** ends it (kept in `workspace\publish.json`).
Claude has no other way to publish.

Typical fixes: `network` from browser recognition means Windows blocks online speech
(Settings → Privacy & security → Speech → Online speech recognition) or there is no internet;
otherwise paste a Deepgram key and pick Deepgram. Edge voices silent or missing for the language:
pick **Fish Audio** (free `s3-pro-free` model, key from fish.audio, and a voice: paste voice IDs or links to
voice pages into "Add voices to the list", Robo fetches their names and keeps the list only in `config\config.json`;
pick one and save. With nothing chosen the first listed voice for the child's language is used, and Health warns
when there is none, because then nothing pins the voice) or
**ElevenLabs** (paid, key and voice ID). Both stream audio while Claude is still talking.

For scripting: `scripts\check-studio.ps1` runs one Claude call against Studio and prints the raw
MCP status.

### Bedtime

Off by default; turn it on in **Settings** with the warning time, bedtime, wake time and the family's
time zone (an IANA name such as `Europe/Berlin`). At the warning time Robo says how many minutes are
left; at bedtime it says good night and stops working until the wake time, and the page shows "see you
tomorrow". A task in progress is finished first and good night comes right after it (one still running
15 minutes later is stopped); a new command after bedtime gets good night instead. Defaults: warning
19:45, bed 20:00, wake 07:00. "Continue now" in the panel lets the
child go on for the rest of that night. The times follow the configured zone, not the PC's, and the PC
clock is checked against the internet every 30 minutes, so a wrong PC clock does not shift bedtime.

### Stopping Robo by voice

At any moment the child can say "Stop", "Прекрати", "Останови стройку", "Хватит" and the like. Robo
stops the current work and its speech and says "Okay, stopping the build" ("Хорошо, останавливаю
стройку"). With the button: press, say it (pressing already stops the work). In hands-free mode it
works without the button, also while Robo is talking; "Stop, Robo" still ends the conversation. A
command that merely contains the word ("put a stop sign here") is not a stop.

### Multiplication before every task

Off by default; turn it on in **Settings**. When the child gives Robo a task, Robo first says "First
tell me the times table" and asks questions: the tables listed in Settings (2, 3, 4 to start) times 2
to 10, mixed. Robo keeps the task and starts it after 1 right answer (set in Settings); a wrong answer
hears the right one and gets another question. "I don't know" counts as wrong. After 3 wrong answers or
phrases without an answer Robo says the answer and does the task anyway. When Robo has just asked the
child something, the reply is part of the same task and gets no quiz. Another task said instead of an answer replaces the kept one, and the question is repeated;
"Stop" ends the quiz and forgets the task. Each finished quiz earns a star, and every 10 right answers
(set in Settings, 0 = none) Robo also builds a small surprise in the game. Robo checks the answers
itself, so the questions cost no Claude requests. The child cannot switch the practice to other maths
by asking Robo: only the settings change it. Progress is kept in `workspace\math.json` and Health shows
stars, right answers and learned facts per table.

### English phrases before every task

Off by default; turn it on in **Settings** ("English phrases before every task"). It is for a
Russian-speaking child: the child's language must be Russian. Robo asks primary-school phrases before the
task, two right answers per task by default: greetings, colours, numbers, animals, family, things,
then short sentences such as "I like it" or "Let's play" (`server/src/english.ts`, about 90 phrases).
Mixed mode: a new phrase is "repeat after me" ("Повтори за мной: Hello. Это значит «привет»"); after two
right repeats Robo asks it the other way ("Как по-английски будет «привет»?"), and a wrong translation
sends it back to repeating. New phrases come a few at a time, in order. The answer is checked leniently,
by how it sounds, so a child's accent and Edge's Cyrillic spelling ("хэллоу") both count. The same rules
as multiplication apply to "I don't know", three misses, another task said instead of an answer, stars
and surprises. With multiplication also on, tasks take turns between the two. With Edge voices the
English phrase is said by an English voice; Fish Audio says the whole line itself. Progress is kept in
`workspace\english.json` and Health shows stars and how many phrases are met and learned.

### Hands-free mode

Off by default; turn it on in **Settings** ("Hands-free: Robo listens without the button"). The
microphone then stays open. "Robo, hello" ("Робо, привет", "Hey Robo") starts a conversation: every
phrase after it is a command with no button, and a phrase ends after the configured pause (1.5 s by
default). "Stop, Robo" ("Стоп, Робо") ends the conversation and stops whatever Robo is doing; two
minutes without a command end it too. The page shows which of the two states Robo is in, and plays a
rising or falling tone when it changes. The button keeps working as before.

What to know before turning it on:

- Robo does not listen while it speaks (it would hear itself), so it cannot be interrupted by voice;
  the button and the Stop button still do that. While it builds it listens only for the stop phrase.
- While Robo is awake, everything said in the room is a command: other people, a TV, a video.
- To find the wake phrase, speech goes to the recognition service. With Deepgram the page measures
  loudness itself and sends only the pieces that contain speech, so silence costs nothing; with Edge
  recognition the browser sends everything while the mode is on. Whatever is not for Robo is dropped
  on the PC and is not logged; the log only shows phrases that were half of the wake phrase, so you
  can see what recognition made of it.

## Parent mode

`http://localhost:3777/parent` on the same computer, or `http://<child-pc-ip>:3777/parent`
from a phone on the home network. The PIN is in `config\config.json`. The panel has the log,
the prompt, permissions, "new game", a text hint to Robo, and "allow deletion?" questions.

On the child's page, parent mode opens with a long press in the top right corner.

## Development

```bash
npm install
npm run typecheck
npm test             # unit: sentence splitting, text cleaning, Luau guard
npm run dev          # server with restart on edits
npm run dev:fake     # same, but a fake Studio from tools/ instead of Roblox Studio
npm run e2e          # live run: real Claude + fake Studio (requires Claude Code login)
```

The fake Studio (`tools/fake-studio-mcp.mjs`) mirrors the real tool names, keeps the
object tree in memory and writes calls to the file named by `ROBO_FAKE_LOG`. With it you
can develop and test the prompt on Mac or Linux without Roblox.

Config: `config/config.example.json` is in git, `config/config.json` is local.
Prompt: `config/prompt.md` is in git, `config/prompt.local.md` holds the parent's edits.

## License

MIT, see [LICENSE](LICENSE).

## Structure

```
server/src/agent      Agent SDK session, event parsing, sentence splitting
server/src/policy     Studio tool allowlist, canUseTool, Luau guard
server/src/speech     ElevenLabs and Fish Audio TTS (WebSocket streaming), Deepgram STT (streaming), TTS cache
server/src/i18n.ts    child-facing phrases per language (en, ru)
server/src/hotkey.ts  global push-to-talk key (uiohook-napi)
server/src/handsFree.ts  hands-free mode: wake phrase, stop phrase, quiet time
server/src/math.ts    multiplication quiz before every task: facts, answers, stars
server/src/english.ts English phrases before a task: phrase list, repeat/translate, lenient check
server/src/bedtime.ts bedtime warning and good night by the family's local time
server/src/claudeLogin.ts  Claude sign-in from the parent panel (runs claude auth login)
ui/                   child's page, browser STT/TTS, hands-free listening, parent panel, ui/i18n.js
scripts/              install, launch, shortcut, always-on-top, Studio check
config/               example config, prompt
tests/                unit tests and sample phrases (en, ru)
docs/plan.md          plan and architecture
```
