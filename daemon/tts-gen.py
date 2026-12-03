#!/usr/bin/env python3
"""Generate pre-recorded "thinking" acknowledgement WAVs for the /persona voice.

Loads the Chatterbox Turbo model ONCE, synthesizes each line from
~/voices/ack-lines.json into ~/.pi/agent/pi-tts/acks/, normalizes to -16 dBFS
(same level as live replies), and writes an acks.json manifest (file + duration)
that the persona extension plays.

Why pre-recorded (not live TTS at turn start):
  - Instant playback -- no 5-8s generation, so the "thinking" cue lands right
    as you stop talking.
  - No CPU contention with the LLM reasoning (live TTS would steal the same
    cores you're using to think).
  - Works even when the resident daemon is cold/stopped -- pure aplay, no model.

Runs independently of the daemon: separate process, own model instance, no lock.
Self-skips if the manifest already exists (pass --force to regenerate).
"""
import os
import sys
import json

import numpy as np
import soundfile as sf
# Chatterbox is imported lazily in local mode only — remote mode just needs
# numpy+soundfile and the container's HTTP endpoint.

HOME = os.path.expanduser("~")
HERE = os.path.dirname(os.path.abspath(__file__))
REF = os.environ.get("TTS_REFERENCE", os.path.join(HERE, "reference.wav"))
LINES = os.environ.get("TTS_ACK_LINES", os.path.join(HERE, "ack-lines.json"))
OUT = os.path.join(HOME, ".pi", "agent", "pi-tts", "acks")
MANIFEST = os.path.join(OUT, "acks.json")
BACKEND = os.environ.get("TTS_BACKEND", "local").strip().lower()
if BACKEND in ("docker", "container"):
    BACKEND = "remote"
REMOTE_URL = os.environ.get("TTS_REMOTE_URL", "http://127.0.0.1:5000").rstrip("/")


def normalize(arr: np.ndarray) -> np.ndarray:
    """Normalize to -16 dBFS (typical voice level), matching the daemon."""
    target = 10 ** (-16 / 20)
    rms = np.sqrt(np.mean(arr ** 2))
    if rms > 0:
        arr = arr * (target / rms)
    return np.clip(arr, -1.0, 1.0)


def main() -> int:
    force = "--force" in sys.argv

    def needs_regen() -> bool:
        if not os.path.exists(MANIFEST):
            return True
        # Regenerate if the source lines changed after we last baked the WAVs.
        if os.path.exists(LINES) and os.path.getmtime(LINES) > os.path.getmtime(MANIFEST):
            return True
        return False

    if not force and not needs_regen():
        print("ACKS_UP_TO_DATE")
        return 0

    with open(LINES) as f:
        lines = json.load(f)
    if not isinstance(lines, list) or not lines:
        print(f"no lines found in {LINES}", file=sys.stderr)
        return 1

    os.makedirs(OUT, exist_ok=True)
    if BACKEND != "local":
        # Remote: bake from the container (or any Chatterbox HTTP server).
        import tts_remote
        url = REMOTE_URL
        try:
            info = tts_remote.health(url)
        except Exception as e:
            print(f"remote backend unreachable at {url}: {e}", file=sys.stderr)
            return 1
        print(f"remote backend: {url} ({info})")

        def gen(text):
            return tts_remote.generate(url, text)
    else:
        dev = os.environ.get("TTS_DEVICE", "cpu").strip().lower()
        if dev in ("auto", "cuda", "gpu"):
            try:
                import torch
                dev = "cuda" if torch.cuda.is_available() else "cpu"
            except Exception:
                dev = "cpu"
        elif dev != "cpu":
            dev = "cpu"
        model_choice = os.environ.get("TTS_MODEL", "nano").strip().lower()
        nano = model_choice != "turbo"
        print(f"loading model (one-time, ~9s, device={dev}, model={'turbo' if not nano else 'nano'}) ...")
        try:
            from chatterbox.tts_turbo import ChatterboxTurboTTS
            model = ChatterboxTurboTTS.from_pretrained(device=dev, nano=nano)
        except Exception as e:
            if nano:
                raise
            print(f"turbo model failed ({e!r}); falling back to nano", file=sys.stderr)
            model = ChatterboxTurboTTS.from_pretrained(device=dev, nano=True)

        def gen(text):
            wav = model.generate(
                text=text,
                audio_prompt_path=REF,
                norm_loudness=False,
            )
            arr = wav.squeeze(0).numpy() if wav.dim() > 1 else wav.numpy()
            return arr, model.sr

    manifest = []
    for i, line in enumerate(lines):
        line = str(line).strip()
        if not line:
            continue
        arr, sr = gen(line)
        arr = normalize(arr.astype(np.float32))
        fn = f"ack_{i:02d}.wav"
        sf.write(os.path.join(OUT, fn), arr, sr)
        dur = len(arr) / sr
        manifest.append({"file": fn, "dur": round(dur, 2)})
        print(f"  {fn}: {dur:4.2f}s  {line!r}")

    with open(MANIFEST, "w") as f:
        json.dump(manifest, f, indent=2)
    print(f"wrote {len(manifest)} ack(s) -> {MANIFEST}")
    print("ACKS_REGENERATED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
