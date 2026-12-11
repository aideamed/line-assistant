import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fmtTime, getMessages, getStatus, insertMessage, listChats, openWritable, parseTime, searchMessages, setState, upsertChat, upsertContact, type MessageRow } from "../src/db.ts";

const mk = (id: string, chat: string, at: number, text: string | null, sender = "uA"): MessageRow => ({
  id, chat_mid: chat, sender_mid: sender, created_at: at, content_type: "NONE", text, raw_json: "{}",
});

function seeded() {
  const db = openWritable(join(mkdtempSync(join(tmpdir(), "da-")), "t.db"));
  upsertChat(db, "c1", "Family 100%", "GROUP");
  upsertChat(db, "u1", "Alice", "USER");
  upsertContact(db, "uA", "Amy");
  insertMessage(db, mk("1", "c1", 1_000, "hello world"));
  insertMessage(db, mk("2", "c1", 2_000, "100% sure_thing"));
  insertMessage(db, mk("3", "c1", 3_000, null)); // undecryptable
  insertMessage(db, mk("4", "u1", 4_000, "hello alice"));
  return db;
}

test("insertMessage dedups by id", () => {
  const db = seeded();
  assert.equal(insertMessage(db, mk("1", "c1", 1_000, "changed")), false);
  assert.equal(getStatus(db).counts.messages, 4);
  assert.equal(getMessages(db, { chatMid: "c1", limit: 10 })[0].text, "hello world");
});

test("listChats: filter, counts, latest first, LIKE wildcards are literal", () => {
  const db = seeded();
  const all = listChats(db);
  assert.deepEqual(all.map((c) => c.mid), ["u1", "c1"]);
  assert.equal(all[1].message_count, 3);
  assert.equal(all[1].last_message_at, 3_000);
  assert.deepEqual(listChats(db, "100%").map((c) => c.mid), ["c1"]);
  assert.deepEqual(listChats(db, "%").map((c) => c.mid), ["c1"]); // "%" only matches the name containing a literal %
});

test("getMessages: range, limit keeps newest, oldest first, sender name joined", () => {
  const db = seeded();
  const r = getMessages(db, { chatMid: "c1", limit: 2 });
  assert.deepEqual(r.map((m) => m.id), ["2", "3"]);
  assert.equal(r[0].sender_name, "Amy");
  assert.deepEqual(getMessages(db, { chatMid: "c1", since: 2_000, until: 2_500, limit: 10 }).map((m) => m.id), ["2"]);
});

test("searchMessages: substring, escapes _ and %, chat filter, skips null text", () => {
  const db = seeded();
  assert.deepEqual(searchMessages(db, { keyword: "hello", limit: 10 }).map((m) => m.id), ["4", "1"]);
  assert.deepEqual(searchMessages(db, { keyword: "hello", chatMid: "c1", limit: 10 }).map((m) => m.id), ["1"]);
  assert.deepEqual(searchMessages(db, { keyword: "_", limit: 10 }).map((m) => m.id), ["2"]);
  assert.deepEqual(searchMessages(db, { keyword: "hello", since: 3_500, limit: 10 }).map((m) => m.id), ["4"]);
});

test("getStatus reads sync_state", () => {
  const db = seeded();
  setState(db, "heartbeat", "123");
  setState(db, "last_error", "AUTH_REVOKED");
  const s = getStatus(db);
  assert.equal(s.heartbeat_at, 123);
  assert.equal(s.last_error, "AUTH_REVOKED");
  assert.deepEqual(s.counts, { chats: 2, contacts: 1, messages: 4 });
  assert.equal(s.once.backfill_left, 0);
});

test("time helpers use Asia/Taipei", () => {
  assert.equal(fmtTime(Date.UTC(2026, 11, 11, 0, 0, 0)), "2026-12-11 08:00:00+08:00");
  assert.equal(parseTime("2026-12-11"), Date.UTC(2026, 11, 10, 16, 0, 0));
  assert.equal(parseTime("2026-12-11T08:00:00"), Date.UTC(2026, 11, 11, 0, 0, 0));
  assert.equal(parseTime("2026-12-11T00:00:00Z"), Date.UTC(2026, 11, 11, 0, 0, 0));
  assert.throws(() => parseTime("nope"));
});
