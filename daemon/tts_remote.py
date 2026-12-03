#!/usr/bin/env python3
"""tts_remote.py — minimal client for a Chatterbox TTS server over HTTP.

This is the whole remote backend: the hardware, the GPU, the Docker
container, the driver versions — none of it is this module's concern. As
long as *something* speaks the small HTTP contract below, the daemon and
ack-bake work unchanged:

  GET  {url}/health   -> 200 + any JSON      (liveness + info)
  POST {url}/tts      {"text": "..."}        -> audio/wav bytes

The omarchy-tts-gpu.yml playbook's container speaks exactly this; any
Chatterbox-in-Docker setup with the same two endpoints will too.

stdlib + numpy + soundfile only — no torch, no chatterbox, no venv magic.
"""
import io
import json
import urllib.request

import numpy as np
import soundfile as sf

DEFAULT_URL = "http://127.0.0.1:5000"


def health(url: str = DEFAULT_URL, timeout: int = 10) -> dict:
    """Probe the server. Returns the /health JSON, or raises on any failure."""
    with urllib.request.urlopen(url.rstrip("/") + "/health", timeout=timeout) as r:
        body = r.read().decode("utf-8", "replace")
    try:
        return json.loads(body)
    except json.JSONDecodeError:
        return {"raw": body[:200]}


def generate(url: str, text: str, timeout: int = 300):
    """Synthesize `text` via POST {url}/tts. Returns (float32 ndarray, sr).

    timeout is generous on purpose: Turbo on a small GPU takes tens of
    seconds for long text, and the caller (daemon) has already split the
    text into ~300-char chunks, so worst case stays bounded.
    """
    req = urllib.request.Request(
        url.rstrip("/") + "/tts",
        data=json.dumps({"text": text}).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = r.read()
    arr, sr = sf.read(io.BytesIO(data), dtype="float32")
    if arr.ndim > 1:  # mono-carrying stereo etc. -> first channel
        arr = arr[..., 0]
    return arr, sr
