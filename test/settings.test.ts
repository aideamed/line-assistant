import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAllowlist, writeAllowlist } from "../src/allowlist.ts";
import { getState, insertMessage, openWritable, upsertChat } from "../src/db.ts";
import { Firestore } from "@google-cloud/firestore";
import { FirestoreStore } from "../src/firestore-store.ts";
import { createApp } from "../src/server.ts";
import { SqliteStore } from "../src/store.ts";

const S = { syncSecret: "s".repeat(32), mcpToken: "t".repeat(32), mcpPathSecret: "p".repeat(40), loginSecret: "l".repeat(40) };
const db = openWritable(join(mkdtempSync(join(tmpdir(), "da-set-")), "t.db"));
const st = new SqliteStore(db);
const T = Date.UTC(2026, 11, 11, 0, 0);
upsertChat(db, "c1", "Family", "GROUP");
upsertChat(db, "c2", "Club </script><b>x</b>", "GROUP");
upsertChat(db, "uBOB", "Bob", "USER");
await st.ensureChat("cNEW", "GROUP"); // known only through activity
await st.touchChats([{ mid: "cNEW", at: T + 99_000 }]);
const add = (id: string, chat: string, n: number) => { for (let i = 0; i < n; i++) insertMessage(db, { id: `${id}${i}`, chat_mid: chat, sender_mid: "uA", created_at: T + i, content_type: "NONE", text: "hi", raw_json: "{}" }); };
add("a", "c1", 3); add("b", "c2", 5); add("c", "uBOB", 2);

let syncGate: (() => void) | undefined;
const server = createApp({
  store: st, secrets: S,
  runSync: async () => { if (syncGate) await new Promise<void>((r) => (syncGate = r)); return 0; },
  login: async () => ({ displayName: "x" }),
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { server.closeAllConnections(); server.close(); db.close(); });

const url = (path = "", secret = S.loginSecret) => `${base}/settings/${secret}${path}`;
const post = (path: string, body: unknown, h: Record<string, string> = {}, secret = S.loginSecret) =>
  fetch(url(path, secret), { method: "POST", headers: { "content-type": "application/json", origin: base, ...h }, body: JSON.stringify(body) });
const j = async (r: Response) => (await r.json()) as Record<string, any>;

test("page: wrong secret 404, right secret shows the Chinese page with every chat (stored or not) and escapes names", async () => {
  assert.equal((await fetch(url("", "x".repeat(40)))).status, 404);
  assert.equal((await fetch(`${base}/settings`)).status, 404);
  const r = await fetch(url());
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /設定 AI 可以讀哪些聊天室/);
  assert.match(html, /搜尋聊天室名稱/);
  assert.doesNotMatch(html, /Club <\/script>/, "chat names cannot break out of the data block");
  const data = JSON.parse(/<script type="application\/json" id="data">(.*?)<\/script>/s.exec(html)![1]);
  assert.deepEqual(data.chats.map((c: { mid: string }) => c.mid).sort(), ["c1", "c2", "cNEW", "uBOB"]);
  assert.equal(data.chats[0].mid, "cNEW", "newest activity first");
  assert.equal(data.chats[0].last, "2026-12-11 08:01");
  assert.deepEqual(data.allowed, []);
});

test("preview: counts of added / removed chats and stored messages that would be deleted (top 10 with names)", async () => {
  await writeAllowlist(st, ["c1", "uBOB"]);
  const r = await j(await post("/preview", { mode: "allow", mids: ["c2", "uBOB", "ghost"] })); // "ghost" is not a known chat: ignored
  assert.equal(r.add, 1); // c2
  assert.equal(r.remove, 1); // c1
  assert.equal(r.delete_messages, 3); // c1's 3 messages (cNEW has none stored)
  assert.deepEqual(r.top, [{ name: "Family", count: 3 }]);
  assert.match(r.token, /^[0-9a-f]{48}$/);
  assert.deepEqual(await readAllowlist(st), ["c1", "uBOB"], "preview changes nothing");
  assert.equal((await j(await post("/preview", { mode: "allow", mids: "nope" }))).error, "請求內容不正確");
});

test("save: writes the list, deletes the stored messages of other chats, queues the new chats for backfill; the token works once", async () => {
  const p = await j(await post("/preview", { mode: "allow", mids: ["c2", "uBOB"] }));
  assert.equal((await post("/save", { token: "wrong" })).status, 400);
  const r = await post("/save", { token: p.token });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, added: 1, removed: 1, deleted_messages: 3, purge_left: 0, mode: "allow", readable: 2 });
  assert.deepEqual((await readAllowlist(st)).sort(), ["c2", "uBOB"]);
  assert.deepEqual(await st.countMessages(["c1", "c2", "uBOB"]), { c1: 0, c2: 5, uBOB: 2 });
  assert.deepEqual(JSON.parse(getState(db, "backfill_pending")!), ["c2"]);
  assert.ok(Number(getState(db, "allowlist_saved_at")) > 0);
  const again = await post("/save", { token: p.token }); // double send
  assert.equal(again.status, 400);
  assert.match((await j(again)).error, /已使用過或已逾時/);
  assert.deepEqual(await st.countMessages(["c2"]), { c2: 5 });
});

test("save also removes legacy rows of chats that were never on the list", async () => {
  add("z", "cNEW", 4); // stored before the allowlist existed
  const p = await j(await post("/preview", { mode: "allow", mids: ["c2", "uBOB"] }));
  assert.equal(p.delete_messages, 4);
  assert.equal((await j(await post("/save", { token: p.token }))).deleted_messages, 4);
  assert.deepEqual(await st.countMessages(["cNEW"]), { cNEW: 0 });
});

test("POST guards: wrong secret 404; other origin, no origin or non-JSON body refused; GET on the API and POST on the page are 405", async () => {
  assert.equal((await post("/preview", { mode: "allow", mids: [] }, {}, "x".repeat(40))).status, 404);
  assert.equal((await post("/preview", { mode: "allow", mids: [] }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await post("/save", { token: "x" }, { origin: "https://evil.example" })).status, 403);
  const noOrigin = await fetch(url("/preview"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "allow", mids: [] }) });
  assert.equal(noOrigin.status, 403);
  const viaReferer = await fetch(url("/preview"), { method: "POST", headers: { "content-type": "application/json", referer: `${base}/settings/x` }, body: JSON.stringify({ mode: "allow", mids: [] }) });
  assert.equal(viaReferer.status, 200);
  const form = await fetch(url("/preview"), { method: "POST", headers: { "content-type": "text/plain", origin: base }, body: JSON.stringify({ mode: "allow", mids: [] }) });
  assert.equal(form.status, 403);
  assert.equal((await fetch(url("/preview"))).status, 405);
  assert.equal((await fetch(url(), { method: "POST", headers: { origin: base } })).status, 405);
  assert.equal((await fetch(url("/other"))).status, 404);
  assert.deepEqual((await readAllowlist(st)).sort(), ["c2", "uBOB"], "nothing changed by the refused requests");
});

test("save is refused while a sync is running (the token stays valid)", async () => {
  const p = await j(await post("/preview", { mode: "allow", mids: ["c2"] }));
  syncGate = () => {};
  const sync = fetch(`${base}/tasks/sync`, { method: "POST", headers: { "x-sync-secret": S.syncSecret } });
  await new Promise((r) => setTimeout(r, 60));
  const busy = await post("/save", { token: p.token });
  assert.equal(busy.status, 409);
  assert.match((await j(busy)).error, /請 1 分鐘後再按/);
  syncGate(); syncGate = undefined;
  assert.equal((await sync).status, 200);
  assert.equal((await post("/save", { token: p.token })).status, 200);
  assert.deepEqual(await readAllowlist(st), ["c2"]);
});

test("the page script is valid JavaScript", async () => {
  const html = await (await fetch(url())).text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new Function(scripts[0]));
});

test("Firestore (emulator): saving deletes more than 400 stored messages in batches", { skip: process.env.FIRESTORE_EMULATOR_HOST ? false : "no FIRESTORE_EMULATOR_HOST" }, async () => {
  const fst = new FirestoreStore(new Firestore({ projectId: `s${Date.now()}`, ignoreUndefinedProperties: true }));
  await fst.upsertChat("big", "Big group", "GROUP");
  await fst.upsertChat("keep", "Keep", "GROUP");
  for (let i = 0; i < 850; i++) await fst.insertMessage({ id: `m${i}`, chat_mid: "big", sender_mid: "uA", created_at: T + i, content_type: "NONE", text: "x", raw_json: "{}" });
  await fst.insertMessage({ id: "k1", chat_mid: "keep", sender_mid: "uA", created_at: T, content_type: "NONE", text: "y", raw_json: "{}" });
  await writeAllowlist(fst, ["big", "keep"]);
  const app = createApp({ store: fst, secrets: S, runSync: async () => 0, login: async () => ({ displayName: "x" }) });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const b = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const h = { "content-type": "application/json", origin: b };
  const countAll = fst.countMessages.bind(fst);
  fst.countMessages = async () => { throw new Error("preview/save must read the chat counters, not run a count query per chat"); };
  try {
    const p = (await (await fetch(`${b}/settings/${S.loginSecret}/preview`, { method: "POST", headers: h, body: JSON.stringify({ mode: "allow", mids: ["keep"] }) })).json()) as Record<string, any>;
    assert.deepEqual([p.add, p.remove, p.delete_messages, p.top], [0, 1, 850, [{ name: "Big group", count: 850 }]]);
    const r = (await (await fetch(`${b}/settings/${S.loginSecret}/save`, { method: "POST", headers: h, body: JSON.stringify({ token: p.token }) })).json()) as Record<string, any>;
    assert.equal(r.deleted_messages, 850);
    fst.countMessages = countAll;
    assert.deepEqual(await fst.countMessages(["big", "keep"]), { big: 0, keep: 1 });
    assert.deepEqual(await readAllowlist(fst), ["keep"]);
    assert.equal((await fst.listChats(undefined, (m) => m === "big"))[0].message_count, 0);
    assert.equal(await fst.getState("last_message_at"), String(T), "recomputed from the one chat that stays readable");
  } finally { app.closeAllConnections(); app.close(); }
});

test("deploy.sh prints the settings URL (screen + info file) and the tutorial has the 5th step", () => {
  const deploy = readFileSync(new URL("../deploy.sh", import.meta.url), "utf-8");
  assert.equal(deploy.match(/\$\{URL\}\/settings\/\$\{LOGIN_SECRET\}/g)?.length, 2);
  assert.match(deploy, /設定 AI 可以讀哪些聊天室（白名單或黑名單）/);
  assert.match(deploy, /第一次一定要設定，否則 AI 讀不到任何聊天室/);
  const tutorial = readFileSync(new URL("../tutorial.md", import.meta.url), "utf-8");
  assert.match(tutorial, /## 第 5 步：打開設定頁，決定 AI 可以讀哪些聊天室（白名單或黑名單）/);
});

test("a preview is only valid against the list it was made for: if the list changed in between, save answers 409 and writes nothing", async () => {
  await writeAllowlist(st, ["c2", "uBOB"]);
  const p = await j(await post("/preview", { mode: "allow", mids: ["c2"] }));
  const other = await j(await post("/preview", { mode: "allow", mids: ["uBOB"] }));
  assert.equal((await post("/save", { token: other.token })).status, 200); // "another browser" saves first
  const r = await post("/save", { token: p.token });
  assert.equal(r.status, 409);
  assert.equal((await j(r)).error, "設定已在別處變更，請重新按「儲存」。");
  assert.deepEqual(await readAllowlist(st), ["uBOB"], "the stale confirmation changed nothing");
  assert.equal((await post("/save", { token: p.token })).status, 400, "and it is used up");
  const fresh = await j(await post("/preview", { mode: "allow", mids: ["c2"] }));
  assert.equal((await post("/save", { token: fresh.token })).status, 200, "a new preview works");
});

test("more than 50 open previews: only the oldest are dropped, newer confirmations stay valid", async () => {
  const toks: string[] = [];
  for (let i = 0; i < 55; i++) toks.push((await j(await post("/preview", { mode: "allow", mids: ["c2"] }))).token);
  assert.equal((await post("/save", { token: toks[0] })).status, 400, "oldest was evicted");
  assert.equal((await post("/save", { token: toks[4] })).status, 400, "5 oldest were evicted (cap 50)");
  assert.equal((await post("/save", { token: toks[5] })).status, 200, "the 50 newest are still usable");
  assert.equal((await post("/save", { token: toks[54] })).status, 409 /* the save above bumped the list version */);
});

test("save recomputes state.last_message_at over the readable chats only", async () => {
  const mk = (id: string, chat: string, at: number) => insertMessage(db, { id, chat_mid: chat, sender_mid: "u", created_at: at, content_type: "NONE", text: "x", raw_json: "{}" });
  upsertChat(db, "lm1", "LM one", "GROUP"); upsertChat(db, "lm2", "LM two", "GROUP");
  mk("lm-a", "lm1", 5_000); mk("lm-b", "lm2", 9_000_000_000_000);
  db.prepare("INSERT INTO sync_state (key, value) VALUES ('last_message_at', '9000000000000') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
  await writeAllowlist(st, ["lm1", "lm2"]);
  const keepOne = await j(await post("/preview", { mode: "allow", mids: ["lm1"] }));
  assert.equal((await post("/save", { token: keepOne.token })).status, 200);
  assert.equal(getState(db, "last_message_at"), "5000", "the newest message was in a chat that is now unreadable");
  const none = await j(await post("/preview", { mode: "allow", mids: [] }));
  assert.equal((await post("/save", { token: none.token })).status, 200);
  assert.equal(getState(db, "last_message_at"), "", "no readable chat with messages");
});
