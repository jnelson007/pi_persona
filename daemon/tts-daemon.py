#!/usr/bin/env python3
"""
tts-daemon.py — resident Chatterbox TTS daemon for pi's /persona auto-speech.

Why a daemon: loading ChatterboxTurboTTS takes ~7-9s. tts-clone reloads it for
EVERY line, so each reply pays that tax. The daemon loads the model ONCE and
keeps it warm, so only generation (near real-time) is paid per line.

Protocol (unix socket):
  - path:  ~/.pi/agent/pi-tts/daemon.sock
  - client sends: 4-byte big-endian length, then UTF-8 text
  - server replies: "OK\n" after playback completes, or "ERROR <msg>\n"

Lifecycle:
  - starts cold (model load) the first time it's needed
  - auto-exits after IDLE_TIMEOUT seconds with no new connections (frees RAM)
  - a client can send the literal text "__quit__" to shut it down now

Playback: uses `aplay` (the user-confirmed working path) with XDG_RUNTIME_DIR
forced into the environment — that var is what was missing when pi spawned
child processes, which silently killed every previous spoken line.

Backends (TTS_BACKEND):
  - local (default): this process loads Chatterbox itself (TTS_DEVICE/TTS_MODEL)
  - remote / docker: Chatterbox runs in a container or on another machine and
    speaks GET {TTS_REMOTE_URL}/health + POST {TTS_REMOTE_URL}/tts {"text"} ->
    WAV. This process is just a relay+player (no torch needed here), and the
    idle self-exit is disabled — the process holds no model to free. What
    hardware hosts the container is not this daemon's concern.
"""

import os
import re
import sys
import socket
import tempfile
import subprocess
import time
import fcntl

# CRITICAL: audio backends (ALSA/Pulse) need the user runtime dir. pi's child
# processes do not inherit it; without it `aplay` fails with "Host is down".
os.environ.setdefault("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")

import numpy as np
import soundfile as sf
# NOTE: Chatterbox is imported lazily in local mode only — remote mode needs
# no torch/chatterbox at all, just numpy+soundfile and the HTTP server.

HOME = os.path.expanduser("~")
HERE = os.path.dirname(os.path.abspath(__file__))
REF = os.environ.get("TTS_REFERENCE", os.path.join(HERE, "reference.wav"))
SOCK = os.path.join(HOME, ".pi", "agent", "pi-tts", "daemon.sock")
LOG = os.path.join(HOME, ".pi", "agent", "pi-tts", "tts.log")
IDLE_TIMEOUT = int(os.environ.get("TTS_DAEMON_IDLE", "300"))  # seconds
DEVICE = os.environ.get("TTS_DEVICE", "cpu").strip().lower()  # cpu | cuda | auto
MODEL = os.environ.get("TTS_MODEL", "nano").strip().lower()  # nano | turbo
# Backend: local (default — this process loads Chatterbox itself) or
# remote/docker — Chatterbox runs in a container or on another machine and
# this process is just a relay+player. "docker"/"container" are accepted
# aliases so the mode name matches how the box is actually set up.
BACKEND = os.environ.get("TTS_BACKEND", "local").strip().lower()
if BACKEND in ("docker", "container"):
    BACKEND = "remote"
REMOTE_URL = os.environ.get("TTS_REMOTE_URL", "http://127.0.0.1:5000").rstrip("/")
QUIT = "__quit__"


def resolve_device(want: str) -> str:
    """Resolve TTS_DEVICE to a torch device name.

    cpu (default) | cuda | auto (cuda if visible, else cpu).
    Falls back to cpu with a log line rather than crashing.
    """
    if want == "cpu":
        return "cpu"
    try:
        import torch
    except Exception:
        log(f"TTS_DEVICE={want!r}: torch unavailable, using cpu")
        return "cpu"
    if want in ("auto", "cuda", "gpu") and torch.cuda.is_available():
        return "cuda"
    log(f"TTS_DEVICE={want!r}: no CUDA device visible, using cpu")
    return "cpu"


def log(msg: str) -> None:
    try:
        with open(LOG, "a") as f:
            f.write(f"[daemon] {msg}\n")
    except Exception:
        pass


def normalize(arr: np.ndarray) -> np.ndarray:
    """Normalize to -16 dBFS (typical voice level), as in the user's tts-clone fix."""
    target = 10 ** (-16 / 20)
    rms = np.sqrt(np.mean(arr**2))
    if rms > 0:
        arr = arr * (target / rms)
    return np.clip(arr, -1.0, 1.0)


def chunk_text(text: str, max_chars: int = 300) -> list:
    """Split at sentence boundaries, ~max_chars per chunk.

    Chatterbox Nano drifts/repeats/truncates past ~500 chars. 300 is the
    sweet spot: quality stays clean and each chunk generates in the model's
    comfort zone, so the first audio lands ~20x faster on long replies.
    """
    text = text.strip()
    if not text:
        return []
    # split into sentences, keeping the delimiter with the sentence
    parts = re.split(r"(?<=[.!?])\s+", text)
    chunks, cur = [], ""
    for p in parts:
        p = p.strip()
        if not p:
            continue
        # even one monster sentence: break it at commas, then words
        if len(p) > max_chars:
            if cur:
                chunks.append(cur.rstrip())
                cur = ""
            sub = re.split(r",\s+", p)
            acc = ""
            for s in sub:
                if acc and len(acc) + len(s) + 2 > max_chars:
                    chunks.append(acc.rstrip())
                    acc = s
                else:
                    acc = f"{acc}, {s}" if acc else s
            if acc:
                chunks.append(acc.rstrip())
            continue
        if cur and len(cur) + len(p) + 1 > max_chars:
            chunks.append(cur.rstrip())
            cur = p
        else:
            cur = f"{cur} {p}".strip()
    if cur:
        chunks.append(cur.rstrip())
    return chunks or [text]


def play(arr: np.ndarray, sr: int) -> None:
    """Write to a temp wav and play; aplay first (confirmed route), paplay as backup."""
    arr = normalize(arr.astype(np.float32))
    fd, path = tempfile.mkstemp(suffix=".wav", prefix="tts_daemon_")
    os.close(fd)
    expected = len(arr) / sr
    try:
        sf.write(path, arr, sr)
        env = dict(os.environ)
        env["XDG_RUNTIME_DIR"] = f"/run/user/{os.getuid()}"
        last_err = ""
        for cmd in (["aplay", "-q", path], ["paplay", path]):
            t0 = time.time()
            r = subprocess.run(cmd, env=env, stdout=subprocess.DEVNULL,
                               stderr=subprocess.PIPE)
            wall = time.time() - t0
            log(f"play via {cmd[0]}: rc={r.returncode} wall={wall:.1f}s "
                f"audio={expected:.1f}s err={r.stderr.decode().strip()[:150]!r}")
            if r.returncode == 0:
                # sanity: aplay should take ~audio length. Much less = early drop.
                if wall < expected * 0.5:
                    raise RuntimeError(
                        f"{cmd[0]} finished in {wall:.1f}s but audio is {expected:.1f}s "
                        f"(device likely dropped)")
                return
            last_err = f"rc={r.returncode} {r.stderr.decode().strip()[:150]}"
        raise RuntimeError(f"all players failed: {last_err}")
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def play_async(arr: np.ndarray, sr: int):
    """Write a wav and start aplay non-blocking. Returns (proc, path, seconds)."""
    arr = normalize(arr.astype(np.float32))
    fd, path = tempfile.mkstemp(suffix=".wav", prefix="tts_daemon_")
    os.close(fd)
    sf.write(path, arr, sr)
    env = dict(os.environ)
    env["XDG_RUNTIME_DIR"] = f"/run/user/{os.getuid()}"
    p = subprocess.Popen(["aplay", "-q", path], env=env,
                         stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    return p, path, len(arr) / sr


def recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise ConnectionError("client closed")
        buf += chunk
    return buf


def cleanup() -> None:
    """Remove the socket on ANY exit path, so clients never hit an orphan."""
    try:
        if os.path.exists(SOCK):
            os.unlink(SOCK)
    except OSError:
        pass
    try:
        lock_path = SOCK + ".lock"
        if os.path.exists(lock_path):
            os.unlink(lock_path)
    except OSError:
        pass


def _install_cleanup() -> None:
    import atexit
    import signal
    atexit.register(cleanup)
    def handler(signum, frame):
        log(f"signal {signum}, cleaning up, exiting")
        cleanup()
        os._exit(0)
    for s in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
        try:
            signal.signal(s, handler)
        except Exception:
            pass


def main() -> int:
    os.makedirs(os.path.dirname(SOCK), exist_ok=True)
    _install_cleanup()

    # single-instance lock: two concurrent spawns (pi + shell client) used to
    # race on the socket file, and the loser died mid-load with no trace.
    lock_path = SOCK + ".lock"
    lock_fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o644)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log("another daemon is already starting/running, exiting")
        os.close(lock_fd)
        return 0
    _lock_fd = lock_fd  # keep referenced so it isn't GC'd; released on exit

    if os.path.exists(SOCK):
        os.unlink(SOCK)

    log(f"loading model (idle_timeout={IDLE_TIMEOUT}s) ...")
    if BACKEND == "local":
        from chatterbox.tts_turbo import ChatterboxTurboTTS
        dev = resolve_device(DEVICE)
        nano = MODEL != "turbo"
        log(f"using device={dev}, model={'turbo' if not nano else 'nano'}")
        try:
            model = ChatterboxTurboTTS.from_pretrained(device=dev, nano=nano)
        except Exception as e:
            if nano:
                raise
            # turbo is opt-in; if it can't load here (OOM, VRAM), stay alive on nano
            log(f"turbo model failed to load ({e!r}); falling back to nano")
            model = ChatterboxTurboTTS.from_pretrained(device=dev, nano=True)
        log(f"model ready, sr={model.sr}")

        def gen_chunk(text):
            wav = model.generate(
                text=text,
                audio_prompt_path=REF,
                norm_loudness=False,
            )
            arr = wav.squeeze(0).numpy() if wav.dim() > 1 else wav.numpy()
            return arr.astype(np.float32), model.sr
    else:
        # Remote backend: Chatterbox lives somewhere else (container, GPU box,
        # wherever) and speaks GET /health + POST /tts -> WAV. What hardware
        # hosts it is not this daemon's concern.
        import tts_remote
        log(f"remote backend: {REMOTE_URL} (idle self-exit disabled — this "
            f"process holds no model, nothing to free)")
        try:
            info = tts_remote.health(REMOTE_URL)
        except Exception as e:
            log(f"remote backend unreachable at {REMOTE_URL}: {e!r} — start "
                f"the container, then restart this daemon")
            print(f"tts-daemon: remote backend unreachable at {REMOTE_URL}: {e}",
                  file=sys.stderr)
            sys.exit(1)
        log(f"remote ok: {info}")

        def gen_chunk(text, _remote=tts_remote):
            return _remote.generate(REMOTE_URL, text)

    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(SOCK)
    srv.listen(4)
    srv.settimeout(1)  # so the idle loop can check deadlines
    log("listening")

    last_activity = time.time()
    try:
        while True:
            if time.time() - last_activity > IDLE_TIMEOUT and BACKEND != "remote":
                # Remote mode never self-exits: the process holds no model in
                # RAM, so there is nothing for the timeout to free, and dying
                # would only churn a process whose whole job is to front the
                # long-lived container.
                log("idle timeout, exiting to free RAM")
                break
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                # self-heal: if the socket file was removed while we're alive
                # (a misbehaving client, a SIGKILL'd sibling), re-bind it
                if not os.path.exists(SOCK):
                    log("socket file missing, re-binding")
                    try:
                        srv.close()
                    except OSError:
                        pass
                    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                    srv.bind(SOCK)
                    srv.listen(4)
                    srv.settimeout(1)
                continue

            last_activity = time.time()
            try:
                header = recv_exact(conn, 4)
                length = int.from_bytes(header, "big")
                if length <= 0 or length > 200_000:
                    conn.sendall(b"ERROR bad length\n")
                    continue
                text = recv_exact(conn, length).decode("utf-8", "replace")

                if text == QUIT:
                    conn.sendall(b"OK\n")
                    last_activity = 1  # force the idle break next loop
                    break

                t0 = time.time()
                chunks = chunk_text(text, 300)
                log(f"streaming {len(chunks)} chunk(s) ({len(text)} chars) ...")

                def drain(items):
                    """Wait for queued playbacks, in order, with paplay retry."""
                    for p0, path0, secs0, start0 in items:
                        rc = p0.wait()
                        wall = time.time() - start0
                        err = ""
                        try:
                            err = (p0.stderr.read() or b"").decode().strip()[:150]
                        except Exception:
                            pass
                        if rc != 0 or wall < secs0 * 0.5:
                            log(f"chunk dropped (rc={rc} wall={wall:.1f}s "
                                f"audio={secs0:.1f}s err={err!r}); paplay retry")
                            env = dict(os.environ)
                            env["XDG_RUNTIME_DIR"] = f"/run/user/{os.getuid()}"
                            r = subprocess.run(["paplay", path0], env=env,
                                               stdout=subprocess.DEVNULL,
                                               stderr=subprocess.PIPE)
                            if r.returncode != 0:
                                raise RuntimeError(
                                    f"chunk failed on both players: "
                                    f"{r.stderr.decode().strip()[:150]}")
                            log("paplay retry ok")
                        else:
                            log(f"chunk played wall={wall:.1f}s")
                        try:
                            os.unlink(path0)
                        except OSError:
                            pass

                # pipeline with STRICT playback order:
                # chunk N+1 generates while chunk N plays, but chunk N+1 does
                # NOT start playing until chunk N has fully finished.
                pending = []
                for i, ch in enumerate(chunks):
                    gen0 = time.time()
                    arr, sr_chunk = gen_chunk(ch)
                    gen_s = time.time() - gen0

                    # order guard: finish everything before touching the speakers
                    if pending:
                        drain(pending)
                        pending = []

                    p, path, secs = play_async(arr, sr_chunk)
                    log(f"chunk {i+1}/{len(chunks)}: gen {gen_s:.1f}s, "
                        f"audio {secs:.1f}s ({len(ch)} chars)")
                    pending.append([p, path, secs, time.time()])

                drain(pending)

                log(f"ok: {len(chunks)} chunk(s), total {time.time()-t0:.1f}s")
                conn.sendall(b"OK\n")
            except Exception as e:
                log(f"error: {e}")
                try:
                    conn.sendall(b"ERROR " + str(e).encode()[:200] + b"\n")
                except Exception:
                    pass
            finally:
                last_activity = time.time()
                conn.close()
    finally:
        try:
            srv.close()
            if os.path.exists(SOCK):
                os.unlink(SOCK)
        except Exception:
            pass
        try:
            fcntl.flock(_lock_fd, fcntl.LOCK_UN)
            os.close(_lock_fd)
            if os.path.exists(lock_path):
                os.unlink(lock_path)
        except Exception:
            pass
    log("exited")
    return 0


if __name__ == "__main__":
    sys.exit(main())
