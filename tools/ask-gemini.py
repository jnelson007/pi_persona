#!/usr/bin/env python3
"""ask-gemini — confer with Google Gemini (the "ask another AI" tool).

Reads the key from ~/gemini_api_key (600 perms; the .rtf from AI Studio
has been retired in favor of this). Single-shot and multi-turn:

  ask-gemini "what does this design imply?"
      one question, print the answer, nothing stored

  ask-gemini --session design "what does this design imply?"
      multi-turn: turns are appended to ~/.pi/agent/gemini/design.json
      and the full history is resent each time, so the model remembers
      the thread. `--reset` drops the session and starts fresh.

  ask-gemini --model gemini-3.5-flash "..."
      override the model (default: gemini-3.5-flash-lite)

Stdin works in place of the quoted prompt:  echo "..." | ask-gemini --session x

Why this shape: Wren confers with Gemini the same way the TTS stack talks
to a backend — a small client, one contract (generateContent), and a file
per conversation. Nothing here is Brave-style scraping; this is the
durable version of the capability.
"""
import json
import os
import sys
import time
import urllib.request
import urllib.error

HOME = os.path.expanduser("~")
KEY = os.path.join(HOME, "gemini_api_key")
SESSION_DIR = os.path.join(HOME, ".pi", "agent", "gemini")
DEFAULT_MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite")
API = "https://generativelanguage.googleapis.com/v1beta/models/{m}:generateContent"
TIMEOUT = 120


def load_key() -> str:
    try:
        with open(KEY) as f:
            return f.read().strip()
    except OSError as e:
        sys.exit(f"ask-gemini: cannot read key file {KEY}: {e}")


def session_path(name: str) -> str:
    if not all(c.isalnum() or c in "-_" for c in name):
        sys.exit(f"ask-gemini: bad session name {name!r}")
    return os.path.join(SESSION_DIR, name + ".json")


def main() -> int:
    argv = sys.argv[1:]
    session = None
    reset = False
    model = DEFAULT_MODEL
    while argv and argv[0].startswith("--"):
        flag = argv.pop(0)
        if flag == "--session":
            if not argv:
                sys.exit("ask-gemini: --session needs a name")
            session = argv.pop(0)
        elif flag == "--reset":
            reset = True
        elif flag == "--model":
            if not argv:
                sys.exit("ask-gemini: --model needs a name")
            model = argv.pop(0)
        else:
            sys.exit(f"ask-gemini: unknown flag {flag}")
    prompt = " ".join(a for a in argv if a).strip() if argv else ""
    if not sys.stdin.isatty() and not prompt:
        prompt = sys.stdin.read().strip()
    if not prompt:
        sys.exit("usage: ask-gemini [--session NAME] [--model M] \"prompt\"   (or pipe stdin)")

    key = load_key()
    os.makedirs(SESSION_DIR, exist_ok=True)

    history = []
    if session:
        p = session_path(session)
        if reset and os.path.exists(p):
            os.remove(p)
        elif os.path.exists(p):
            with open(p) as f:
                history = json.load(f)

    history.append({"role": "user", "parts": [{"text": prompt}]})
    contents = [{"role": t["role"], "parts": t["parts"]} for t in history]

    req = urllib.request.Request(
        API.format(m=model),
        data=json.dumps({"contents": contents}).encode(),
        headers={"Content-Type": "application/json",
                 "x-goog-api-key": key},
        method="POST",
    )
    out = None
    for attempt in range(4):  # 503/429 are transient; back off and retry
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
                out = json.loads(r.read())
            break
        except urllib.error.HTTPError as e:
            if e.code in (429, 503) and attempt < 3:
                time.sleep(5 * (2 ** attempt))
                continue
            sys.exit(f"ask-gemini: API error {e.code}: {e.read()[:400]!r}")
        except urllib.error.URLError as e:
            if attempt < 3:
                time.sleep(5 * (2 ** attempt))
                continue
            sys.exit(f"ask-gemini: network error: {e}")

    try:
        text = out["candidates"][0]["content"]["parts"][0]["text"].strip()
    except (KeyError, IndexError):
        sys.exit(f"ask-gemini: unexpected response shape: {out!r:.400}")

    if session:
        history.append({"role": "model", "parts": [{"text": text}]})
        with open(session_path(session), "w") as f:
            json.dump(history, f, indent=2)

    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
