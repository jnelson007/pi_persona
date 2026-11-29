# pi-voice

Personal voice stack for [pi](https://pi.dev): persona switching with
auto-speech, a resident Chatterbox Nano TTS daemon, and a pre-recorded
"thinking" ack system.

## What's in here

```
extension/persona.ts        pi extension: /persona, /speak, /mute, /test, acks
daemon/tts-daemon.py        resident TTS server (Unix socket, ChatterboxTurbo)
daemon/tts-client.py        text -> daemon -> serialized playback
daemon/tts-gen.py           bakes the pre-recorded "thinking" acks
daemon/ack-lines.json       the 8 ack phrases
daemon/reference.wav        YOUR voice sample (24 kHz WAV)  <-- NOT IN GIT
systemd/tts-daemon.service  user unit, Restart=no (deliberate)
patches/voicekit-patch.sh   pi-voicekit 0.6.8 saveConfig crash guard
bin/tts-clone               one-shot CLI: tts-clone "text"
docs/SETUP-NOTES.md         full setup + operations notes
```

## Bring your own voice

`daemon/reference.wav` is gitignored on purpose. It is a voice sample
used to clone a speaker, and this repo ships without one. To use the
stack, record 10-20 seconds of clean speech (24 kHz+ WAV, no reverb),
and put it at `daemon/reference.wav` (or point `TTS_REFERENCE` at it).

The same file is deployed to `~/voices/reference.wav` by install.sh.

## Privacy

If you ever commit your own voice sample to a *private* mirror, make
sure the remote is private. A voice print is biometric data; treat it
like a credential.

## Quick start (fresh machine)

```sh
git clone <this-repo> ~/pi-voice
cd ~/pi-voice
./install.sh          # venv + chatterbox 0.1.7 + acks + systemd + extension
tts-clone "hello"     # or use the TTS_* env paths from below
```

Then restart pi fully (not /reload) and use `/persona`, `/speak test`.

## Layout of the moving parts

- Live extension:   `~/.pi/agent/extensions/persona.ts`
- Live daemon:      `~/voices/` (daemon, client, ref, ack lines)
- Runtime dir:      `~/.pi/agent/pi-tts/` (socket, log, baked acks)
- Acks baked to:    `~/.pi/agent/pi-tts/acks/ack_00..07.wav`
- Unit:             `~/.config/systemd/user/tts-daemon.service`

## Environment overrides

Python defaults are script-relative; override per-run if you move files:

- `TTS_REFERENCE`  path to the reference voice wav
- `TTS_DAEMON`     path to tts-daemon.py (used by the client)
- `TTS_PYTHON`     python with the chatterbox venv
- `TTS_ACK_LINES`  path to ack-lines.json (tts-gen.py)
- `TTS_DAEMON_IDLE` seconds before the daemon self-exits (default 300)

## Key behaviors (do not "fix" these)

- Playback is strictly serialized (`drain()` before the next `aplay`).
- `socket_live()` never unlinks the socket on refused connect
  (unlinking a live daemon's socket is the old "brick bug").
- The unit is `Restart=no` on purpose — mute/off/silent persona kills it.
- Chatterbox Nano input limit is ~500 chars; chunks are 300.
- Volume is normalized to -16 dBFS at generation time.
- `aplay` needs `XDG_RUNTIME_DIR`; card 3 is speakers, card 0 is the mic.

## The voicekit patch

`patches/voicekit-patch.sh` guards the `saveConfig` call in
`pi-voicekit 0.6.8` (voice.ts:2689) that threw "refusing to overwrite
with defaults" and exited pi silently. Version-gated: no-ops elsewhere.

Known gap: only one of five call sites is guarded (see session notes in
`~/Work/pi-voice-session-notes.md`). If pi dies silently again, check
lines 3146, 3185, 3199, 3232 in voice.ts.

## Runbook

```sh
systemctl --user status tts-daemon      # alive?
tail -f ~/.pi/agent/pi-tts/tts.log     # what did it do?
pi-tmux sessions && pi-tmux resume <id>   # recover a conversation
```
