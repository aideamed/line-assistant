// Storage seam: SQLite for local dev / Docker, Firestore for Cloud Run. Only plain data, no LINE code.
import type { DatabaseSync } from "node:sqlite";
import * as q from "./db.ts";
import type { ChatSummary, DirectoryChat, MessageOut, MessageRow, Status } from "./db.ts";

export type { ChatSummary, DirectoryChat, MessageOut, MessageRow, Status };

export interface SearchOut { rows: MessageOut[]; scope: string }

export interface Store {
  getState(key: string): Promise<string | null>;
  setState(key: string, value: string): Promise<void>;
  /** several keys, atomically */
  saveState(kv: Record<string, string>): Promise<void>;
  upsertChat(mid: string, name: string | null, type: string): Promise<void>;
  /** create the chat row (no name) only if it does not exist; true when it was created now */
  ensureChat(mid: string, type: string): Promise<boolean>;
  chatName(mid: string): Promise<string | null>;
  upsertContact(mid: string, displayName: string): Promise<void>;
  contactName(mid: string): Promise<string | null>;
  /** the subset of `mids` that has no contact row */
  missingContacts(mids: string[]): Promise<string[]>;
  /** dedup by message id; true when a new row was stored */
  insertMessage(m: MessageRow): Promise<boolean>;
  /** `readable`: only chats it accepts (undefined = all), applied before the 200-chat limit */
  listChats(query?: string, readable?: (mid: string) => boolean): Promise<ChatSummary[]>;
  getMessages(o: { chatMid: string; since?: number; until?: number; limit: number }): Promise<MessageOut[]>;
  searchMessages(o: { keyword: string; chatMid?: string; since?: number; limit: number; readable?: (mid: string) => boolean }): Promise<SearchOut>;
  /** every known chat (stored or not) with its last activity; settings page */
  listDirectory(): Promise<DirectoryChat[]>;
  /** raise the last-activity time of chats whose messages are not stored */
  touchChats(items: { mid: string; at: number }[]): Promise<void>;
  /** stored messages per chat */
  countMessages(mids: string[]): Promise<Record<string, number>>;
  /** delete the stored messages of these chats (batched), keep the chat counters right; stops after the batch that crosses `deadline` (finished=false) */
  purgeChatMessages(mids: string[], deadline?: number): Promise<{ deleted: number; finished: boolean }>;
  getStatus(): Promise<Status>;
  close(): Promise<void>;
}

export class SqliteStore implements Store {
  db: DatabaseSync;
  constructor(db: DatabaseSync) { this.db = db; }
  async getState(key: string) { return q.getState(this.db, key); }
  async setState(key: string, value: string) { q.setState(this.db, key, value); }
  async saveState(kv: Record<string, string>) {
    this.db.exec("BEGIN");
    try { for (const [k, v] of Object.entries(kv)) q.setState(this.db, k, v); this.db.exec("COMMIT"); }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
  async upsertChat(mid: string, name: string | null, type: string) { q.upsertChat(this.db, mid, name, type); }
  async ensureChat(mid: string, type: string) {
    return Number(this.db.prepare("INSERT INTO chats (mid, name, type, updated_at) VALUES (?, NULL, ?, ?) ON CONFLICT(mid) DO NOTHING").run(mid, type, Date.now()).changes) > 0;
  }
  async chatName(mid: string) {
    return (this.db.prepare("SELECT name FROM chats WHERE mid=?").get(mid) as { name: string | null } | undefined)?.name ?? null;
  }
  async upsertContact(mid: string, displayName: string) { q.upsertContact(this.db, mid, displayName); }
  async contactName(mid: string) {
    return (this.db.prepare("SELECT display_name FROM contacts WHERE mid=?").get(mid) as { display_name: string } | undefined)?.display_name ?? null;
  }
  async missingContacts(mids: string[]) {
    const known = new Set((this.db.prepare("SELECT mid FROM contacts").all() as { mid: string }[]).map((r) => r.mid));
    return mids.filter((m) => !known.has(m));
  }
  async insertMessage(m: MessageRow) { return q.insertMessage(this.db, m); }
  async listChats(query?: string, readable?: (mid: string) => boolean) { return q.listChats(this.db, query, 200, readable); }
  async listDirectory() { return q.listDirectory(this.db); }
  async touchChats(items: { mid: string; at: number }[]) { q.touchChats(this.db, items); }
  async countMessages(mids: string[]) { return q.countMessages(this.db, mids); }
  async purgeChatMessages(mids: string[], _deadline?: number) { return { deleted: q.purgeChatMessages(this.db, mids), finished: true }; }
  async getMessages(o: Parameters<Store["getMessages"]>[0]) { return q.getMessages(this.db, o); }
  async searchMessages(o: Parameters<Store["searchMessages"]>[0]) {
    return { rows: q.searchMessages(this.db, o), scope: "all stored messages" };
  }
  async getStatus() { return q.getStatus(this.db); }
  async close() { this.db.close(); }
}
