#!/usr/bin/env bash
# Re-apply the voicekit crash-safe saveConfig patch after (re)installs.
#
# Bug (pi-voicekit 0.6.8): saveConfig() THROWS when it refuses to overwrite an
# existing `voice` block with defaults (configSource still "default"). The
# panel never catches it, so the throw becomes an uncaughtException and pi
# exits silently.
#
# This patch introduces a `safeSaveConfig` helper (try/catch + stderr log)
# next to the configSource declaration, and routes ALL saveConfig call sites
# through it. A refused save now logs "voice save refused (not applied)"
# instead of killing pi.
#
# VERSION GATE: only versions in AFFECTED get patched automatically. If the
# installed version is unknown, the script skips and asks you to verify the
# bug still exists before patching by hand.
#
# Idempotent: re-running prints 'already-patched' and changes nothing.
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
    if grep -qF 'safeSaveConfig' "$TS"; then
      echo "already-patched"
    else
      echo "skip: pi-voicekit $VERSION not in known-affected list ($AFFECTED); verify the crash bug still exists before patching manually" >&2
    fi
    exit 0
    ;;
esac

if grep -qF 'safeSaveConfig' "$TS"; then
  echo "already-patched"
  exit 0
fi

TMP="$(mktemp)"
python3 - "$TS" "$TMP" <<'PY'
import sys
ts, out = sys.argv[1], sys.argv[2]
src = open(ts).read()

# 1. All direct call sites: saveConfig(config, ...) -> safeSaveConfig(config, ...
src = src.replace(
  'saveConfig(config, config.scope === "project" ? "project" : "global", currentCwd,',
  'safeSaveConfig(config, config.scope === "project" ? "project" : "global", currentCwd,',
)
assert src.count('safeSaveConfig(config,') >= 3, 'no config-save call sites found; layout changed'

# 2. Inline delegate call sites: ... => saveConfig(cfg, scope, cwd, {...})
src = src.replace(
  'saveConfig(cfg, scope, cwd, { loadedSource: configSource })',
  'safeSaveConfig(cfg, scope, cwd, { loadedSource: configSource })',
)

# 3. Insert the guarded helper right after the configSource declaration.
decl = 'let configSource: VoiceSettingsScope | "default" = "default";'
assert decl in src, 'configSource declaration not found; layout changed'
helper = decl + '''
\t// voicekit 0.6.8: saveConfig THROWS when the guard refuses to overwrite an
\t// existing `voice` block with defaults (configSource still "default").
\t// Several call sites are unguarded → uncaughtException → pi exits silently.
\t// Route every save through here: refuse-and-log instead of dying.
\tconst safeSaveConfig = (cfg: VoiceConfig, scope: VoiceSettingsScope, cwd: string, opts?: { loadedSource?: VoiceSettingsScope | "default" }) => {
\t\ttry {
\t\t\tsaveConfig(cfg, scope, cwd, opts);
\t\t} catch (err) {
\t\t\tprocess.stderr.write(`[pi-voicekit] voice save refused (not applied): ${err instanceof Error ? err.message : String(err)}\\n`);
\t\t}
\t};'''
src = src.replace(decl, helper, 1)

open(out, 'w').write(src)
PY
mv "$TMP" "$TS"
echo "patched"
