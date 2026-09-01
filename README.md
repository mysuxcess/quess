# quess — live meeting question assistant

GitHub-style dark dashboard + a real-time question engine. Watch a live meeting,
and the moment the moderator says *"Does anyone have any questions?"*, your
top-ranked questions are already sitting in the queue — surfaced instantly.

## The pipeline (always-on, not on-trigger)
1. **Ingest** — a transcript line arrives (Telegram `/feed`, the dashboard feed box, or a mic/STT feed later).
2. **Classify** — cheap continuous checks on each line: topic shift, unresolved thread, moderator cue.
3. **Generate** — on each shift/unresolved thread (and every 15s while the queue is thin), an LLM
   (or a built-in heuristic fallback) writes questions into a **Priority Engine** queue.
4. **Surface** — the moderator cue does *not* generate from scratch; it just pulls the top-ranked
   questions already in the queue and drops into Question Mode.

## Question types & profiles
Stored as a profile object (`types`: `{enabled, weight}` per type). Each type maps to its own
prompt template; the weight feeds the priority score alongside "recurring / unresolved / active / high-impact" signals.

```json
{ "profile": "default",
  "types": {
    "clarifying":  { "enabled": true,  "weight": 1.0 },
    "risk":        { "enabled": true,  "weight": 1.2 },
    "ownership":   { "enabled": true,  "weight": 1.0 },
    "opportunity": { "enabled": false, "weight": 0.5 },
    "budget":      { "enabled": true,  "weight": 1.0 },
    "challenging": { "enabled": false, "weight": 0.8 }
  }
}
```

## Profiles, meetings & export
Five named profiles are seeded (`default`, `challenging`, `clarifying`, `risk`, `budget-review`).
Switch mid-meeting from the header dropdown, or in Telegram with `/profile challenging`. Each profile
is the same `types` object with different weights/enables, so "challenging mode" for a budget review or
"clarifying" for a technical walkthrough is one command.

Meetings are persisted — switch between them via the header dropdown (or `/api/meetings` +
`POST /api/meeting/:id/switch`). Export the current meeting as Markdown (`/api/export.md`, "Export"
button) or JSON (`/api/export`).

## Run it
```bash
cd ~/Desktop/quess
npm install
npm start          # -> http://localhost:4200
```
Open http://localhost:4200 and hit **Simulate meeting** to watch the full pipeline run end-to-end.

## Test it
```bash
npm test            # offline engine regression (classifier, surfacing, priority, focus)
```
The suite drives the pipeline against a throwaway temp DB (no server/network) and asserts
cue detection, topic-shift/unresolved classification, type-diverse surfacing, priority
ordering, (type,topic) dedupe, and profile switching.

**Live tests:**
- **Dashboard** — hit **Simulate meeting**, then **Trigger cue**; toggle types in the sidebar and watch re-ranking.
- **API** — `curl localhost:4200/api/state | jq .queue`, or `curl -X POST localhost:4200/api/ingest -d '{"speaker":"Moderator","text":"Any questions?"}'`.
- **Telegram** — set `TELEGRAM_BOT_TOKEN`, restart, then in the chat: `/feed Moderator: The deadline slipped`, `/queue`, `/focus risk,ownership`, `/profile challenging`, `/ask`.
- **LLM** — set `LLM_API_KEY`, restart, and compare generated questions against the heuristic baseline.

## Go live on Telegram
The standard Bot API can't read a live voice chat — so Telegram here is the **control/output
channel**, not the audio source (the audio path is a separate mic/STT companion, pluggable later).

1. Message **@BotFather** → `/newbot` → copy the token.
2. `export TELEGRAM_BOT_TOKEN=<token>` then `npm start`.
3. In the chat: `/start` for help. Feed live transcript lines with `/feed Name: text`, or just
   type plain text — every message is treated as a transcript line. `/focus risk,ownership` flips
   profile mid-meeting; `/ask` forces the cue; `/queue` shows the ranked list.

**Locked group / can't add the bot?** No problem — the bot doesn't need to be *in* the meeting group.
Message it in a **private DM** instead (any chat works), and mirror the meeting to it: forward the
group's messages (they keep their original speaker's name), or type `/feed Name: text`. The
questions appear in that chat and on the dashboard. The dashboard alone is fully self-sufficient —
the bot is just the "push questions into a chat" channel.

## Auto-follow a locked group (userbot)
To make quess follow the conversation *automatically* in a group the bot can't join, run a
**userbot** — a second Telegram login (your own account) that reads the group's new messages and
feeds them straight into the pipeline. No forwarding needed.

```bash
# 1. get api_id + api_hash at https://my.telegram.org
export USERBOT_API_ID=123456
export USERBOT_API_HASH=abc...
export USERBOT_CHAT=@yourgroup      # or the group's numeric id
node userbot-login.js               # enter phone + code once (saves .userbot-session.txt)
npm start                           # now it auto-follows the group
```

The userbot is owner-private and runs locally on your machine; it only reads the one chat you
point it at. (MTProto user clients are against Telegram ToS for spam/automation — reading your own
group at human scale is low-risk, but use a spare account if you're cautious.)

## Optional: real LLM (defaults to the built-in heuristic generator)
```bash
export LLM_API_KEY=...            # any OpenAI-compatible key (DeepSeek/OpenAI)
export LLM_BASE_URL=https://api.deepseek.com/v1   # optional
export LLM_MODEL=deepseek-chat    # optional
```

## Audio capture (live mic)
Hit **🎙 Listen** in the dashboard to capture your microphone and transcribe live in-browser via the
Web Speech API (Chrome/Edge — Firefox/Safari fall back to typing lines). Each finalized utterance is
fed into the same pipeline, so spoken words drive topics, unresolved-thread detection, and the
moderator cue exactly like typed lines.

- Put the mic near the speaker, or — for a remote call happening on this same machine — route the
  call's audio to the mic input (Windows: "Stereo Mix" or a virtual audio cable).
- For production-grade STT (speaker diarization, accent robustness), use the paid backend below instead
  of the browser recognizer — the downstream pipeline is unchanged.

## Speech-to-text (paid backends)
The **🔴 Record (STT)** button streams mic audio (MediaRecorder, any browser) to `/api/stt`, which
auto-dispatches to the configured engine:

- **Deepgram** (`DEEPGRAM_API_KEY`) — nova-2 + smart formatting; the recommended live-meeting engine.
- **OpenAI Whisper** (`OPENAI_API_KEY`, optional `WHISPER_MODEL`) — chunked; use if you already have an OpenAI key.

```bash
export DEEPGRAM_API_KEY=...   # or OPENAI_API_KEY=...
```

Audio is sent as ~2.5s opus/webm chunks and each transcript is fed straight into the question pipeline.
Both 🎙 Listen (free Web Speech API, Chrome/Edge) and 🔴 Record (paid STT, any browser) drive the same engine.
