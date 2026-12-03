#!/usr/bin/env python3
"""confer — the Conferance: ask another AI a question, get an answer.

Provider-agnostic by name; Google Gemini is the first (and only) provider
for now. The CLI, session store, and retry logic are shared; each provider
contributes a small block (key file, endpoint, request/response shape).
OpenAI / Anthropic / others are the intended extension, not a rewrite.

Usage (stdin accepted in place of the quoted prompt):

  confer "what does this design imply?"           one shot, nothing stored
  confer --session design "..."                  start a thread
  confer --session design "..."                  keep going (model remembers)
  confer --session design --reset "..."          drop the thread & restart
  confer --model gemini-3.5-flash "..."          override the model

Sessions are JSON files under ~/.pi/agent/confer/NAME.json; the full
history is resent each turn, so the model remembers the thread.

Bring your own key: this repo ships none. Gemini's lives in
~/gemini_api_key (600 perms); each provider block names its own file.
"""
import json
import os
import sys
import time
import urllib.request
import urllib.error

# --- provider: gemini (first of many; add a sibling block per provider) ---
# A new provider = its own KEY file, endpoint, DEFAULT_MODEL, and the
# request/response shapes below. Everything above and below that (CLI,
# sessions, retries, the "confer:" prefix) is shared and provider-neutral.
PROVIDER = "gemini"
KEY = os.path.expanduser("~/gemini_api_key")
SESSION_DIR = os.path.join(os.path.expanduser("~"), ".pi", "agent", "confer")
DEFAULT_MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.5-flash-lite")
API = "https://generativelanguage.googleapis.com/v1beta/models/{m}:generateContent"
TIMEOUT = 120
# ---------------------------------------------------------------------------


def load_key() -> str:
    try:
        with open(KEY) as f:
            return f.read().strip()
    except OSError as e:
        sys.exit(
            f"confer: no API key (cannot read {KEY}: {e}).\n"
            f"confer: this repo ships no key — create your own:\n"
            f"  echo '<your key from aistudio.google.com>' > {KEY} && chmod 600 {KEY}",
        )


def session_path(name: str) -> str:
    if not all(c.isalnum() or c in "-_" for c in name):
        sys.exit(f"confer: bad session name {name!r}")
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
                sys.exit("confer: --session needs a name")
            session = argv.pop(0)
        elif flag == "--reset":
            reset = True
        elif flag == "--model":
            if not argv:
                sys.exit("confer: --model needs a name")
            model = argv.pop(0)
        else:
            sys.exit(f"confer: unknown flag {flag}")
    prompt = " ".join(a for a in argv if a).strip() if argv else ""
    if not sys.stdin.isatty() and not prompt:
        prompt = sys.stdin.read().strip()
    if not prompt:
        sys.exit("usage: confer [--session NAME] [--model M] \"prompt\"   (or pipe stdin)")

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
            sys.exit(f"confer: API error {e.code}: {e.read()[:400]!r}")
        except urllib.error.URLError as e:
            if attempt < 3:
                time.sleep(5 * (2 ** attempt))
                continue
            sys.exit(f"confer: network error: {e}")

    try:
        text = out["candidates"][0]["content"]["parts"][0]["text"].strip()
    except (KeyError, IndexError):
        sys.exit(f"confer: unexpected response shape: {out!r:.400}")

    if session:
        history.append({"role": "model", "parts": [{"text": text}]})
        with open(session_path(session), "w") as f:
            json.dump(history, f, indent=2)

    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
