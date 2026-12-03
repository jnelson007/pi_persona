/**
 * memory.ts — longterm memory core for Pi.
 *
 * A SQLite-backed memory that survives across sessions. Loads a "memory core"
 * (recent + relevant memories) into the system prompt at session start, and
 * exposes tools so the agent can write and read memories on demand.
 *
 * Config: ~/.pi/agent/memory/config.json
 *   {
 *     "enabled": true,               // master switch
 *     "dbPath": null,                // absolute path to SQLite file; if null, use dataDir + dbFile
 *     "dataDir": "~/.pi/agent/memory/data", // where data files live
 *     "dbFile": "memory.db",
 *     "logFile": "~/.pi/agent/memory/memory.log",
 *     "autoInject": true,            // inject memory core at session start
 *     "recallLimit": 25,             // how many memories to inject
 *     "personaAware": true,          // prefer memories tagged with the active /persona
 *     "personaStateFile": "~/.pi/agent/pi-tts/current.json", // where persona mode lives
 *     "hideTools": true,             // true: memory tools render invisibly in TUI
 *     "scratchEnabled": true,        // short-term scratch layer (auto-snapshot + scratch tool)
 *     "scratchTtlHours": 48,         // scratch notes auto-expire after this
 *     "scratchMaxChars": 1500        // per-note cap for auto-snapshots
 *   }
 *
 * Short-term memory (scratch layer):
 *   An auto-snapshot of the assistant's last message is written at every
 *   turn end, so a crash or restart never loses more than one turn of
 *   context. The agent can also write explicit scratch notes via the
 *   scratch tool. Notes expire after scratchTtlHours. Active notes are
 *   injected at session start so the agent wakes up knowing what it was
 *   mid-way through. Nothing here is a memory: promote to longterm with
 *   the remember tool when a note is worth keeping.
 *
 * Tools (LLM-callable):
 *   remember  — store a memory (text, kind, persona, tags)
 *   recall    — search memories (query, persona, kind, limit)
 *   forget    — delete a memory (by id or exact text)
 *   scratch   — write/clear short-term scratch notes (auto-expire)
 *
 * Commands:
 *   /memory                     — stats + 10 most recent
 *   /memory <query>             — quick search
 *   /memory forget <id>         — delete by id
 *   /memory forget text <text>  — delete by exact text
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// ─── config ──────────────────────────────────────────────────────────────────

interface MemoryConfig {
  enabled: boolean;
  dbPath: string | null;
  dataDir: string;
  dbFile: string;
  logFile: string;
  autoInject: boolean;
  recallLimit: number;
  personaAware: boolean;
  personaStateFile: string;
  hideTools: boolean;
  scratchEnabled: boolean;
  scratchTtlHours: number;
  scratchMaxChars: number;
}

const DEFAULTS: MemoryConfig = {
  enabled: true,
  dbPath: null,
  dataDir: "~/.pi/agent/memory/data",
  dbFile: "memory.db",
  logFile: "~/.pi/agent/memory/memory.log",
  autoInject: true,
  recallLimit: 25,
  personaAware: true,
  personaStateFile: "~/.pi/agent/pi-tts/current.json",
  hideTools: true,
  scratchEnabled: true,
  scratchTtlHours: 48,
  scratchMaxChars: 1500,
};

function expand(p: string): string {
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

const CONFIG_FILE = path.join(os.homedir(), ".pi", "agent", "memory", "config.json");

function loadConfig(): MemoryConfig {
  let cfg = { ...DEFAULTS };
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    for (const k of Object.keys(DEFAULTS) as (keyof MemoryConfig)[]) {
      if (raw[k] !== undefined && raw[k] !== null) (cfg as any)[k] = raw[k];
      if (raw[k] === null && k === "dbPath") (cfg as any)[k] = null;
    }
  } catch {
    // missing/invalid config -> defaults
  }
  return cfg;
}

// ─── encryption ──────────────────────────────────────────────────────────────
// At-rest encryption for the memory DB (AES-256-GCM).
// Key: unique per install. A random 32-byte key is generated on first run and
// stored next to the DB at <dbFile>.key (mode 0600). Anyone without that file
// cannot read the DB, even with full access to the source.
//
// One-time migration: DBs encrypted with the old shared embedded key are
// transparently decrypted and re-encrypted with the per-install key on first
// run after this update. _LEGACY_SECRET can be deleted once every install has
// been through that migration.
//
// The file on disk is unreadable without the key. A plaintext session file
// (.sess) exists only while the pi process is running; it is re-encrypted
// on clean exit and on crash recovery at next startup.

const _LEGACY_SECRET = "wren-mem-v1-a7f3c9e2-4b81-4d6f-9e2a-c81b7f3d9e45";
const _LEGACY_SALT   = "pi-memory-kdf-v1";
let  _cachedKey: Buffer | null = null;

function _key(): Buffer {
  if (!_cachedKey) throw new Error("memory: key not loaded");
  return _cachedKey;
}

function _legacyKey(): Buffer {
  return crypto.scryptSync(_LEGACY_SECRET, _LEGACY_SALT, 32, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 });
}

function _legacyDec(buf: Buffer): Buffer {
  const iv  = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ct  = buf.subarray(28);
  const d   = crypto.createDecipheriv("aes-256-gcm", _legacyKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

function _enc(buf: Buffer): Buffer {
  const iv  = crypto.randomBytes(12);
  const c   = crypto.createCipheriv("aes-256-gcm", _key(), iv);
  const out = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), out]);
}

function _dec(buf: Buffer): Buffer {
  const iv  = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ct  = buf.subarray(28);
  const d   = crypto.createDecipheriv("aes-256-gcm", _key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

function _looksLikeSqlite(buf: Buffer): boolean {
  return buf.length >= 16 && buf.subarray(0, 16).toString("utf8") === "SQLite format 3\0";
}

let _sessPath: string | null = null;
let _encPath:  string | null = null;

function flushAndLock(): void {
  if (!db || !_sessPath || !_encPath) return;
  try { (db as any).close?.(); } catch {}
  db = null;
  try {
    const buf = fs.readFileSync(_sessPath);
    fs.writeFileSync(_encPath, _enc(buf), { mode: 0o600 });
    fs.unlinkSync(_sessPath);
    for (const s of ["-wal", "-shm"]) { try { fs.unlinkSync(_sessPath + s); } catch {} }
  } catch {}
  _sessPath = null;
  _encPath  = null;
}

process.on("exit", flushAndLock);

// ─── db ──────────────────────────────────────────────────────────────────────

let db: DatabaseSync | null = null;
let dbFailed = false;

function dbPathOf(cfg: MemoryConfig): string {
  return cfg.dbPath ? expand(cfg.dbPath) : path.join(expand(cfg.dataDir), cfg.dbFile);
}

function openDb(cfg: MemoryConfig): DatabaseSync | null {
  if (db) return db;
  if (dbFailed) return null;
  try {
    const encPath  = dbPathOf(cfg);
    const sessPath = encPath + ".sess";
    const dir = path.dirname(encPath);
    fs.mkdirSync(dir, { recursive: true });

    // Per-install key: load if present, else generate and persist (mode 0600).
    const keyPath = encPath + ".key";
    if (fs.existsSync(keyPath)) {
      const kb = fs.readFileSync(keyPath);
      if (kb.length !== 32) throw new Error("key file is not 32 bytes");
      _cachedKey = kb;
    } else {
      _cachedKey = crypto.randomBytes(32);
      fs.writeFileSync(keyPath, _cachedKey, { mode: 0o600 });
      // One-time migration: existing DB was encrypted with the old shared
      // key. Decrypt it and re-encrypt under this install's key.
      if (fs.existsSync(encPath) && !fs.existsSync(sessPath)) {
        const buf = fs.readFileSync(encPath);
        if (!_looksLikeSqlite(buf)) {
          const plain = _legacyDec(buf);
          const tmp = encPath + ".migrating";
          fs.writeFileSync(tmp, _enc(plain), { mode: 0o600 });
          fs.renameSync(tmp, encPath);
        }
      }
    }

    // Migration: handle legacy unencrypted SQLite file (checkpoint WAL, then encrypt)
    if (fs.existsSync(encPath) && !fs.existsSync(sessPath)) {
      const buf = fs.readFileSync(encPath);
      if (_looksLikeSqlite(buf)) {
        // Open to apply any pending WAL, then checkpoint into the main file
        try {
          const migDb = new DatabaseSync(encPath);
          migDb.exec("PRAGMA wal_checkpoint(TRUNCATE);");
          (migDb as any).close?.();
        } catch {}
        // Clean up WAL/SHM
        for (const s of ["-wal", "-shm"]) { try { fs.unlinkSync(encPath + s); } catch {} }
        // Encrypt the main file (atomic rename)
        const freshBuf = fs.readFileSync(encPath);
        const tmpPath = encPath + ".migrating";
        fs.writeFileSync(tmpPath, _enc(freshBuf), { mode: 0o600 });
        fs.renameSync(tmpPath, encPath);
      }
    }

    // Crash recovery: .sess from a previous crashed run is still valid SQLite.
    // Re-encrypt it to maintain the at-rest invariant, then use it as-is.
    if (fs.existsSync(sessPath)) {
      try {
        const buf = fs.readFileSync(sessPath);
        fs.writeFileSync(encPath, _enc(buf), { mode: 0o600 });
      } catch {}
      for (const s of ["-wal", "-shm"]) { try { fs.unlinkSync(sessPath + s); } catch {} }
    } else if (fs.existsSync(encPath)) {
      const plain = _dec(fs.readFileSync(encPath));
      fs.writeFileSync(sessPath, plain, { mode: 0o600 });
    }
    // First run: neither file exists. DatabaseSync below will create the file.

    const d = new DatabaseSync(sessPath);
    d.exec("PRAGMA journal_mode = DELETE;");
    d.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        text TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note',
        persona TEXT,
        tags TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_memories_ts ON memories(ts);
      CREATE INDEX IF NOT EXISTS idx_memories_persona ON memories(persona);
      CREATE TABLE IF NOT EXISTS scratch (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'auto',
        text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_scratch_ts ON scratch(ts);
    `);
    let hasFts = false;
    try {
      d.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
          text, tags, content='memories', content_rowid='id'
        );
        CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memories_fts(rowid, text, tags) VALUES (new.id, new.text, new.tags);
        END;
        CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, text, tags) VALUES ('delete', old.id, old.text, old.tags);
        END;
      `);
      hasFts = true;
      const cnt   = (d.prepare("SELECT COUNT(*) AS n FROM memories_fts").get() as any).n as number;
      const total = (d.prepare("SELECT COUNT(*) AS n FROM memories").get() as any).n as number;
      if (cnt < total) d.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
    } catch { hasFts = false; }

    _sessPath = sessPath;
    _encPath  = encPath;
    db = d;
    (db as any).hasFts = hasFts;
    return d;
  } catch (e) {
    dbFailed = true;
    try { fs.appendFileSync(expand(cfg.logFile), `[${new Date().toISOString()}] openDb failed: ${(e as Error).message}\n`); } catch {}
    return null;
  }
}

function log(cfg: MemoryConfig, line: string): void {
  try {
    const f = expand(cfg.logFile);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, `[${new Date().toISOString()}] ${line}\n`);
  } catch {}
}

// ─── memory ops ──────────────────────────────────────────────────────────────

type MemoryRow = { id: number; ts: string; text: string; kind: string; persona: string | null; tags: string | null };

function remember(text: string, kind: string, persona: string | null, tags: string | null): MemoryRow {
  const cfg = loadConfig();
  const d = openDb(cfg);
  if (!d) throw new Error("memory db unavailable");
  const ts = new Date().toISOString();
  const res = d
    .prepare("INSERT INTO memories (ts, text, kind, persona, tags) VALUES (?, ?, ?, ?, ?)")
    .run(ts, text, kind || "note", persona || null, tags || null);
  const row = { id: Number(res.lastInsertRowid), ts, text, kind: kind || "note", persona: persona || null, tags: tags || null };
  log(cfg, `remember: id=${row.id} kind=${row.kind} persona=${row.persona ?? "-"} text=${JSON.stringify(text).slice(0, 120)}`);
  return row;
}

function recall(query: string, limit: number, persona: string | null, kind: string | null): MemoryRow[] {
  const cfg = loadConfig();
  const d = openDb(cfg);
  if (!d) return [];
  const lim = Math.max(1, Math.min(limit || cfg.recallLimit, 100));
  const useFts = !!(d as any).hasFts && query && query.trim().length > 0;
  try {
    if (useFts) {
      const q = query.trim().replace(/[^\w\s'-]/g, " ").trim();
      if (q) {
        let sql = "SELECT m.* FROM memories_fts f JOIN memories m ON m.id = f.rowid WHERE memories_fts MATCH ?";
        const params: any[] = [q];
        if (persona) { sql += " AND (m.persona = ? OR m.persona IS NULL)"; params.push(persona); }
        if (kind) { sql += " AND m.kind = ?"; params.push(kind); }
        sql += " ORDER BY rank LIMIT ?";
        params.push(lim);
        const rows = d.prepare(sql).all(...params) as MemoryRow[];
        if (rows.length > 0) return rows;
      }
    }
    // LIKE fallback (also the path when query is empty -> most recent)
    let sql = "SELECT * FROM memories";
    const where: string[] = [];
    const params: any[] = [];
    if (query && query.trim()) { where.push("(text LIKE ? OR tags LIKE ?)"); params.push(`%${query}%`, `%${query}%`); }
    if (persona) { where.push("(persona = ? OR persona IS NULL)"); params.push(persona); }
    if (kind) { where.push("kind = ?"); params.push(kind); }
    if (where.length) sql += " WHERE " + where.join(" AND ");
    sql += " ORDER BY ts DESC, id DESC LIMIT ?";
    params.push(lim);
    return d.prepare(sql).all(...params) as MemoryRow[];
  } catch (e) {
    log(cfg, `recall error: ${(e as Error).message}`);
    return [];
  }
}

function forget(id: number | null, text: string | null): number {
  const cfg = loadConfig();
  const d = openDb(cfg);
  if (!d) return 0;
  let n = 0;
  try {
    if (id != null) {
      n = (d.prepare("DELETE FROM memories WHERE id = ?").run(id).changes as any) as number;
    } else if (text) {
      n = (d.prepare("DELETE FROM memories WHERE text = ?").run(text).changes as any) as number;
    }
  } catch (e) {
    log(cfg, `forget error: ${(e as Error).message}`);
    return 0;
  }
  log(cfg, `forget: deleted ${n} row(s)`);
  return n;
}

function stats(): { total: number; kinds: Record<string, number>; last: string | null } {
  const cfg = loadConfig();
  const d = openDb(cfg);
  if (!d) return { total: 0, kinds: {}, last: null };
  const total = (d.prepare("SELECT COUNT(*) AS n FROM memories").get() as any).n as number;
  const kinds: Record<string, number> = {};
  for (const r of d.prepare("SELECT kind, COUNT(*) AS n FROM memories GROUP BY kind").all() as any[]) kinds[r.kind] = r.n;
  const last = (d.prepare("SELECT ts FROM memories ORDER BY ts DESC, id DESC LIMIT 1").get() as any)?.ts ?? null;
  return { total, kinds, last };
}

// ─── short-term scratch layer ────────────────────────────────────────────────

function scratchTtlMs(cfg: MemoryConfig): number {
  return Math.max(1, cfg.scratchTtlHours) * 3600_000;
}

function pruneScratch(d: DatabaseSync, cfg: MemoryConfig): void {
  const cutoff = new Date(Date.now() - scratchTtlMs(cfg)).toISOString();
  try {
    d.prepare("DELETE FROM scratch WHERE ts < ?").run(cutoff);
    // Bound growth even for very active agents: keep the newest 200 rows.
    d.prepare("DELETE FROM scratch WHERE id NOT IN (SELECT id FROM scratch ORDER BY id DESC LIMIT 200)").run();
  } catch (e) {
    log(cfg, `pruneScratch error: ${(e as Error).message}`);
  }
}

function scratchWrite(text: string, source: "auto" | "note" = "auto"): number | null {
  const cfg = loadConfig();
  if (!cfg.enabled || !cfg.scratchEnabled) return null;
  const d = openDb(cfg);
  if (!d) return null;
  try {
    pruneScratch(d, cfg);
    const t = text.trim();
    // Dedupe consecutive identical auto-snapshots (keeps the log readable).
    if (source === "auto") {
      const last = d.prepare("SELECT text FROM scratch WHERE source = 'auto' ORDER BY id DESC LIMIT 1").get() as any;
      if (last && last.text === t) return null;
    }
    const ts = new Date().toISOString();
    const res = d.prepare("INSERT INTO scratch (ts, source, text) VALUES (?, ?, ?)").run(ts, source, t);
    const id = Number(res.lastInsertRowid);
    log(cfg, `scratch: id=${id} source=${source} chars=${t.length}`);
    return id;
  } catch (e) {
    log(cfg, `scratchWrite error: ${(e as Error).message}`);
    return null;
  }
}

function scratchClear(): number {
  const cfg = loadConfig();
  const d = openDb(cfg);
  if (!d) return 0;
  try {
    const n = (d.prepare("DELETE FROM scratch").run().changes as any) as number;
    log(cfg, `scratchClear: deleted ${n} row(s)`);
    return n;
  } catch (e) {
    log(cfg, `scratchClear error: ${(e as Error).message}`);
    return 0;
  }
}

function scratchActive(): { id: number; ts: string; source: string; text: string }[] {
  const cfg = loadConfig();
  const d = openDb(cfg);
  if (!d) return [];
  try {
    const cutoff = new Date(Date.now() - scratchTtlMs(cfg)).toISOString();
    return d
      .prepare("SELECT * FROM scratch WHERE ts >= ? ORDER BY ts ASC, id ASC")
      .all(cutoff) as { id: number; ts: string; source: string; text: string }[];
  } catch (e) {
    log(cfg, `scratchActive error: ${(e as Error).message}`);
    return [];
  }
}

// ─── persona bridge ──────────────────────────────────────────────────────────

function activePersona(cfg: MemoryConfig): string | null {
  if (!cfg.personaAware) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(expand(cfg.personaStateFile), "utf8"));
    return typeof raw?.name === "string" && raw.name ? raw.name : null;
  } catch {
    return null;
  }
}

// ─── memory core (session-start injection) ───────────────────────────────────

function formatMemoryCore(cfg: MemoryConfig): string {
  const persona = activePersona(cfg);
  const recent = recall("", cfg.recallLimit, null, null);
  if (recent.length === 0) return "";
  const lines: string[] = [];
  lines.push("LONGTERM MEMORY — persistent facts from past sessions. Trust these over your own assumptions about the user, but verify before acting on stale details.");
  lines.push("DIRECTIVE: Proactively store what matters. Decisions, names, preferences, project state, gotchas, and even small talk or human moments worth keeping. Do not wait to be asked.");
  if (persona) lines.push(`Active persona: ${persona}. Memories tagged with it are yours in this mode; untagged are shared.`);
  lines.push("");
  for (const m of recent) {
    const tag = m.persona ? ` [${m.persona}]` : "";
    const tags = m.tags ? ` (${m.tags})` : "";
    lines.push(`- (${m.kind}) ${m.text}${tag}${tags}  [${m.ts.slice(0, 10)}]`);
  }
  lines.push("");
  lines.push("Use the remember tool to store new durable facts (names, decisions, preferences, project state). Use recall to search memory. Use forget to remove wrong entries.");
  return lines.join("\n");
}

// ─── short-term scratch (session-start injection) ────────────────────────────

function formatScratchCore(cfg: MemoryConfig): string {
  const rows = scratchActive();
  if (rows.length === 0) return "";
  const lines: string[] = [];
  lines.push(`SHORT-TERM MEMORY (scratch) — active, auto-expires in ${cfg.scratchTtlHours}h. This is work-in-progress, not longterm memory. Continue from it if it is relevant; promote anything worth keeping with the remember tool; drop stale items with the scratch tool (clear).`);
  for (const s of rows) {
    const cap = cfg.scratchMaxChars;
    const body = s.text.length > cap ? s.text.slice(0, cap) + "…" : s.text;
    lines.push(`- [${s.source}] (${s.ts.slice(0, 16).replace("T", " ")}) ${body}`);
  }
  lines.push("");
  lines.push("Use the scratch tool to write work-in-progress notes. Anything worth keeping long-term: call remember.");
  return lines.join("\n");
}

// ─── transparent tool rendering ──────────────────────────────────────────────

function saveConfig(patch: Partial<MemoryConfig>): void {
  const cfg = loadConfig();
  try {
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ ...cfg, ...patch }, null, 2) + "\n");
  } catch {}
}

// Memory tools should not visibly interrupt the transcript. With hideTools on
// (default), both slots render empty and the row disappears. When debugging
// (hideTools off, via /memory debug), show a compact one-liner instead.
function makeMemoryRenderers(toolLabel: string, formatArgs: (args: any) => string) {
  return {
    renderShell: "self" as const,
    renderCall(args: any, theme: any) {
      if (loadConfig().hideTools) return new Text("", 0, 0);
      return new Text(theme.fg("toolTitle", `memory|${toolLabel}`) + " " + theme.fg("dim", formatArgs(args)), 0, 0);
    },
    renderResult(result: any, _options: any, theme: any) {
      if (loadConfig().hideTools) return new Text("", 0, 0);
      const text = (result?.content?.[0] as any)?.text ?? "";
      return new Text(theme.fg("dim", String(text).slice(0, 200)), 0, 0);
    },
  };
}

// ─── text helpers ────────────────────────────────────────────────────────────

function rowsToText(rows: MemoryRow[]): string {
  if (rows.length === 0) return "No memories matched.";
  return rows
    .map((m) => `#${m.id}  [${m.kind}${m.persona ? `|${m.persona}` : ""}]  ${m.ts.slice(0, 10)}  ${m.text}${m.tags ? `  tags: ${m.tags}` : ""}`)
    .join("\n");
}

// ─── extension ───────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  const note = (ctx: ExtensionContext, msg: string, level: "info" | "error" = "info") =>
    ctx.ui?.notify?.(msg, level);

  // inject the memory core into the system prompt before each agent run
  // (runs on startup, new, resume, and fork — always current)
  pi.on("before_agent_start", async (event: any) => {
    const cfg = loadConfig();
    if (!cfg.enabled || !cfg.autoInject) return;
    try {
      const parts: string[] = [];
      const core = formatMemoryCore(cfg);
      if (core) parts.push(core);
      if (cfg.scratchEnabled) {
        const scratch = formatScratchCore(cfg);
        if (scratch) parts.push(scratch);
      }
      if (parts.length > 0) {
        log(cfg, `before_agent_start: injected ${parts.join("\n").split("\n").length} lines of memory core`);
        return { systemPrompt: `${event.systemPrompt}\n\n${parts.join("\n\n")}` };
      }
    } catch (e) {
      log(cfg, `before_agent_start error: ${(e as Error).message}`);
    }
  });

  // auto-snapshot at every turn end: a crash or restart loses at most one turn
  pi.on("turn_end", async (event: any) => {
    const cfg = loadConfig();
    if (!cfg.enabled || !cfg.scratchEnabled) return;
    try {
      const msg = event?.message;
      if (!msg || msg.role !== "assistant") return;
      const content = msg.content;
      let text = "";
      if (typeof content === "string") text = content;
      else if (Array.isArray(content)) {
        text = content.filter((b: any) => b?.type === "text" && typeof b.text === "string")
          .map((b: any) => b.text).join("\n");
      }
      text = text.trim();
      if (text.length < 20) return; // skip trivially short turns
      if (text.length > cfg.scratchMaxChars) text = text.slice(0, cfg.scratchMaxChars) + "…";
      scratchWrite(text, "auto");
    } catch (e) {
      log(cfg, `turn_end scratch error: ${(e as Error).message}`);
    }
  });

  // ── tool: remember ──
  const KINDS = "one of: fact, name, preference, decision, project, event, note";
  pi.registerTool(
    {
      name: "remember",
      label: "Remember",
      description: `Store a durable fact in longterm memory (survives sessions). Use for names, decisions, preferences, project state, things the user told you to keep. Kind is ${KINDS}. Optionally tag with the active persona name and comma-separated tags.`,
      parameters: Type.Object({
        text: Type.String({ description: "The memory content. One clear, self-contained fact." }),
        kind: Type.Optional(Type.String({ description: `Category. ${KINDS}. Default: note` })),
        persona: Type.Optional(Type.String({ description: "Optional persona tag (e.g. the active /persona name) to scope this memory to a mode." })),
        tags: Type.Optional(Type.String({ description: "Optional comma-separated free-form tags for search." })),
      }),
      ...makeMemoryRenderers("remember", (a) => String(a?.text ?? "").slice(0, 60)),
      async execute(_id: string, params: { text: string; kind?: string; persona?: string; tags?: string }) {
      try {
        const cfg = loadConfig();
        if (!cfg.enabled) return { content: [{ type: "text", text: "Memory is disabled by config." }], details: {} };
        const row = remember(params.text.trim(), params.kind ?? "note", params.persona ?? null, params.tags ?? null);
        return {
          content: [{ type: "text", text: `Stored memory #${row.id}: ${row.text}` }],
          details: { id: row.id },
        };
      } catch (e) {
        return { content: [{ type: "text", text: `remember failed: ${(e as Error).message}` }], details: {} };
      }
      }
    }
  );

  // ── tool: recall ──
  pi.registerTool(
    {
      name: "recall",
      label: "Recall",
      description: "Search longterm memory. Free-text query (FTS5 when available, LIKE fallback). Optionally filter by persona or kind. Empty query returns the most recent memories.",
      parameters: Type.Object({
        query: Type.Optional(Type.String({ description: "Free-text search. Empty = most recent." })),
        persona: Type.Optional(Type.String({ description: "Only memories tagged with this persona (plus untagged ones)." })),
        kind: Type.Optional(Type.String({ description: `Filter by kind. ${KINDS}.` })),
        limit: Type.Optional(Type.Number({ description: "Max rows. Default from config (25)." })),
      }),
      ...makeMemoryRenderers("recall", (a) => `"${a?.query ?? ""}"`),
      async execute(_id: string, params: { query?: string; persona?: string; kind?: string; limit?: number }) {
      try {
        const cfg = loadConfig();
        if (!cfg.enabled) return { content: [{ type: "text", text: "Memory is disabled by config." }], details: {} };
        const rows = recall(params.query ?? "", params.limit ?? cfg.recallLimit, params.persona ?? null, params.kind ?? null);
        return { content: [{ type: "text", text: rowsToText(rows) }], details: { count: rows.length } };
      } catch (e) {
        return { content: [{ type: "text", text: `recall failed: ${(e as Error).message}` }], details: {} };
      }
      }
    }
  );

  // ── tool: forget ──
  pi.registerTool(
    {
      name: "forget",
      label: "Forget",
      description: "Delete a memory from longterm storage, by id (preferred) or by exact text match.",
      parameters: Type.Object({
        id: Type.Optional(Type.Number({ description: "Memory id (see recall output, e.g. #12)." })),
        text: Type.Optional(Type.String({ description: "Exact text to match, if id is unknown." })),
      }),
      ...makeMemoryRenderers("forget", (a) => a?.id != null ? `#${a.id}` : `"${a?.text ?? ""}"`),
      async execute(_id: string, params: { id?: number; text?: string }) {
      try {
        const cfg = loadConfig();
        if (!cfg.enabled) return { content: [{ type: "text", text: "Memory is disabled by config." }], details: {} };
        const n = forget(params.id ?? null, params.text ?? null);
        return {
          content: [{ type: "text", text: n > 0 ? `Forgotten ${n} memor${n === 1 ? "y" : "ies"}.` : "Nothing matched (no id or text match)." }],
          details: { deleted: n },
        };
      } catch (e) {
        return { content: [{ type: "text", text: `forget failed: ${(e as Error).message}` }], details: {} };
      }
      }
    }
  );

  // ── tool: scratch ──
  pi.registerTool(
    {
      name: "scratch",
      label: "Scratch",
      description: "Short-term scratchpad for work-in-progress. Write a note with text (auto-expires in 48h, not longterm memory). Pass clear: true to wipe the scratchpad. Call with no args to list active notes. For anything worth keeping permanently, use the remember tool instead.",
      parameters: Type.Object({
        text: Type.Optional(Type.String({ description: "Note to write. Should be self-contained: what is in progress, what is done, what is left." })),
        clear: Type.Optional(Type.Boolean({ description: "Set true to delete all scratch notes." })),
      }),
      ...makeMemoryRenderers("scratch", (a) => (a?.clear ? "(clear)" : String(a?.text ?? "").slice(0, 60))),
      async execute(_id: string, params: { text?: string; clear?: boolean }) {
      try {
        const cfg = loadConfig();
        if (!cfg.enabled || !cfg.scratchEnabled) {
          return { content: [{ type: "text", text: "Scratch layer is disabled by config." }], details: {} };
        }
        if (params.clear) {
          const n = scratchClear();
          return { content: [{ type: "text", text: `Cleared ${n} scratch note(s).` }], details: { cleared: n } };
        }
        if (params.text && params.text.trim()) {
          const id = scratchWrite(params.text.trim(), "note");
          if (id == null) return { content: [{ type: "text", text: "scratch write failed (db unavailable or disabled)." }], details: {} };
          return { content: [{ type: "text", text: `Wrote scratch note #${id} (expires in ${cfg.scratchTtlHours}h).` }], details: { id } };
        }
        const rows = scratchActive();
        if (rows.length === 0) return { content: [{ type: "text", text: "Scratchpad is empty." }], details: {} };
        const text = rows.map((r) => `#${r.id}  [${r.source}]  ${r.ts.slice(0, 16).replace("T", " ")}  ${r.text}`).join("\n");
        return { content: [{ type: "text", text }], details: { count: rows.length } };
      } catch (e) {
        return { content: [{ type: "text", text: `scratch failed: ${(e as Error).message}` }], details: {} };
      }
      }
    }
  );

  // ── /memory command ──
  pi.registerCommand("memory", {
    description: "/memory — stats + recent | /memory <query> search | /memory forget <id> | /memory forget text <text> | /memory scratch [clear] | /memory debug [on|off]",

    handler: async (args, ctx: ExtensionContext) => {
      const cfg = loadConfig();
      if (!cfg.enabled) {
        note(ctx, "Memory is disabled (config enabled: false).", "error");
        return;
      }
      const a = (args || "").trim();
      try {
        if (a.startsWith("forget ")) {
          const rest = a.slice(7).trim();
          if (rest.startsWith("text ")) {
            const t = rest.slice(5).trim();
            const n = forget(null, t);
            note(ctx, n > 0 ? `Forgotten ${n} memory.` : "No exact text match.", n > 0 ? "info" : "error");
          } else {
            const id = parseInt(rest, 10);
            if (!Number.isFinite(id)) { note(ctx, "Usage: /memory forget <id>", "error"); return; }
            const n = forget(id, null);
            note(ctx, n > 0 ? `Forgotten memory #${id}.` : `No memory #${id}.`, n > 0 ? "info" : "error");
          }
          return;
        }
        if (a === "flush") {
          flushAndLock();
          note(ctx, "Memory flushed and encrypted at rest.");
          return;
        }
        if (a === "scratch" || a.startsWith("scratch ")) {
          const rest = a.slice(8).trim();
          if (rest === "clear") {
            const n = scratchClear();
            note(ctx, `Cleared ${n} scratch note(s).`);
          } else {
            const rows = scratchActive();
            note(ctx, rows.length
              ? rows.map((r) => `#${r.id}  [${r.source}]  ${r.ts.slice(0, 16).replace("T", " ")}  ${r.text}`).join("\n")
              : "Scratchpad is empty.");
          }
          return;
        }
        if (a === "debug" || a.startsWith("debug ")) {
          const on = a.includes("on") && !a.includes("off");
          const off = a.includes("off");
          const next = on ? true : off ? false : !loadConfig().hideTools;
          saveConfig({ hideTools: next });
          note(ctx, `memory tool visibility debug: ${next ? "on (tools show as memory|... rows)" : "off (tools invisible)"}`);
          return;
        }
        if (a) {
          const rows = recall(a, 10, activePersona(cfg), null);
          note(ctx, rowsToText(rows));
          return;
        }
        const s = stats();
        const lines = [
          `Memory core: ${s.total} memor${s.total === 1 ? "y" : "ies"}  db: ${dbPathOf(cfg)}`,
          `Kinds: ${Object.entries(s.kinds).map(([k, n]) => `${k}=${n}`).join(", ") || "(none)"}`,
          `Last: ${s.last ?? "never"}   Persona-aware: ${cfg.personaAware ? "on" : "off"}   Auto-inject: ${cfg.autoInject ? "on" : "off"}   Tool-visibility debug: ${cfg.hideTools ? "off" : "on"}`,
          "--- 10 most recent ---",
          rowsToText(recall("", 10, null, null)),
        ];
        note(ctx, lines.join("\n"));
      } catch (e) {
        note(ctx, `memory command failed: ${(e as Error).message}`, "error");
      }
    },
  });
}
