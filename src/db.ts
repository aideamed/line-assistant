import { DatabaseSync } from "node:sqlite";

export interface MessageRow {
  id: string;
  chat_mid: string;
  sender_mid: string;
  created_at: number; // ms epoch
  content_type: string;
  text: string | null;
  raw_json: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chats (mid TEXT PRIMARY KEY, name TEXT, type TEXT, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS contacts (mid TEXT PRIMARY KEY, display_name TEXT, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, chat_mid TEXT NOT NULL, sender_mid TEXT, created_at INTEGER NOT NULL,
  content_type TEXT, text TEXT, raw_json TEXT, inserted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_chat_time ON messages (chat_mid, created_at);
CREATE INDEX IF NOT EXISTS messages_time ON messages (created_at);
CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT);
`;

/** Writer side (sync). WAL so the MCP reader never blocks it. */
export function openWritable(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;");
  db.exec(SCHEMA);
  return db;
}

/** Reader side (MCP). */
export function openReadOnly(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec("PRAGMA busy_timeout=5000;");
  return db;
}

export function setState(db: DatabaseSync, key: string, value: string): void {
  db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
}

export function getState(db: DatabaseSync, key: string): string | null {
  const r = db.prepare("SELECT value FROM sync_state WHERE key=?").get(key) as { value: string } | undefined;
  return r?.value ?? null;
}

export function upsertChat(db: DatabaseSync, mid: string, name: string | null, type: string): void {
  db.prepare(
    "INSERT INTO chats (mid, name, type, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(mid) DO UPDATE SET name=coalesce(excluded.name, chats.name), type=excluded.type, updated_at=excluded.updated_at",
  ).run(mid, name, type, Date.now());
}

export function upsertContact(db: DatabaseSync, mid: string, displayName: string): void {
  db.prepare(
    "INSERT INTO contacts (mid, display_name, updated_at) VALUES (?, ?, ?) ON CONFLICT(mid) DO UPDATE SET display_name=excluded.display_name, updated_at=excluded.updated_at",
  ).run(mid, displayName, Date.now());
}

/** Dedup by message id. Returns true when a new row was stored. */
export function insertMessage(db: DatabaseSync, m: MessageRow): boolean {
  const r = db
    .prepare(
      "INSERT OR IGNORE INTO messages (id, chat_mid, sender_mid, created_at, content_type, text, raw_json, inserted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(m.id, m.chat_mid, m.sender_mid, m.created_at, m.content_type, m.text, m.raw_json, Date.now());
  return Number(r.changes) > 0;
}

// ---- reader queries (used by MCP) ----

export interface ChatSummary {
  mid: string;
  name: string | null;
  type: string | null;
  last_message_at: number | null;
  message_count: number;
}

export function listChats(db: DatabaseSync, query?: string, limit = 200): ChatSummary[] {
  const like = query ? `%${escapeLike(query)}%` : "%";
  // chats that only exist through messages (no chats row) are still listed
  return db
    .prepare(
      `SELECT c.mid AS mid, c.name AS name, c.type AS type,
              (SELECT max(created_at) FROM messages m WHERE m.chat_mid = c.mid) AS last_message_at,
              (SELECT count(*) FROM messages m WHERE m.chat_mid = c.mid) AS message_count
       FROM chats c
       WHERE coalesce(c.name, '') LIKE ? ESCAPE '\\' OR c.mid LIKE ? ESCAPE '\\'
       ORDER BY last_message_at DESC NULLS LAST LIMIT ?`,
    )
    .all(like, like, limit) as unknown as ChatSummary[];
}

export interface MessageOut {
  id: string;
  chat_mid: string;
  chat_name: string | null;
  created_at: number;
  sender_mid: string | null;
  sender_name: string | null;
  content_type: string | null;
  text: string | null;
}

const MSG_SELECT = `SELECT m.id, m.chat_mid, c.name AS chat_name, m.created_at, m.sender_mid,
  ct.display_name AS sender_name, m.content_type, m.text
  FROM messages m
  LEFT JOIN chats c ON c.mid = m.chat_mid
  LEFT JOIN contacts ct ON ct.mid = m.sender_mid`;

export function getMessages(
  db: DatabaseSync,
  o: { chatMid: string; since?: number; until?: number; limit: number },
): MessageOut[] {
  // newest `limit` rows in range, returned oldest-first
  const rows = db
    .prepare(`${MSG_SELECT} WHERE m.chat_mid = ? AND m.created_at >= ? AND m.created_at <= ? ORDER BY m.created_at DESC, m.id DESC LIMIT ?`)
    .all(o.chatMid, o.since ?? 0, o.until ?? Number.MAX_SAFE_INTEGER, o.limit) as unknown as MessageOut[];
  return rows.reverse();
}

export function searchMessages(
  db: DatabaseSync,
  o: { keyword: string; chatMid?: string; since?: number; limit: number },
): MessageOut[] {
  return db
    .prepare(
      `${MSG_SELECT} WHERE m.text LIKE ? ESCAPE '\\' AND (? IS NULL OR m.chat_mid = ?) AND m.created_at >= ?
       ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
    )
    .all(`%${escapeLike(o.keyword)}%`, o.chatMid ?? null, o.chatMid ?? null, o.since ?? 0, o.limit) as unknown as MessageOut[];
}

/** running_since older than this = the previous run was cut off (Cloud Run timeout / crash), not still running */
export const STALE_RUN_MS = 6 * 60_000;

export function runState(raw: string | null, now = Date.now()): { running: boolean; running_since: number | null; stale_run_since: number | null } {
  const t = raw ? Date.parse(raw) : NaN;
  if (Number.isNaN(t)) return { running: false, running_since: null, stale_run_since: null };
  return now - t > STALE_RUN_MS ? { running: false, running_since: null, stale_run_since: t } : { running: true, running_since: t, stale_run_since: null };
}

export interface Status {
  running: boolean;
  running_since: number | null;
  stale_run_since: number | null;
  heartbeat_at: number | null;
  last_message_at: number | null;
  last_error: string | null;
  counts: { chats: number; contacts: number; messages: number };
  once: {
    last_run_at: number | null; last_run_ms: number | null; ops_count: number | null; new_messages: number | null;
    last_run_gap: boolean | null; last_gap_at: number | null; talk_revision: string | null; backfill_left: number;
  };
}

export function getStatus(db: DatabaseSync): Status {
  const n = (t: string) => Number((db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
  const num = (k: string) => {
    const v = getState(db, k);
    return v == null || v === "" ? null : Number(v);
  };
  return {
    ...runState(getState(db, "running_since")),
    heartbeat_at: num("heartbeat"),
    last_message_at: num("last_message_at"),
    last_error: getState(db, "last_error") || null,
    counts: { chats: n("chats"), contacts: n("contacts"), messages: n("messages") },
    once: {
      last_run_at: num("last_run_at"), last_run_ms: num("last_run_ms"), ops_count: num("ops_count"), new_messages: num("new_messages"),
      last_run_gap: getState(db, "last_run_gap") == null ? null : getState(db, "last_run_gap") === "1",
      last_gap_at: num("last_gap_at"), talk_revision: getState(db, "talk_revision"),
      backfill_left: (JSON.parse(getState(db, "backfill_pending") || "[]") as unknown[]).length,
    },
  };
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const TZ = "Asia/Taipei";
const fmt = new Intl.DateTimeFormat("sv-SE", {
  timeZone: TZ, hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

/** ms epoch -> "2026-12-11 14:03:22+08:00" (Asia/Taipei has no DST). */
export function fmtTime(ms: number | null | undefined): string | null {
  if (ms == null) return null;
  return `${fmt.format(new Date(ms))}+08:00`;
}

/** ISO string -> ms. Strings without a zone are read as Asia/Taipei. */
export function parseTime(s: string): number {
  let t = s.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) t += "T00:00:00";
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(t)) t += "+08:00";
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) throw new Error(`invalid time: ${s}`);
  return ms;
}
