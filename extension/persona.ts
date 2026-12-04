/**
 * persona.ts — /persona mode switching + auto-speech for Pi.
 *
 * Reads personas from ~/.pi/agent/pi-tts/personas.json:
 *   { "personas": [
 *       { "name": "coding",  "description": "...", "systemPrompt": "",      "speak": false },
 *       { "name": "talking", "description": "...", "systemPrompt": "...",   "speak": true  }
 *     ] }
 *
 * Commands:
 *   /persona                     — list personas + active mode + mute state
 *   /persona <name>              — activate a persona ("talking", "coding", ...)
 *   /persona mode <name>         — same (documented alias)
 *   /persona off                 — clear the active persona
 *   /persona mute | mute off     — toggle auto-speech on/off (persists)
 *   /persona test                — speak a sample line to verify audio
 *   /persona speak <text>        — speak arbitrary text in your cloned voice
 *
 * Behavior:
 *   - The active persona's systemPrompt is appended to every run (before_agent_start).
 *   - When the active persona has "speak": true (and mute is off), the agent's FINAL
 *     response is spoken out loud via the tts-clone wrapper (Chatterbox cloned voice).
 *   - Active mode + mute persist in ~/.pi/agent/pi-tts/current.json across sessions.
 *
 * Speech engine: /usr/local/bin/tts-clone (or $PI_VOICE_TTS). Fire-and-forget, single-flight.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";
import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

interface Persona {
  name: string;
  description?: string;
  systemPrompt?: string;
  speak?: boolean;
}

interface State {
  name: string | null;
  muted?: boolean;
}

const DIR = path.join(os.homedir(), ".pi", "agent", "pi-tts");
const PERSONAS_FILE = path.join(DIR, "personas.json");
const CURRENT_FILE = path.join(DIR, "current.json");
const TTS_LOG = path.join(DIR, "tts.log");
const TTS_CMD = process.env.PI_VOICE_TTS || "/usr/local/bin/tts-clone";
const MAX_CHARS = 6000; // safety valve only: code dumps are stripped above; this stops pathological walls of text

// Resident daemon (model stays loaded) — ~/voices/tts-daemon.py
const DAEMON_PY = path.join(os.homedir(), "voices", "tts-daemon.py");
const DAEMON_PYTHON = path.join(os.homedir(), ".venvs", "chatterbox", "bin", "python");
const DAEMON_SOCK = path.join(DIR, "daemon.sock");
const DAEMON_QUIT = "__quit__";

function xdgDir(): string {
  return (
    process.env["XDG_RUNTIME_DIR"] ||
    (typeof process.getuid === "function" ? `/run/user/${process.getuid()}` : "/run/user/0")
  );
}

function socketSend(text: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let sock: net.Socket;
    try {
      sock = net.connect(DAEMON_SOCK);
    } catch (e) {
      reject(e as Error);
      return;
    }
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("daemon timeout"));
    }, timeoutMs);
    sock.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.once("connect", () => {
      const payload = Buffer.from(text, "utf8");
      const header = Buffer.alloc(4);
      header.writeUInt32BE(payload.length, 0);
      sock.write(Buffer.concat([header, payload]), () => {
        try { sock.end(); } catch { /* already closed */ }
      });
    });
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      if (buf.includes("\n")) {
        clearTimeout(timer);
        try { sock.destroy(); } catch { /* ok */ }
        resolve(buf.trim());
      }
    });
  });
}

async function daemonIsLive(): Promise<boolean> {
  if (!fs.existsSync(DAEMON_SOCK)) return false;
  return new Promise<boolean>((resolve) => {
    const s = net.connect(DAEMON_SOCK);
    const t = setTimeout(() => {
      try { s.destroy(); } catch { /* ok */ }
      resolve(false);
    }, 2000);
    s.once("connect", () => {
      clearTimeout(t);
      try { s.destroy(); } catch { /* ok */ }
      resolve(true);
    });
    s.once("error", () => {
      clearTimeout(t);
      // do NOT unlink: a refused connect while the daemon is alive (busy
      // playing) would brick a healthy daemon. Orphan files are cleared by
      // the daemon's own startup code before it binds.
      resolve(false);
    });
  });
}

function ensureDaemon(timeoutMs = 120_000): Promise<void> {
  return (async () => {
    if (await daemonIsLive()) return;
    const env = { ...process.env, XDG_RUNTIME_DIR: xdgDir() };
    // prefer systemd: clean lifecycle, Restart=no so /persona mute really
    // frees the RAM. Falls back to a direct spawn if systemctl is missing.
    let started = false;
    try {
      await new Promise<void>((resolve) => {
        const c = spawn("systemctl", ["--user", "start", "--no-block", "tts-daemon.service"], {
          stdio: "ignore",
          env,
        });
        c.on("error", () => resolve());
        c.on("close", () => resolve());
        setTimeout(resolve, 8000);
      });
      started = true;
    } catch { started = false; }
    if (!started) {
      const child = spawn(DAEMON_PYTHON, [DAEMON_PY], {
        detached: true,
        stdio: "ignore",
        env,
      });
      child.unref();
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await daemonIsLive()) return;
      await new Promise((r) => setTimeout(r, 300));
    }
    throw new Error("daemon did not start in time");
  })();
}

function stopDaemon(): void {
  if (!fs.existsSync(DAEMON_SOCK)) return;
  socketSend(DAEMON_QUIT, 5_000)
    .then(() => log("daemon: stopped (voice off)"))
    .catch(() => log("daemon: stop requested (may already be gone)"));
}

async function speakViaDaemon(text: string, retry = true): Promise<void> {
  await ensureDaemon();
  const t0 = Date.now();
  try {
    const resp = await socketSend(text, 300_000);
    if (resp.startsWith("ERROR")) throw new Error(resp.slice(5).trim() || "daemon error");
    log(`daemon: ok in ${((Date.now() - t0) / 1000).toFixed(1)}s (${text.length} chars)`);
  } catch (e) {
    if (!retry) throw e;
    // dead daemon may have left an orphan socket - clear and respawn once
    log(`daemon connect failed (${(e as Error).message}); respawning, retrying once`);
    try { fs.unlinkSync(DAEMON_SOCK); } catch { /* gone already */ }
    await ensureDaemon();
    const t1 = Date.now();
    const resp = await socketSend(text, 300_000);
    if (resp.startsWith("ERROR")) throw new Error(resp.slice(5).trim() || "daemon error");
    log(`daemon (retry): ok in ${((Date.now() - t1) / 1000).toFixed(1)}s`);
  }
}

// fallback: one-shot wrapper (cold model load every call)
function speakViaCommand(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let child: any;
    try {
      child = spawn(TTS_CMD, [text], {
        stdio: ["ignore", "ignore", "pipe"],
        env: { ...process.env, XDG_RUNTIME_DIR: xdgDir() },
      });
    } catch (e) {
      return reject(e as Error);
    }
    let err = "";
    child.stderr?.on("data", (d: Buffer) => { err += d.toString(); });
    child.on("error", (e: Error) => reject(e));
    child.on("close", (code: number) => {
      if (code === 0) resolve();
      else reject(new Error(`tts cmd rc=${code} ${err.trim().split("\n").pop() ?? ""}`));
    });
  });
}

// ─── persistence ─────────────────────────────────────────────────────────────

function loadPersonas(): Persona[] {
  try {
    const raw = JSON.parse(fs.readFileSync(PERSONAS_FILE, "utf8"));
    const list = Array.isArray(raw) ? raw : raw.personas;
    if (!Array.isArray(list)) return [];
    return list.filter((p) => p && typeof p.name === "string");
  } catch {
    return [];
  }
}

function loadState(): State {
  try {
    const raw = JSON.parse(fs.readFileSync(CURRENT_FILE, "utf8"));
    return {
      name: typeof raw?.name === "string" ? raw.name : null,
      muted: raw?.muted === true,
    };
  } catch {
    return { name: null, muted: false };
  }
}

function saveState(state: State): void {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(CURRENT_FILE, JSON.stringify(state, null, 2) + "\n");
  } catch {
    // best-effort; in-memory state still works for this session
  }
}

function log(line: string): void {
  try {
    fs.appendFileSync(TTS_LOG, `[${new Date().toISOString()}] ${line}\n`);
  } catch {
    // ignore
  }
}

function logEvent(name: string, extra: Record<string, any>): void {
  log(`${name}: ${JSON.stringify(extra)}`);
}

// ─── speech helpers ──────────────────────────────────────────────────────────

function extractText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

// Light cleanup so Chatterbox doesn't stumble on markdown. The "talking" persona
// already keeps output plain; this is a safety net for other personas.
function cleanForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " code shown. ") // fenced code
    .replace(/`([^`]+)`/g, "$1") // inline code
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1") // [label](url) -> label
    .replace(/https?:\/\/\S+/g, " a link. ")
    .replace(/^\s*#{1,6}\s+/gm, "") // headings
    .replace(/^\s*[-*+•]\s+/gm, "") // leading bullets
    .replace(/\*{1,2}/g, " ") // **bold** / *italic*
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "") // emoji
    .replace(/\s+/g, " ")
    .trim();
}

let speaking = false;
let queued: string | null = null;

async function speak(text: string, opts: { blocking?: boolean } = {}): Promise<void> {
  let say = cleanForSpeech(text);
  if (!say) {
    log("skip: empty after cleanup");
    return;
  }
  if (say.length > MAX_CHARS) {
    say = say.slice(0, MAX_CHARS).replace(/\s+\S*$/, "") + " ...";
  }

  // single-flight: if one is playing, only keep the most recent
  if (speaking) {
    queued = say;
    return;
  }
  speaking = true;
  queued = null;

  const t0 = Date.now();
  try {
    if (process.env["PI_VOICE_TTS"]) {
      await speakViaCommand(say); // override wins (tests / alt engines)
    } else {
      await speakViaDaemon(say).catch(async (e) => {
        log(`daemon failed (${(e as Error).message}); falling back to tts-clone`);
        await speakViaCommand(say);
      });
    }
    log(`ok: ${say.length} chars in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } catch (e) {
    log(`error: ${(e as Error).message}`);
  } finally {
    speaking = false;
    if (queued) {
      const next = queued;
      queued = null;
      void speak(next, opts);
    }
  }
}

// ─── "thinking" acknowledgement (pre-recorded, instant, no model/daemon) ──────
// Fills the dead air while the LLM reasons. Lines are baked to WAV once via
// ~/voices/tts-gen.py (see ack-lines.json) at -16 dBFS, so playback is pure
// aplay: instant, CPU-light, and independent of the resident daemon's state.
const ACKS_DIR = path.join(os.homedir(), ".pi", "agent", "pi-tts", "acks");
const ACKS_MANIFEST = path.join(ACKS_DIR, "acks.json");

let ackCache: { file: string; dur: number }[] | null = null;
function loadAckPool(): { file: string; dur: number }[] {
  if (ackCache) return ackCache;
  ackCache = [];
  try {
    const raw = JSON.parse(fs.readFileSync(ACKS_MANIFEST, "utf8"));
    if (Array.isArray(raw)) {
      ackCache = raw
        .filter((e) => e && typeof e.file === "string" && typeof e.dur === "number")
        .map((e) => ({ file: path.join(ACKS_DIR, e.file), dur: e.dur }));
    }
  } catch {
    ackCache = [];
  }
  return ackCache;
}

// Play a WAV to the speakers with the same proven guard as the daemon:
// aplay first; if it errors or finishes suspiciously fast (device drop), paplay.
function playWavToSpeakers(wavPath: string, expectedDur: number): Promise<void> {
  const env = { ...process.env, XDG_RUNTIME_DIR: xdgDir() };
  function run(cmd: string, args: string[]) {
    return new Promise((resolve) => {
      let p: any;
      try {
        p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"], env });
      } catch (e) {
        resolve({ code: -1, wall: 0 });
        return;
      }
      const t0 = Date.now();
      p.on("error", () => resolve({ code: -1, wall: 0 }));
      p.on("close", (code: number) => resolve({ code, wall: (Date.now() - t0) / 1000 }));
    });
  }
  return (async () => {
    let r = await run("aplay", ["-q", wavPath]);
    if (r.code !== 0 || (expectedDur > 0.3 && r.wall < expectedDur * 0.5)) {
      log(`ack via aplay: rc=${r.code} wall=${r.wall.toFixed(1)}s expected=${expectedDur.toFixed(1)}s -> paplay`);
      r = await run("paplay", [wavPath]);
      log(`ack via paplay: rc=${r.code} wall=${r.wall.toFixed(1)}s`);
    } else {
      log(`ack via aplay: rc=${r.code} wall=${r.wall.toFixed(1)}s expected=${expectedDur.toFixed(1)}s`);
    }
  })();
}

let acking = false;
function fireAck(): void {
  if (acking) return; // never let two cues overlap
  const pool = loadAckPool();
  if (pool.length === 0) {
    if (!fs.existsSync(ACKS_MANIFEST))
      log("ack: no pool (run ~/.venvs/chatterbox/bin/python ~/voices/tts-gen.py)");
    return;
  }
  acking = true;
  const pick = pool[Math.floor(Math.random() * pool.length)];
  log(`ack: playing ${path.basename(pick.file)}`);
  void playWavToSpeakers(pick.file, pick.dur).finally(() => { acking = false; });
}

// ─── extension ───────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  const activePersona = () => {
    const { name } = loadState();
    return loadPersonas().find((p) => p.name === name) ?? null;
  };

  const shouldSpeak = () => {
    const s = loadState();
    if (s.muted) return false;
    const p = loadPersonas().find((x) => x.name === s.name);
    return !!(p && p.speak);
  };

  pi.registerCommand("persona", {
    description:
      "/persona [mode] <name|off|list> | mute [off] | test | speak <text> — personas + auto-speech (cloned voice)",
    handler: async (args, ctx: ExtensionContext) => {
      const note = (m: string, l: "info" | "error" = "info") =>
        ctx.ui?.notify?.(m, l);

      let arg = (args || "").trim().toLowerCase();
      if (arg === "mode" || arg.startsWith("mode ")) arg = (arg === "mode" ? "" : arg.slice(5)).trim();

      const personas = loadPersonas();
      const state = loadState();

      // ── /persona mute [off] ──
      if (arg === "mute" || arg === "mute on") {
        saveState({ ...state, muted: true });
        stopDaemon(); // voice off -> free the model's RAM
        note("Auto-speech muted. Voice daemon stopped. Use /persona mute off to re-enable.");
        return;
      }
      if (arg === "mute off" || arg === "unmute" || arg === "mute off") {
        saveState({ ...state, muted: false });
        note("Auto-speech unmuted.");
        return;
      }

      // ── /persona test ──
      if (arg === "test" || arg === "test voice") {
        note("Speaking a test line (daemon may take ~10s to warm on first use)...");
        void speak("Voice is working. This is your cloned voice speaking.");
        return;
      }

      // ── /persona speak <text> ──
      if (arg.startsWith("speak ")) {
        const text = (args || "").trim().slice("speak ".length);
        if (!text) {
          note("Usage: /persona speak <text>", "error");
          return;
        }
        note("Speaking...");
        void speak(text).catch((e) => note(`speak failed: ${(e as Error).message}`, "error"));
        return;
      }

      // ── list / default ──
      if (personas.length === 0) {
        note(`No personas found at ${PERSONAS_FILE}`, "error");
        return;
      }

      if (!arg || arg === "list") {
        const lines = ["Personas:"];
        for (const p of personas) {
          const marker = p.name === state.name ? " * " : "   ";
          const sp = p.speak ? "🔊" : "🔇";
          lines.push(`${marker}${sp} ${p.name} — ${p.description ?? ""}`);
        }
        lines.push(`Active: ${state.name ?? "(none)"}   Muted: ${state.muted ? "yes" : "no"}`);
        lines.push("Switch: /persona <name>  •  Toggle voice: /persona mute  •  Try audio: /persona test");
        note(lines.join("\n"));
        return;
      }

      if (arg === "off") {
        saveState({ ...state, name: null });
        stopDaemon(); // voice off -> free the model's RAM
        note("Persona cleared — back to normal mode. Voice daemon stopped.");
        return;
      }

      const persona = personas.find((p) => p.name.toLowerCase() === arg);
      if (!persona) {
        note(`Unknown persona '${args}'. Known: ${personas.map((p) => p.name).join(", ")}`, "error");
        return;
      }

      // Activating a speaking persona clears mute — the user's intent is to
      // hear voice, and a stale global mute (e.g. from a prior /persona mute)
      // would otherwise silently swallow every reply.
      saveState({ ...state, name: persona.name, ...(persona.speak ? { muted: false } : {}) });
      const verb = persona.speak
        ? "will speak responses (auto-unmuted)"
        : "silent (text only)";
      if (!persona.speak) stopDaemon(); // switching to a silent persona -> stop voice
      note(`Persona '${persona.name}' active — ${verb}.`);
    },
  });

  // Append the active persona's system prompt to every run.
  pi.on("before_agent_start", async (event: any) => {
    // "Thinking" cue: fill the dead air while the model reasons. Fire-and-forget.
    if (shouldSpeak()) fireAck();
    // Append the active persona's system prompt.
    const { name } = loadState();
    if (!name) return;
    const persona = loadPersonas().find((p) => p.name === name);
    if (!persona || !persona.systemPrompt) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${persona.systemPrompt}` };
  });

  // Speak the FINAL response when the active persona is a voice persona.
  // A "final" turn = one with no tool results (no more tool calls to follow).
  pi.on("turn_end", async (event: any) => {
    try {
      const ev = event || {};
      const tools = Array.isArray(ev.toolResults) ? ev.toolResults.length : 0;
      logEvent("turn_end", {
        keys: Object.keys(ev),
        outcome: ev.outcome,
        stopReason: ev.message?.stopReason,
        tools,
        msgRole: ev.message?.role,
        persona: loadState().name,
        muted: loadState().muted,
      });

      if (tools > 0) return; // interim turn (more tool calls follow) -> not final
      if (!shouldSpeak()) {
        log("turn_end: skipping (not a voice persona or muted)");
        return;
      }
      const text = extractText(ev.message);
      if (!text || !text.trim()) {
        log("turn_end: skipping (no assistant text in event.message)");
        return;
      }
      speak(text).catch((e) => log(`turn_end: speak failed: ${(e as Error).message}`));
    } catch (e) {
      log(`turn_end handler error: ${(e as Error).message}`);
    }
  });

  void activePersona;
}
