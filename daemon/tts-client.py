#!/usr/bin/env python3
"""tts-client.py — send text to the resident TTS daemon (spawns it if cold).

Detects orphan sockets (dead daemon left the file behind), respawns, and
retries once on socket errors.
"""
import os, sys, socket, time, subprocess, signal

HOME = os.path.expanduser("~")
HERE = os.path.dirname(os.path.abspath(__file__))
SOCK = os.path.join(HOME, ".pi", "agent", "pi-tts", "daemon.sock")
DAEMON = os.environ.get("TTS_DAEMON", os.path.join(HERE, "tts-daemon.py"))
PYTHON = os.environ.get("TTS_PYTHON", os.path.join(HOME, ".venvs", "chatterbox", "bin", "python"))
LOG = os.path.join(HOME, ".pi", "agent", "pi-tts", "tts.log")


def log(m):
    try:
        with open(LOG, "a") as f:
            f.write(f"[client] {m}\n")
    except Exception:
        pass


def socket_live() -> bool:
    if not os.path.exists(SOCK):
        return False
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(2)
        s.connect(SOCK)
        s.close()
        return True
    except OSError:
        # Do NOT unlink here: a refused connect while the daemon is alive
        # (busy playing audio, full accept queue) would brick a healthy daemon.
        # Orphan sockets from killed daemons are handled by the daemon's own
        # startup code, which unlinks any stale file before binding.
        return False


def ensure_daemon(ready_timeout=90):
    """Return True if a LIVE daemon is listening. Start one if needed.

    Prefers systemd (clean lifecycle, Restart=no so /persona mute really
    frees the RAM). Falls back to a direct spawn if systemctl is unavailable.
    """
    if socket_live():
        return True
    env = dict(os.environ)
    env["XDG_RUNTIME_DIR"] = f"/run/user/{os.getuid()}"
    log("starting daemon via systemctl (cold, model load) ...")
    try:
        with open(os.devnull, "wb") as devnull:
            subprocess.run(["systemctl", "--user", "start", "--no-block",
                            "tts-daemon.service"], env=env, timeout=15,
                           stdout=devnull, stderr=devnull)
    except (OSError, subprocess.SubprocessError) as e:
        log(f"systemctl start failed ({e}); falling back to direct spawn")
        with open(os.devnull, "rb") as devnull:
            subprocess.Popen([PYTHON, DAEMON], env=env,
                             stdout=devnull, stderr=devnull,
                             start_new_session=True)
    deadline = time.time() + ready_timeout
    while time.time() < deadline:
        if socket_live():
            log("daemon socket ready")
            return True
        time.sleep(0.3)
    return False


def send(text, timeout=300, _retry=True):
    if not ensure_daemon():
        raise RuntimeError("daemon did not come up in time")
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(timeout)
        s.connect(SOCK)
        payload = text.encode("utf-8")
        s.sendall(len(payload).to_bytes(4, "big") + payload)
        s.shutdown(socket.SHUT_WR)
        resp = b""
        while not resp.endswith(b"\n"):
            chunk = s.recv(4096)
            if not chunk:
                break
            resp += chunk
        s.close()
        return resp.decode().strip()
    except OSError as e:
        if not _retry:
            raise
        log(f"socket error ({e}); respawning daemon, retrying once")
        try:
            os.unlink(SOCK)
        except OSError:
            pass
        return send(text, timeout, _retry=False)


if __name__ == "__main__":
    text = sys.argv[1] if len(sys.argv) > 1 else "Daemon test one two three."
    try:
        r = send(text)
        print(r)
    except Exception as e:
        print("ERROR " + str(e), file=sys.stderr)
        sys.exit(1)
