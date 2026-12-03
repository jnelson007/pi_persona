#!/usr/bin/env bash
# install.sh — deploy pi-voice to the live locations.
#
#   ./install.sh               full install
#   ./install.sh --skip-acks   skip the (slow) ack bake
#   ./install.sh --skip-venv   reuse an existing venv
#   ./install.sh --memory      also install the optional longterm memory extension
set -euo pipefail
cd "$(dirname "$0")"

SKIP_ACKS=0
SKIP_VENV=0
MEMORY=0
for a in "$@"; do
  case "$a" in
    --skip-acks) SKIP_ACKS=1 ;;
    --skip-venv) SKIP_VENV=1 ;;
    --memory)    MEMORY=1 ;;
    *) echo "unknown flag: $a" >&2; exit 2 ;;
  esac
done

VENV="$HOME/.venvs/chatterbox"
VOICES="$HOME/voices"
EXT="$HOME/.pi/agent/extensions/persona.ts"
RT="$HOME/.pi/agent/pi-tts"
UNIT="$HOME/.config/systemd/user/tts-daemon.service"

say() { printf '\n== %s\n' "$*"; }

say "1/5 venv + chatterbox"
if [ "$SKIP_VENV" -eq 1 ]; then
  echo "skipping (--skip-venv); using $VENV"
else
  # Fail loud on machines where the venv module is missing (some distros
  # ship python3 without ensurepip/venv). A clear message beats a stack trace.
  if ! python3 -m venv --help >/dev/null 2>&1; then
    echo "ERROR: 'python3 -m venv' is not available on this machine."
    echo "  Debian/Ubuntu: sudo apt install python3-venv python3-pip"
    echo "  Fedora/Arch:   usually present; if not, install the venv/ensurepip package."
    exit 3
  fi
  [ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
  "$VENV/bin/python" -m pip install -q --upgrade pip
  "$VENV/bin/python" -m pip install -q \
    "chatterbox-tts==0.1.7" soundfile numpy
  "$VENV/bin/python" -m pip check
fi
PY="$VENV/bin/python"

say "2/5 deploy daemon files -> $VOICES"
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

say "3/5 deploy pi extension"
mkdir -p "$(dirname "$EXT")"
cp extension/persona.ts "$EXT"
if [ "$MEMORY" -eq 1 ]; then
  cp extension/memory.ts "$(dirname "$EXT")/memory.ts"
  mkdir -p "$HOME/.pi/agent/memory/data"
  say "3b/5 longterm memory extension"
  echo "memory extension deployed; data lives at ~/.pi/agent/memory/"
fi

say "4/5 runtime dirs + acks"
mkdir -p "$RT/acks"
if [ "$SKIP_ACKS" -eq 1 ]; then
  echo "skipping ack bake (--skip-acks)"
else
  "$PY" "$VOICES/tts-gen.py"
fi

say "5/5 systemd unit"
mkdir -p "$(dirname "$UNIT")"
cp systemd/tts-daemon.service "$UNIT"
systemctl --user daemon-reload
systemctl --user enable tts-daemon.service

cat <<EOF

Done. Restart pi fully (not /reload) to load the extension.
Verify:   tts-clone "hello world"
Logs:     tail -f $RT/tts.log
Status:   systemctl --user status tts-daemon
EOF

if [ "$MEMORY" -eq 1 ]; then
  cat <<EOF

Longterm memory is installed. The agent now keeps persistent memories in
~/.pi/agent/memory/data/memory.db. Inspect or wipe them anytime:
  sqlite3 ~/.pi/agent/memory/data/memory.db 'select * from memories;'
  rm ~/.pi/agent/memory/data/memory.db*   # forget everything
EOF
fi
