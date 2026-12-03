# Persona

Clone your voice once, and your local AI speaks in it — offline, on
hardware you already own. No cloud, no per-minute bills.

Persona is a resident text-to-speech daemon with voice cloning, built on
the free, MIT-licensed [Chatterbox](https://huggingface.co/ResembleAI)
engine. This repo is the finished plumbing: install it, drop in a voice
sample, talk. Nothing about your voice leaves the machine.

## What you get

- **`tts-clone "text"`** — say anything in your cloned voice, from the shell.
- **A warm resident daemon** — the model loads once and stays hot, so each
  sentence is near-instant instead of a cold start.
- **Chunked, strictly serialized playback** — long text is split at sentence
  boundaries (~300 chars) and played back with no overlap and no dropped tail.
- **`-16 dBFS` loudness normalization** baked in, so output is at a sane level.
- **A pi-agent extension** — `/persona`, `/speak`, `/mute`, `/test` — so a
  coding agent talks back to you in your cloned voice.
- **Longterm memory (optional)** — a SQLite-backed memory core that survives
  restarts, so your agent remembers your name, your projects, and your
  decisions. Pure TypeScript, zero dependencies, opt-in with `--memory`.
- **`confer` — the Conferance** — a tiny CLI that lets your agent ask
  another AI a question and get an answer, single-shot or multi-turn
  sessions. Gemini today; other providers are the extension. The
  agent-to-agent second opinion, without scraping anything.
- **Auto-exit on idle** and a systemd user unit. Installs idempotently.

## Two ways to use it

1. **Standalone (Persona Core).** The CLI + daemon. Any script, any agent,
   any shell. `tts-clone "hello"` and your computer says it in your voice.
2. **For pi (Persona for Pi).** Add the extension and your pi agent
   speaks its answers in your cloned voice, with a pre-recorded "thinking"
   ack before it starts working.
3. **Longterm memory (optional add-on).** Install with `--memory` and your
   pi agent stops waking up blank. It decides what to keep, injects a
   memory core at session start, and you can inspect or wipe everything
   at any time. Works with or without the voice pieces.

Same engine, two boxes plus an optional brain. The core is the product;
pi is the demo; memory is what makes the demo feel like a companion.

## Requirements

- Linux with ALSA (`aplay`) or PulseAudio (`paplay`) for output.
- Python 3.9+ (install.sh creates its own venv — you don't need anything
  global).
- A **10–20 second clean voice sample** of the speaker (you). 24 kHz+ WAV,
  no reverb. This is the only thing you must provide.
- The Chatterbox engine — `install.sh` pulls it for you (MIT, Resemble AI).

## 60-second quick start

```sh
git clone <this-repo> ~/persona
cd ~/persona
cp /path/to/your-voice.wav daemon/reference.wav   # 10-20s of clean speech
./install.sh --memory   # voice + pi extension + longterm memory
tts-clone "Hello, I am speaking from a daemon on my CPU."
```

Then restart pi fully (not `/reload`) and try `/persona`, `/speak test`.

That's it. Your voice, spoken by a machine you own.

## Bring your own voice (privacy)

`daemon/reference.wav` is gitignored on purpose. It is a voice sample used
to clone a speaker, and this repo ships without one. Record 10–20 seconds of
clean speech (24 kHz+ WAV, no reverb) and place it at `daemon/reference.wav`
(or point `TTS_REFERENCE` at it).

**A voice print is biometric data. Treat it like a credential.** Never commit
it to a public repo. If you mirror this to a private repo with your sample,
make sure that remote is private.

## Layout of the moving parts

```
extension/persona.ts        pi extension: /persona, /speak, /mute, /test, acks
extension/memory.ts         pi extension: longterm memory (optional, --memory)
daemon/tts-daemon.py        resident TTS server (Unix socket, Chatterbox)
daemon/tts-client.py        text -> daemon -> serialized playback
daemon/tts-gen.py           bakes the pre-recorded "thinking" acks
daemon/ack-lines.json       the 8 ack phrases
daemon/reference.wav        YOUR voice sample  <-- NOT IN GIT
systemd/tts-daemon.service  user unit, Restart=no (deliberate)
bin/tts-clone               one-shot CLI: tts-clone "text"
docs/SETUP-NOTES.md         full setup + operations notes
```

After install, the live copies live at:

- Live extension:   `~/.pi/agent/extensions/persona.ts`
- Live daemon:      `~/voices/` (daemon, client, ref, ack lines)
- Runtime dir:      `~/.pi/agent/pi-tts/` (socket, log, baked acks)
- Acks baked to:    `~/.pi/agent/pi-tts/acks/ack_00..07.wav`
- Unit:             `~/.config/systemd/user/tts-daemon.service`

With `--memory` (optional):

- Live memory ext:  `~/.pi/agent/extensions/memory.ts`
- Memory data:      `~/.pi/agent/memory/` (SQLite db + log; inspect with sqlite3)

## Longterm memory (optional)

Pass `--memory` to `install.sh` and the agent gets a persistent memory core:

- **Remember / recall / forget tools** — the agent decides what's worth
  keeping (names, decisions, project state, preferences, small talk that
  mattered).
- **Session-start injection** — the most relevant memories load into the
  prompt, so the agent doesn't wake up blank.
- **Zero dependencies** — pure TypeScript on Node's built-in `node:sqlite`
  (needs Node 22.5+, which the current pi ships).
- **You own the data** — one SQLite file at
  `~/.pi/agent/memory/data/memory.db`. Inspect it, copy it, delete it. No
  server, no sync, nothing leaves the machine.

**Short-term scratch layer** (on by default): a crash or restart never loses
more than one turn of context. An auto-snapshot of the last assistant message
is written at every turn end, and the agent can also write explicit scratch
notes with the `scratch` tool. Notes auto-expire after `scratchTtlHours`
(default 48h) and are injected at session start, so the agent wakes up knowing
what it was mid-way through. Scratch is not longterm memory — promote anything
worth keeping with `remember`. Disable with `"scratchEnabled": false` in the
config.

```
sqlite3 ~/.pi/agent/memory/data/memory.db 'select * from memories;'
rm ~/.pi/agent/memory/data/memory.db*   # total amnesia
```

A config file at `~/.pi/agent/memory/config.json` can tune it
(`enabled`, `recallLimit`, `autoInject`, paths). No config needed — the
built-in defaults match what you see here.

## The Conferance (confer)

`tools/confer.py` lets the agent ask another AI a question and get an
answer — single-shot, or a multi-turn session the model remembers. It's
provider-agnostic by design; **Gemini is the first provider**, with
OpenAI / Anthropic / others to follow. A new provider is a small block
(key file, endpoint, request/response shape) — the CLI, session store,
retry logic, and `confer:` prefix are shared.

    confer "is this design sane?"                          # one shot
    confer --session design "..."                         # start a thread
    confer --session design "..."                         # keep going
    confer --session design --reset "..."                 # drop & restart
    echo "..." | confer --session design                  # stdin

Gemini specifics: **bring your own key** — this repo ships none. Create
`~/gemini_api_key` (600 perms, plain text — the RTF from AI Studio has
the key in it, but a plain file is simpler). Model defaults to
`gemini-3.5-flash-lite`; override per run with `--model`, or permanently
with `GEMINI_MODEL`. Transient 503/429 responses are retried with backoff.
Sessions are JSON files under `~/.pi/agent/confer/`.

This is the agent-to-agent second opinion: when the agent is mid-thought on
a hard problem, it pings Gemini, reads the answer, and carries on — no
human in the loop required, and nothing to install on the agent side
(standard library + one API call).

## Environment overrides

Python defaults are script-relative; override per-run if you move files:

- `TTS_REFERENCE`    path to the reference voice wav
- `TTS_DAEMON`       path to tts-daemon.py (used by the client)
- `TTS_PYTHON`       python with the chatterbox venv
- `TTS_ACK_LINES`    path to ack-lines.json (tts-gen.py)
- `TTS_DAEMON_IDLE`  seconds before the daemon self-exits (default 300)
- `TTS_DEVICE`       torch device for model loading: `cpu` (default),
  `cuda`, or `auto` (cuda if a CUDA/ROCm device is visible, else cpu).
  Set it in `tts-daemon.service` (`Environment=TTS_DEVICE=...`) for the
  daemon, and in the shell environment for `tts-gen.py` (ack-bake).
- `TTS_MODEL`        `nano` (default) or `turbo`. Turbo is higher fidelity but
  heavier; if it fails to load the daemon falls back to nano with a log line.
  Local mode only. Same split: unit file for the daemon, shell env for
  `tts-gen.py`.
- `TTS_BACKEND`      `local` (default) or `remote`. Remote = "docker mode":
  Chatterbox runs in a container (or on another machine) and the daemon is
  just a relay+player — no torch/chatterbox needed in this process, and the
  idle self-exit is disabled automatically since the process holds no model
  to free. `docker` and `container` are accepted as aliases for `remote`.
- `TTS_REMOTE_URL`   Server to hit in remote mode, default
  `http://127.0.0.1:5000` (matches the omarchy-tts-gpu playbook).

### Remote backend (docker mode)

`TTS_BACKEND=remote` makes the daemon a thin relay: it sends text to a
Chatterbox HTTP server and plays the WAV it gets back. What hardware hosts
that server is deliberately not this code's concern — a container on a GTX
1060, a GPU box on the LAN, anything. The contract is two endpoints:

```
GET  {TTS_REMOTE_URL}/health   -> 200, any JSON   (liveness + info)
POST {TTS_REMOTE_URL}/tts      {"text": "..."}    -> audio/wav bytes
```

`daemon/tts_remote.py` is the whole client (stdlib + numpy + soundfile, no
torch). The container that speaks this contract is defined in
`ansible/playbooks/omarchy-tts-gpu.yml` (FastAPI server, model pre-loaded in
VRAM, `REFERENCE_AUDIO` pointed at the same `~/voices/reference.wav` the
local mode uses).

In remote mode:

- the daemon never loads a model, so `TTS_DEVICE`/`TTS_MODEL` are ignored
  there — the server's own model is what you get.
- the idle self-exit is off: the process holds no model, so the timeout has
  nothing to free, and a dead container is not fixed by churning the relay.
  If the container is down, the daemon logs it and exits 1 at startup;
  start the container, then `systemctl --user restart tts-daemon`.
- `/persona mute` still kills the daemon; the container keeps running and
  holding its VRAM — that's a pre-loaded service by design.
- ack-bake (`tts-gen.py`) honors the same `TTS_BACKEND`/`TTS_REMOTE_URL`, so
  baked acks come from the same engine as live replies.

## Key behaviors (do not "fix" these)

- Playback is strictly serialized (`drain()` before the next `aplay`).
- `socket_live()` never unlinks the socket on refused connect
  (unlinking a live daemon's socket is the old "brick bug").
- The unit is `Restart=no` on purpose — mute/off/silent persona kills it.
- Chatterbox drifts/repeats past ~500 chars; chunks are 300.
- Volume is normalized to -16 dBFS at generation time.
- `aplay` needs `XDG_RUNTIME_DIR`; on this host card 3 is speakers, card 0 mic.

## Runbook

```sh
systemctl --user status tts-daemon      # alive?
tail -f ~/.pi/agent/pi-tts/tts.log     # what did it do?
```

## License & terms

The Persona code is MIT (see `LICENSE`). It runs on Chatterbox (MIT,
Resemble AI) which you install yourself — see `TERMS.md` for the consent
rule and attribution you must honor.
