# Voice Setup Notes

## Manual Steps

### 1. Reference Audio
Place a ~10 second clean speech sample at:
  ~/voices/reference.wav
(16-bit, 24 kHz, mono)

### 2. Smoke Test (no pi needed)
  tts-clone "Hello world"
  # or through the daemon:
  ~/.venvs/chatterbox/bin/python ~/voices/tts-client.py "Hello from the daemon."

### 3. Voice Persona Mode (in pi)
  /persona mode talking    (activates voice speech rules)
  /persona mode coding     (back to normal text mode)
  /persona test            (speak a test line through the daemon)
  /persona mute            (stop the daemon, free its RAM)
  /persona mute off        (unmute)
  /persona speak <text>    (speak specific text)

Edit ~/.pi/agent/pi-tts/personas.json to customize the character.

### 4. Voice Settings (in pi)
  /voice-settings
  - STT: Parakeet (best accuracy) or Whisper base (fastest)
  - TTS: Chatterbox clone via daemon (your voice, ~2x real-time)

## Architecture
You speak -> Parakeet STT (CPU, ~1-2s) -> LLM -> Chatterbox daemon (cloned voice)

## TTS Daemon (resident, systemd-managed)
  ~/.config/systemd/user/tts-daemon.service   (Restart=no, idle-exits after 300s)
  ~/voices/tts-daemon.py     (loads the model ONCE, serves on a unix socket)
  ~/voices/tts-client.py     (starts it via systemctl if cold; shell one-liner)
  ~/.pi/agent/pi-tts/daemon.sock   (the socket)
  ~/.pi/agent/pi-tts/tts.log       (event trace)

  systemctl --user start|stop|status|enable tts-daemon.service
  journalctl --user -u tts-daemon.service -n 50
  tail -f ~/.pi/agent/pi-tts/tts.log

Lifecycle rules:
  - Voice ON + speaking  -> client starts the service on demand (cold ~9s model load)
  - /persona mute        -> sends __quit__, systemd stops it, RAM freed (Restart=no)
  - Idle 300s            -> daemon self-exits to free RAM; next line respawns it
  - Do NOT add Restart=always: it would defeat mute's purpose
  - The daemon removes any orphan socket file at startup before binding, and
    re-binds if the socket file disappears while it's alive (self-heal).
  - XDG_RUNTIME_DIR is set by the unit AND forced in the daemon env — required
    for aplay (without it: "Host is down").

## Upstream Bug to Watch
chatterbox norm_loudness float64 bug - workaround
(norm_loudness=False) is in the wrapper. Remove it once
fixed upstream (resemble-ai/chatterbox).

## pi-voicekit 0.6.8 crash patch
`saveConfig()` throws when it refuses to overwrite an existing `voice` block
with defaults; the settings panel never catches it, so pi exits with
"uncaughtException: Refusing to overwrite the existing voice settings".

Fix: a `safeSaveConfig` helper (try/catch + stderr log) defined right after
the `configSource` declaration in
`~/.pi/agent/npm/node_modules/pi-voicekit/extensions/voice.ts`, with ALL six
saveConfig call sites routed through it (migration save, panel delegate,
holdThresholdMs save, voice-speak-toggle save, onboarding-shown save,
headless onboarding delegate). A refused save logs "voice save refused"
instead of crashing. Source of truth: `~/pi-voice/patches/voicekit-patch.sh`
(public: github.com/jnelson007/pi_persona).

Re-apply after a pi-voicekit reinstall (the playbook does it automatically):
  bash ~/ansible/files/voicekit-patch.sh
The script is VERSION-GATED to known-affected versions (currently 0.6.8)
and idempotent: `patched` | `already-patched` | `skip: ...`.
Once upstream fixes it (check settings-panel.ts:877 for a try/catch),
remove the patch task from `omarchy-voice.yml` and drop the script.

---

## "Thinking" acknowledgement (fills the dead air)

So you don't sit in silence while the LLM reasons, a short line is spoken the
instant you start a turn (on `before_agent_start`). It's **pre-recorded** —
baked to WAV once — so it plays instantly via plain `aplay`: no model load, no
CPU stolen from the reasoning, works even when the resident daemon is stopped.

Pieces:
- `~/voices/ack-lines.json` — the ~8 short lines (edit to taste).
- `~/voices/tts-gen.py` — one-time bake to `~/.pi/agent/pi-tts/acks/`.
  Self-skips when up to date; regenerate when the lines change (or `--force`):
  `~/.venvs/chatterbox/bin/python ~/voices/tts-gen.py`
- `~/.pi/agent/pi-tts/acks/*.wav` + `acks.json` — the baked pool (extension picks one at random).

Flow per turn: you ask → a random "thinking" line plays (~1-2s) → (silence
while it reasons) → final reply spoken on turn_end.

Gates: only when a `speak: true` persona is active and not muted. Never
overlaps itself.
