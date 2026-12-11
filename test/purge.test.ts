import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Firestore } from "@google-cloud/firestore";
import { readAllowlist, writeAllowlist } from "../src/allowlist.ts";
import { getState, insertMessage, openWritable, upsertChat } from "../src/db.ts";
import { FirestoreStore } from "../src/firestore-store.ts";
import { continuePurge } from "../src/purge.ts";
import { createApp } from "../src/server.ts";
import { SqliteStore } from "../src/store.ts";
import { runOnce, type Runtime } from "../src/sync.ts";

const S = { syncSecret: "s".repeat(32), mcpToken: "t".repeat(32), mcpPathSecret: "p".repeat(40), loginSecret: "l".repeat(40) };
const mk = () => {
  const db = openWritable(join(mkdtempSync(join(tmpdir(), "da-pg-")), "t.db"));
  for (const c of ["keep", "a", "b", "c"]) upsertChat(db, c, c.toUpperCase(), "GROUP");
  let n = 0;
  for (const [c, k] of [["keep", 2], ["a", 3], ["b", 4], ["c", 5]] as const) for (let i = 0; i < k; i++) insertMessage(db, { id: `${c}${n++}`, chat_mid: c, sender_mid: "u", created_at: 1000 + n, content_type: "NONE", text: "x", raw_json: "{}" });
  return { db, st: new SqliteStore(db) };
};
/** a store whose purge can be made to fail for one chat */
const flaky = (st: SqliteStore, failOn: { mid?: string }) => new Proxy(st, {
  get: (t, k) => k === "purgeChatMessages"
    ? async (mids: string[], dl?: number) => { if (failOn.mid && mids.includes(failOn.mid)) throw new Error("firestore unavailable"); return t.purgeChatMessages(mids, dl); }
    : (() => { const v = (t as never)[k as never] as unknown; return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v; })(),
}) as SqliteStore;

test("continuePurge: chat by chat, purge_pending rewritten after each; a failure keeps the rest; a chat ticked again is dropped, not deleted", async () => {
  const { db, st } = mk();
  await writeAllowlist(st, ["keep"]);
  await st.setState("purge_pending", JSON.stringify(["a", "b", "c"]));
  const fail = { mid: "b" };
  await assert.rejects(continuePurge(flaky(st, fail), { deadline: Date.now() + 60_000 }), /unavailable/);
  assert.deepEqual(JSON.parse(getState(db, "purge_pending")!), ["b", "c"], "a is done and removed, b failed, c untouched");
  assert.deepEqual(await st.countMessages(["a", "b", "c"]), { a: 0, b: 4, c: 5 });
  await writeAllowlist(st, ["keep", "c"]); // c is ticked again before the retry
  const r = await continuePurge(st, { deadline: Date.now() + 60_000 });
  assert.deepEqual(r, { deleted: 4, left: 0 });
  assert.deepEqual(await st.countMessages(["a", "b", "c"]), { a: 0, b: 0, c: 5 }, "c survives");
  assert.equal(getState(db, "purge_pending"), "[]");
  assert.deepEqual(await continuePurge(st, { deadline: Date.now() + 1000 }), { deleted: 0, left: 0 });
});

test("continuePurge: no time left -> nothing is started and everything stays pending", async () => {
  const { db, st } = mk();
  await writeAllowlist(st, ["keep"]);
  await st.setState("purge_pending", JSON.stringify(["a", "b"]));
  assert.deepEqual(await continuePurge(st, { deadline: Date.now() - 1 }), { deleted: 0, left: 2 });
  assert.deepEqual(JSON.parse(getState(db, "purge_pending")!), ["a", "b"]);
});

test("save: list + backfill queue + purge_pending are written first; a failing purge still answers 200 with purge_left; the next save finishes it", async () => {
  const { db, st } = mk();
  await writeAllowlist(st, ["keep", "a"]);
  await st.setState("backfill_pending", JSON.stringify(["a", "b"])); // b is not wanted: leaves the queue
  const fail: { mid?: string } = { mid: "b" };
  const app = createApp({ store: flaky(st, fail), secrets: S, runSync: async () => 0, login: async () => ({ displayName: "x" }) });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown) => (await (await fetch(`${base}/settings/${S.loginSecret}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body) })).json()) as Record<string, any>;
  try {
    const p = await post("/preview", { mode: "allow", mids: ["keep", "c"] });
    assert.deepEqual([p.add, p.remove, p.delete_messages], [1, 1, 7]); // a (3) + b (4)
    const r = await post("/save", { token: p.token });
    assert.deepEqual([r.ok, r.deleted_messages, r.purge_left], [true, 0, 2]);
    assert.deepEqual(await readAllowlist(st), ["keep", "c"], "the list is saved");
    assert.deepEqual(JSON.parse(getState(db, "backfill_pending")!), ["c"], "queue: new chat in, removed chats out");
    assert.deepEqual(JSON.parse(getState(db, "purge_pending")!), ["b", "a"]);
    assert.deepEqual(await st.countMessages(["a", "b"]), { a: 3, b: 4 }, "still stored, but unreadable through MCP");

    fail.mid = undefined; // the outage is over: the next save continues the purge
    const p2 = await post("/preview", { mode: "allow", mids: ["keep", "c"] });
    const r2 = await post("/save", { token: p2.token });
    assert.deepEqual([r2.deleted_messages, r2.purge_left], [7, 0]);
    assert.deepEqual(await st.countMessages(["a", "b", "c", "keep"]), { a: 0, b: 0, c: 5, keep: 2 });
    assert.equal(getState(db, "purge_pending"), "[]");
  } finally { app.closeAllConnections(); app.close(); }
});

test("a sync run starts by finishing an interrupted purge (before any LINE access)", async () => {
  const { db, st } = mk();
  await writeAllowlist(st, ["keep"]);
  await st.setState("purge_pending", JSON.stringify(["a", "b"]));
  const rt = { store: st, secrets: { storage: {}, token: async () => null, flush: async () => {} } } as unknown as Runtime;
  const code = await runOnce(rt); // no saved token -> exits 3 right after the purge step
  assert.equal(code, 3);
  assert.deepEqual(await st.countMessages(["a", "b", "c"]), { a: 0, b: 0, c: 5 });
  assert.equal(getState(db, "purge_pending"), "[]");
});

test("Firestore (emulator): a purge cut off by its deadline keeps the counters right and the next call finishes it", { skip: process.env.FIRESTORE_EMULATOR_HOST ? false : "no FIRESTORE_EMULATOR_HOST" }, async () => {
  const fst = new FirestoreStore(new Firestore({ projectId: `p${Date.now()}`, ignoreUndefinedProperties: true }));
  await fst.upsertChat("big", "Big", "GROUP");
  for (let i = 0; i < 850; i++) await fst.insertMessage({ id: `m${i}`, chat_mid: "big", sender_mid: "u", created_at: 1000 + i, content_type: "NONE", text: "x", raw_json: "{}" });
  const first = await fst.purgeChatMessages(["big"], Date.now() - 1); // deadline already over: exactly one batch
  assert.deepEqual(first, { deleted: 400, finished: false });
  assert.equal((await fst.listDirectory()).find((c) => c.mid === "big")!.message_count, 450, "counter follows each batch");
  assert.deepEqual(await fst.countMessages(["big"]), { big: 450 });
  await fst.setState("purge_pending", JSON.stringify(["big"]));
  const r = await continuePurge(fst, { deadline: Date.now() + 60_000 });
  assert.deepEqual(r, { deleted: 450, left: 0 });
  assert.deepEqual([(await fst.listDirectory())[0].message_count, await fst.getState("purge_pending")], [0, "[]"]);
});
