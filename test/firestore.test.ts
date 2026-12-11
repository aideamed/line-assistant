// Needs the Firestore emulator: FIRESTORE_EMULATOR_HOST=127.0.0.1:8086 (docker: see README "Tests"). Skipped otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Firestore } from "@google-cloud/firestore";
import { FirestoreStore } from "../src/firestore-store.ts";
import { FirestoreStorage } from "../src/secrets.ts";
import type { MessageRow } from "../src/store.ts";

const emu = process.env.FIRESTORE_EMULATOR_HOST;
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: emu ? false : "no FIRESTORE_EMULATOR_HOST" }, fn);

const fresh = () => new Firestore({ projectId: `t${Date.now()}${Math.floor(Math.random() * 1e6)}`, ignoreUndefinedProperties: true });
const msg = (id: string, chat: string, at: number, text: string | null, sender = "uA"): MessageRow =>
  ({ id, chat_mid: chat, sender_mid: sender, created_at: at, content_type: "NONE", text, raw_json: "{}" });

t("state: read, merge-write, saveState keeps other keys", async () => {
  const st = new FirestoreStore(fresh());
  assert.equal(await st.getState("talk_revision"), null);
  await st.setState("talk_revision", "100");
  await st.saveState({ talk_global_rev: "7", backfill_pending: JSON.stringify(["a", "b"]) });
  assert.equal(await st.getState("talk_revision"), "100");
  assert.equal(await st.getState("talk_global_rev"), "7");
  const st2 = new FirestoreStore(st.fs); // fresh cache: really persisted
  assert.equal(await st2.getState("backfill_pending"), '["a","b"]');
  assert.equal((await st2.getStatus()).once.backfill_left, 2);
});

t("insertMessage dedups by id and keeps chat counters right even when inserted out of order", async () => {
  const st = new FirestoreStore(fresh());
  await st.ensureChat("c1", "GROUP");
  await st.ensureChat("c1", "GROUP"); // idempotent
  assert.equal(await st.insertMessage(msg("2", "c1", 2_000, "second")), true);
  assert.equal(await st.insertMessage(msg("1", "c1", 1_000, "first")), true);
  assert.equal(await st.insertMessage(msg("2", "c1", 2_000, "CHANGED")), false);
  const [c] = await st.listChats();
  assert.deepEqual([c.mid, c.message_count, c.last_message_at], ["c1", 2, 2_000]);
  assert.equal((await st.getMessages({ chatMid: "c1", limit: 10 }))[1].text, "second");
  assert.equal((await st.listDirectory()).reduce((a, c) => a + c.message_count, 0), 2);
});

t("chats and contacts: upsert keeps name on null, missingContacts, names joined into messages", async () => {
  const st = new FirestoreStore(fresh());
  await st.upsertChat("c1", "Family", "GROUP");
  await st.upsertChat("c1", null, "GROUP");
  assert.equal(await st.chatName("c1"), "Family");
  await st.upsertContact("uA", "Amy");
  assert.deepEqual(await st.missingContacts(["uA", "uB", "uB"]), ["uB"]);
  await st.insertMessage(msg("1", "c1", 1_000, "hello"));
  const [m] = await st.getMessages({ chatMid: "c1", limit: 5 });
  assert.deepEqual([m.sender_name, m.chat_name], ["Amy", "Family"]);
});

t("getMessages: range and limit keep the newest, oldest first", async () => {
  const st = new FirestoreStore(fresh());
  for (let i = 1; i <= 5; i++) await st.insertMessage(msg(String(i), "c1", i * 1_000, `m${i}`));
  await st.insertMessage(msg("9", "c2", 3_000, "other chat"));
  assert.deepEqual((await st.getMessages({ chatMid: "c1", limit: 2 })).map((m) => m.id), ["4", "5"]);
  assert.deepEqual((await st.getMessages({ chatMid: "c1", since: 2_000, until: 3_000, limit: 10 })).map((m) => m.id), ["2", "3"]);
});

t("search: in-memory over the newest N; says what it scanned; cap is reported", async () => {
  const fs = fresh();
  const st = new FirestoreStore(fs, 3);
  await st.insertMessage(msg("1", "c1", 1_000, "needle in the oldest"));
  for (let i = 2; i <= 5; i++) await st.insertMessage(msg(String(i), "c1", i * 1_000, `hay ${i}`));
  await st.insertMessage(msg("6", "c2", 6_000, "needle recent"));
  const capped = await st.searchMessages({ keyword: "NEEDLE", limit: 10 });
  assert.deepEqual(capped.rows.map((m) => m.id), ["6"]); // the oldest needle is beyond the 3-message scan
  assert.match(capped.scope, /newest 3 messages/);
  assert.match(capped.scope, /cap was reached/);
  const wide = new FirestoreStore(fs, 100);
  const all = await wide.searchMessages({ keyword: "needle", limit: 10 });
  assert.deepEqual(all.rows.map((m) => m.id), ["6", "1"]);
  assert.match(all.scope, /whole range was scanned/);
  const one = await wide.searchMessages({ keyword: "needle", chatMid: "c1", limit: 10 });
  assert.deepEqual(one.rows.map((m) => m.id), ["1"]);
  assert.deepEqual((await wide.searchMessages({ keyword: "needle", since: 2_000, limit: 10 })).rows.map((m) => m.id), ["6"]);
});

t("listChats: name filter and newest-first order", async () => {
  const st = new FirestoreStore(fresh());
  await st.upsertChat("c1", "Family", "GROUP");
  await st.upsertChat("c2", "Work chat", "GROUP");
  await st.insertMessage(msg("1", "c1", 1_000, "a"));
  await st.insertMessage(msg("2", "c2", 2_000, "b"));
  assert.deepEqual((await st.listChats()).map((c) => c.mid), ["c2", "c1"]);
  assert.deepEqual((await st.listChats("fam")).map((c) => c.mid), ["c1"]);
});

t("FirestoreStorage: token written through at once, reqseq only on flush, survives a reload", async () => {
  const fs = fresh();
  const a = await new FirestoreStorage(fs).load();
  await a.set("authToken", "tok");
  await a.set("reqseq", JSON.stringify({ talk: 5 }));
  const peek = await new FirestoreStorage(fs).load();
  assert.equal(await peek.get("authToken"), "tok");
  assert.equal(await peek.get("reqseq"), undefined); // buffered
  await a.flush();
  const b = await new FirestoreStorage(fs).load();
  assert.equal(await b.get("reqseq"), JSON.stringify({ talk: 5 }));
  await b.delete("authToken");
  assert.equal(await (await new FirestoreStorage(fs).load()).get("authToken"), undefined);
});

t("getStatus reports running / interrupted runs from state.running_since", async () => {
  const st = new FirestoreStore(fresh());
  await st.setState("running_since", new Date(Date.now() - 60_000).toISOString());
  assert.equal((await st.getStatus()).running, true);
  await st.setState("running_since", new Date(Date.now() - 10 * 60_000).toISOString());
  const s = await st.getStatus();
  assert.deepEqual([s.running, s.running_since, typeof s.stale_run_since], [false, null, "number"]);
  await st.setState("running_since", "");
  assert.equal((await st.getStatus()).stale_run_since, null);
});

t("FirestoreStorage: two instances changing different keys do not overwrite each other; deletes only touch their key", async () => {
  const fs = fresh();
  const seed = await new FirestoreStorage(fs).load();
  await seed.set("authToken", "old");
  await seed.set("e2eeKeys:1", "k1");
  const a = await new FirestoreStorage(fs).load(); // old process, started before the rotation
  const b = await new FirestoreStorage(fs).load(); // new process
  await b.set("authToken", "NEW"); // rotated token, written through
  await a.set("reqseq", JSON.stringify({ talk: 9 })); // buffered in the old process
  await a.flush(); // old process finishes: must not bring back "old"
  const check = await new FirestoreStorage(fs).load();
  assert.equal(await check.get("authToken"), "NEW");
  assert.equal(await check.get("reqseq"), JSON.stringify({ talk: 9 }));
  assert.equal(await check.get("e2eeKeys:1"), "k1");
  await b.delete("e2eeKeys:1");
  const after = await new FirestoreStorage(fs).load();
  assert.equal(await after.get("e2eeKeys:1"), undefined);
  assert.equal(await after.get("authToken"), "NEW");
});

t("FirestoreStorage: keys with dots, slashes, spaces and backticks stay literal; values keep their JSON type", async () => {
  const fs = fresh();
  const a = await new FirestoreStorage(fs).load();
  const keys = ["a.b", "x/y", "with space", "back`tick", "e2ee.keys/1 `x`"];
  for (const k of keys) await a.set(k, { k, n: 1, t: true } as never);
  await a.set("authToken", "tok");
  const b = await new FirestoreStorage(fs).load();
  for (const k of keys) assert.deepEqual(await b.get(k), { k, n: 1, t: true });
  await b.delete("a.b");
  const c = await new FirestoreStorage(fs).load();
  assert.equal(await c.get("a.b"), undefined);
  assert.deepEqual(await c.get("x/y"), { k: "x/y", n: 1, t: true });
  assert.equal(await c.get("authToken"), "tok");
});

t("FirestoreStorage: a legacy doc (kv = one JSON string) is converted on load and nothing is lost", async () => {
  const fs = fresh();
  await fs.collection("secrets").doc("line-storage").set({ kv: JSON.stringify({ authToken: "legacy", reqseq: "{\"talk\":1}" }), updated_at: 1 });
  const a = await new FirestoreStorage(fs).load();
  assert.equal(await a.get("authToken"), "legacy");
  const raw = (await fs.collection("secrets").doc("line-storage").get()).data()!;
  assert.equal(typeof raw.kv, "object"); // now a per-key map
  const b = await new FirestoreStorage(fs).load();
  assert.equal(await b.get("authToken"), "legacy");
  assert.equal(await b.get("reqseq"), "{\"talk\":1}");
});

t("allowlist support: directory keeps last activity of unstored chats; list/search honour `allow`; purge deletes more than 400 messages in batches and fixes counters", async () => {
  const st = new FirestoreStore(fresh());
  await st.upsertChat("c1", "Keep", "GROUP");
  await st.upsertChat("c2", "Drop", "GROUP");
  await st.ensureChat("c3", "USER"); // known only through activity
  for (let i = 0; i < 850; i++) await st.insertMessage(msg(`d${i}`, "c2", 1_000 + i, i % 2 ? "needle" : "hay")); // >2 batches of 400
  await st.insertMessage(msg("k1", "c1", 5_000, "needle keep"));
  await st.touchChats([{ mid: "c3", at: 9_000 }, { mid: "c3", at: 8_000 }]);
  await st.touchChats([{ mid: "c3", at: 7_000 }]); // never goes backwards
  const dir = Object.fromEntries((await st.listDirectory()).map((d) => [d.mid, d.last_activity_at]));
  assert.deepEqual(dir, { c1: 5_000, c2: 1_849, c3: 9_000 });
  assert.deepEqual((await st.listChats(undefined, (m) => m === "c1")).map((c) => c.mid), ["c1"]);
  assert.deepEqual(await st.listChats(undefined, () => false), []);
  const s = await st.searchMessages({ keyword: "needle", limit: 1000, readable: (m) => m === "c1" });
  assert.deepEqual(s.rows.map((r) => r.id), ["k1"]);
  assert.deepEqual(await st.countMessages(["c1", "c2"]), { c1: 1, c2: 850 });

  assert.deepEqual(await st.purgeChatMessages(["c2"]), { deleted: 850, finished: true });
  assert.deepEqual(await st.countMessages(["c1", "c2"]), { c1: 1, c2: 0 });
  const c2 = (await st.listChats(undefined, (m) => m === "c2"))[0];
  assert.deepEqual([c2.message_count, c2.last_message_at], [0, null]);
  assert.equal((await st.getMessages({ chatMid: "c1", limit: 10 })).length, 1); // other chats untouched
  assert.deepEqual(await st.purgeChatMessages(["c2"]), { deleted: 0, finished: true }); // nothing left
});
