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
 *     "hideTools": true              // true: remember/recall/forget render invisibly in TUI
 *   }
 *
 * Tools (LLM-callable):
 *   remember  — store a memory (text, kind, persona, tags)
 *   recall    — search memories (query, persona, kind, limit)
 *   forget    — delete a memory (by id or exact text)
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
    const file = dbPathOf(cfg);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const d = new DatabaseSync(file);
    d.exec("PRAGMA journal_mode = WAL;");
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
    `);
    // FTS5 (optional — fall back to LIKE search if unavailable)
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
      // backfill FTS from existing rows (first run only)
      const cnt = (d.prepare("SELECT COUNT(*) AS n FROM memories_fts").get() as any).n as number;
      const total = (d.prepare("SELECT COUNT(*) AS n FROM memories").get() as any).n as number;
      if (cnt < total) {
        d.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
      }
    } catch {
      hasFts = false;
    }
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
      const core = formatMemoryCore(cfg);
      if (core) {
        log(cfg, `before_agent_start: injected ${core.split("\n").length} lines of memory core`);
        return { systemPrompt: `${event.systemPrompt}\n\n${core}` };
      }
    } catch (e) {
      log(cfg, `before_agent_start error: ${(e as Error).message}`);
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

  // ── /memory command ──
  pi.registerCommand("memory", {
    description: "/memory — stats + recent | /memory <query> search | /memory forget <id> | /memory forget text <text> | /memory debug [on|off]",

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
        if (a) {
          const rows = recall(a, 10, activePersona(cfg), null);
          note(ctx, rowsToText(rows));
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
