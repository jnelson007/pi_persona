#!/usr/bin/env bash
# install.sh — deploy pi-voice to the live locations.
#
#   ./install.sh               full install
#   ./install.sh --skip-acks   skip the (slow) ack bake
#   ./install.sh --skip-venv   reuse an existing venv
set -euo pipefail
cd "$(dirname "$0")"

SKIP_ACKS=0
SKIP_VENV=0
for a in "$@"; do
  case "$a" in
    --skip-acks) SKIP_ACKS=1 ;;
    --skip-venv) SKIP_VENV=1 ;;
    *) echo "unknown flag: $a" >&2; exit 2 ;;
  esac
done

VENV="$HOME/.venvs/chatterbox"
VOICES="$HOME/voices"
EXT="$HOME/.pi/agent/extensions/persona.ts"
RT="$HOME/.pi/agent/pi-tts"
UNIT="$HOME/.config/systemd/user/tts-daemon.service"

say() { printf '\n== %s\n' "$*"; }

say "1/6 venv + chatterbox"
if [ "$SKIP_VENV" -eq 1 ]; then
  echo "skipping (--skip-venv); using $VENV"
else
  [ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
  "$VENV/bin/python" -m pip install -q --upgrade pip
  "$VENV/bin/python" -m pip install -q \
    "chatterbox-tts==0.1.7" soundfile numpy
  "$VENV/bin/python" -m pip check
fi
PY="$VENV/bin/python"

say "2/6 deploy daemon files -> $VOICES"
mkdir -p "$VOICES"
cp daemon/tts-daemon.py daemon/tts-client.py daemon/tts-gen.py \
   daemon/ack-lines.json "$VOICES/"
chmod +x "$VOICES/tts-daemon.py" "$VOICES/tts-client.py" "$VOICES/tts-gen.py"

# Voice sample is NOT in git (privacy). Deploy if present; otherwise the
# daemon will still start, but /speak and ack-bake need it at runtime.
if [ -f daemon/reference.wav ]; then
  cp daemon/reference.wav "$VOICES/reference.wav"
else
  echo "NOTE: daemon/reference.wav not found (it is gitignored by design)."
  echo "      Voice output will not work until you place a 10-20s WAV sample"
  echo "      at daemon/reference.wav (or set TTS_REFERENCE) and re-run install."
  if [ "$SKIP_ACKS" -eq 0 ]; then
    SKIP_ACKS=1
    echo "      -> auto-skipping the ack bake for the same reason."
  fi
fi

say "3/6 deploy pi extension"
mkdir -p "$(dirname "$EXT")"
cp extension/persona.ts "$EXT"

say "4/6 runtime dirs + acks"
mkdir -p "$RT/acks"
if [ "$SKIP_ACKS" -eq 1 ]; then
  echo "skipping ack bake (--skip-acks)"
else
  "$PY" "$VOICES/tts-gen.py"
fi

say "5/6 systemd unit"
mkdir -p "$(dirname "$UNIT")"
cp systemd/tts-daemon.service "$UNIT"
systemctl --user daemon-reload
systemctl --user enable tts-daemon.service

say "6/6 voicekit patch"
bash patches/voicekit-patch.sh || echo "patcher reported an issue (continuing)"

cat <<EOF

Done. Restart pi fully (not /reload) to load the extension.
Verify:   tts-clone "hello world"
Logs:     tail -f $RT/tts.log
Status:   systemctl --user status tts-daemon
EOF
