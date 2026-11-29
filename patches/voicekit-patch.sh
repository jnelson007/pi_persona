#!/usr/bin/env bash
# Re-apply the voicekit crash-safe saveConfig patch after (re)installs.
#
# Bug (pi-voicekit 0.6.8): saveConfig() THROWS when it refuses to overwrite an
# existing `voice` block with defaults. The settings panel never catches it, so
# the throw becomes an uncaughtException and pi exits. This patch wraps the
# panel's saveConfig delegate in try/catch so a refused save logs instead of
# crashing.
#
# VERSION GATE: only versions in AFFECTED get patched automatically. If the
# installed version is unknown, the script skips and asks you to verify the
# bug still exists before patching by hand.
#
# Output: 'patched' | 'already-patched' | 'skip: ...'
set -euo pipefail
VOICEKIT="${1:-$HOME/.pi/agent/npm/node_modules/pi-voicekit}"
TS="$VOICEKIT/extensions/voice.ts"
PKG="$VOICEKIT/package.json"

# Versions confirmed to ship the uncaught-throw crash.
AFFECTED="0.6.8"

if [ ! -f "$TS" ] || [ ! -f "$PKG" ]; then
  echo "skip: pi-voicekit not installed under $VOICEKIT" >&2
  exit 0
fi

VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$PKG")"

case " $AFFECTED " in
  *" $VERSION "*) : ;;
  *)
    if grep -qF 'voice save refused (not applied)' "$TS"; then
      echo "already-patched"
    else
      echo "skip: pi-voicekit $VERSION not in known-affected list ($AFFECTED); verify the crash bug still exists before patching manually" >&2
    fi
    exit 0
    ;;
esac

SIG='saveConfig: (cfg: VoiceConfig, scope: VoiceSettingsScope, cwd: string) =>'
FIXED='voice save refused (not applied)'

if grep -qF "$FIXED" "$TS"; then
  echo "already-patched"
  exit 0
fi
if ! grep -qF "$SIG" "$TS"; then
  echo "skip: delegate signature not found; code layout changed, patch manually" >&2
  exit 0
fi

TMP="$(mktemp)"
python3 - "$TS" "$TMP" <<'PY'
import re, sys
ts, out = sys.argv[1], sys.argv[2]
src = open(ts).read()
sig = 'saveConfig: (cfg: VoiceConfig, scope: VoiceSettingsScope, cwd: string) =>'
inner = 'saveConfig(cfg, scope, cwd, { loadedSource: configSource })'
pat = re.compile(re.escape(sig) + r'\n(\t*)' + re.escape(inner) + r',')
repl = (
  sig + ' {\n' +
  '\t\t\t\ttry {\n' +
  '\t\t\t\t\t' + inner + ';\n' +
  '\t\t\t\t} catch (err) {\n' +
  '\t\t\t\t\tprocess.stderr.write(`[pi-voicekit] voice save refused (not applied): '
  '${err instanceof Error ? err.message : String(err)}\\n`);\n' +
  '\t\t\t\t}\n' +
  '\t\t\t},'
)
new, n = pat.subn(repl, src, count=1)
if n != 1:
    sys.exit('patch: no match')
open(out, 'w').write(new)
PY
mv "$TMP" "$TS"
echo "patched"
