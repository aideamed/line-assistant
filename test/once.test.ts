import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@evex-dev/linejs-types";
import { getState, insertMessage, openWritable, setState } from "../src/db.ts";
import { messageToRow } from "../src/convert.ts";
import { SqliteStore } from "../src/store.ts";
import { LastMessageTracker, syncOnce, type OnceDeps, type SyncOp, type SyncRes } from "../src/once.ts";

const newDb = () => openWritable(join(mkdtempSync(join(tmpdir(), "da-once-")), "t.db"));
const msgOp = (rev: number, id: string, type = "RECEIVE_MESSAGE"): SyncOp => ({
  type, revision: rev,
  message: { id, from: "uBOB", to: "uSELF", toType: "USER", createdTime: 1_000 + rev, text: `m${id}`, contentType: "NONE", contentMetadata: {}, chunks: [] } as unknown as Message,
});
const page = (ops: SyncOp[], extra: Partial<SyncRes> = {}, rev?: { g?: number; i?: number }): SyncRes => ({
  operationResponse: { operations: ops, hasMoreOps: false, globalEvents: { lastRevision: rev?.g ?? 0 }, individualEvents: { lastRevision: rev?.i ?? 0 } },
  ...extra,
});

/** Fake LINE: scripted sync pages, real DB writes through the real converter. */
function fake(db: ReturnType<typeof newDb>, pages: (SyncRes | Error)[], o: { clock?: () => number; storeFails?: string } = {}) {
  const calls: { revision: unknown; globalRev: unknown; individualRev: unknown }[] = [];
  const events: string[] = [];
  const stateAtStore: (string | null)[] = [];
  const deps: OnceDeps = {
    async sync(a) {
      calls.push({ revision: a.revision, globalRev: a.globalRev, individualRev: a.individualRev });
      const p = pages.shift() ?? page([]);
      if (p instanceof Error) throw p;
      return p;
    },
    async storeMessage(raw) {
      if (raw.id === o.storeFails) throw new Error("disk full");
      stateAtStore.push(getState(db, "talk_revision")); // progress must not be saved yet
      events.push(`store:${raw.id}`);
      const { row, decryptFailed } = await messageToRow(raw, "uSELF", async (m) => m);
      return { isNew: insertMessage(db, row), decryptFailed, chatMid: row.chat_mid };
    },
    async onChatEvent(mid) { events.push(`chat:${mid}`); },
    async listChats() { events.push("listChats"); return ["uBOB", "cGRP"]; },
    async backfillChat(mid) { events.push(`backfill:${mid}`); return { added: 0 }; },
    async fillNames(mids) { events.push(`names:${mids.join(",")}`); },
    now: o.clock ?? Date.now,
    log: () => {},
  };
  return { deps, calls, events, stateAtStore };
}

test("revision advances batch by batch; data is stored before progress; next run starts from the saved cursor", async () => {
  const db = newDb();
  setState(db, "talk_revision", "100"); setState(db, "talk_global_rev", "7"); setState(db, "talk_individual_rev", "3");
  const f = fake(db, [
    page([msgOp(101, "a"), msgOp(102, "b", "SEND_MESSAGE")], {}, { g: 8, i: 4 }),
    page([msgOp(105, "c"), { type: "NOTIFIED_UPDATE_CHAT", revision: 106, param1: "cGRP" }]),
    page([]), // nothing new -> stop
  ]);
  const r = await syncOnce(new SqliteStore(db), f.deps);
  assert.deepEqual(f.calls, [
    { revision: 100n, globalRev: 7n, individualRev: 3n },
    { revision: 102n, globalRev: 8n, individualRev: 4n },
    { revision: 106n, globalRev: 8n, individualRev: 4n },
  ]);
  assert.deepEqual(f.stateAtStore, ["100", "100", "102"]); // cursor still old while rows are being written
  assert.equal(getState(db, "talk_revision"), "106");
  assert.deepEqual([r.opsCount, r.newMessages, r.gap, r.firstRun], [4, 3, false, false]);
  assert.ok(f.events.includes("chat:cGRP"));
  assert.deepEqual(f.events.at(-1), "names:uBOB");
  assert.equal(getState(db, "last_run_gap"), "0");
  assert.equal(getState(db, "ops_count"), "4");
  assert.equal(getState(db, "new_messages"), "3");
  assert.ok(Number(getState(db, "last_run_at")) > 0);
  assert.ok(getState(db, "heartbeat"));

  // second run resumes from 106 and re-delivered messages are deduped
  const f2 = fake(db, [page([msgOp(106, "c")])]);
  const r2 = await syncOnce(new SqliteStore(db), f2.deps);
  assert.equal(f2.calls[0].revision, 106n);
  assert.equal(r2.newMessages, 0);
  assert.equal((db.prepare("SELECT count(*) n FROM messages").get() as { n: number }).n, 3);
});

test("a failure mid-batch keeps the old cursor; the retry re-fetches and loses nothing", async () => {
  const db = newDb();
  setState(db, "talk_revision", "10");
  const batch = () => page([msgOp(11, "x"), msgOp(12, "y")]);
  const f = fake(db, [batch()], { storeFails: "y" });
  await assert.rejects(syncOnce(new SqliteStore(db), f.deps), /disk full/);
  assert.equal(getState(db, "talk_revision"), "10");
  assert.equal((db.prepare("SELECT count(*) n FROM messages").get() as { n: number }).n, 1); // x was written, y not
  const f2 = fake(db, [batch()]);
  await syncOnce(new SqliteStore(db), f2.deps);
  assert.equal(f2.calls[0].revision, 10n);
  assert.equal(getState(db, "talk_revision"), "12");
  assert.equal((db.prepare("SELECT count(*) n FROM messages").get() as { n: number }).n, 2);
});

test("first run: server answers with fullSyncResponse -> start there, backfill all chats, not counted as a gap", async () => {
  const db = newDb();
  const f = fake(db, [page([], { fullSyncResponse: { nextRevision: 5000 } }, { g: 9, i: 2 }), page([msgOp(5001, "n")])]);
  const r = await syncOnce(new SqliteStore(db), f.deps);
  assert.equal(r.firstRun, true);
  assert.equal(r.gap, false);
  assert.equal(getState(db, "last_gap_at"), null);
  assert.deepEqual(f.calls.map((c) => c.revision), [0n, 5000n, 5001n]);
  assert.equal(getState(db, "talk_revision"), "5001");
  assert.deepEqual(f.events.filter((e) => e.startsWith("backfill") || e === "listChats"), ["listChats", "backfill:uBOB", "backfill:cGRP"]);
  assert.equal(r.backfilled, 2);
  assert.equal(getState(db, "backfill_pending"), "[]");
});

test("fullSyncResponse on a later run = gap: last_gap_at set, every chat backfilled, flag exposed", async () => {
  const db = newDb();
  setState(db, "talk_revision", "100");
  const f = fake(db, [page([], { fullSyncResponse: { nextRevision: 9000 } })]);
  const r = await syncOnce(new SqliteStore(db), f.deps);
  assert.equal(r.gap, true);
  assert.ok(Number(getState(db, "last_gap_at")) > 0);
  assert.equal(getState(db, "last_run_gap"), "1");
  assert.equal(getState(db, "talk_revision"), "9000");
  assert.deepEqual(f.events.filter((e) => e.startsWith("backfill")), ["backfill:uBOB", "backfill:cGRP"]);
});

test("50s budget: stops polling when time is up and keeps the unfinished backfill queue for the next run", async () => {
  const db = newDb();
  setState(db, "talk_revision", "1");
  let t = 1_000_000;
  const f = fake(db, Array.from({ length: 10 }, (_, i) => page([msgOp(2 + i, `m${i}`)])), { clock: () => t });
  const base = f.deps.sync;
  f.deps.sync = async (a) => { t += 20_000; return base(a); }; // every poll "takes" 20s
  const r = await syncOnce(new SqliteStore(db), f.deps, { startedAt: 1_000_000, budgetMs: 50_000, backfillConcurrency: 1 });
  assert.equal(r.truncated, true);
  assert.equal(f.calls.length, 3); // 0s, 20s, 40s polled; at 60s the budget is gone
  assert.equal(getState(db, "talk_revision"), "4"); // progress up to what was stored

  // backfill queue is resumable: budget runs out mid-queue
  const db2 = newDb();
  setState(db2, "backfill_pending", JSON.stringify(["c1", "c2", "c3"]));
  setState(db2, "talk_revision", "1");
  let t2 = 0;
  const f2 = fake(db2, [page([])], { clock: () => t2 });
  f2.deps.backfillChat = async (mid) => { t2 += 20_000; f2.events.push(`backfill:${mid}`); return { added: 1 }; };
  const r2 = await syncOnce(new SqliteStore(db2), f2.deps, { startedAt: 0, budgetMs: 50_000, backfillConcurrency: 1 });
  assert.deepEqual(f2.events.filter((e) => e.startsWith("backfill")), ["backfill:c1", "backfill:c2", "backfill:c3"].slice(0, 3));
  assert.equal(r2.backfillLeft, 0);
  const db3 = newDb();
  setState(db3, "backfill_pending", JSON.stringify(["c1", "c2", "c3", "c4", "c5"]));
  setState(db3, "talk_revision", "1");
  let t3 = 0;
  const f3 = fake(db3, [page([])], { clock: () => t3 });
  f3.deps.backfillChat = async () => { t3 += 20_000; return { added: 0 }; };
  const r3 = await syncOnce(new SqliteStore(db3), f3.deps, { startedAt: 0, budgetMs: 50_000, backfillConcurrency: 1 });
  assert.equal(r3.backfilled, 3);
  assert.equal(r3.backfillLeft, 2);
  assert.equal(getState(db3, "backfill_pending"), '["c4","c5"]');
});

test("with a saved cursor a poll timeout means nothing new; with no cursor it is an error", async () => {
  const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
  const db = newDb();
  setState(db, "talk_revision", "1");
  const r = await syncOnce(new SqliteStore(db), fake(db, [page([msgOp(2, "a")]), timeout]).deps);
  assert.equal(r.newMessages, 1);
  assert.equal(getState(db, "talk_revision"), "2");
  const db2 = newDb();
  setState(db2, "talk_revision", "1");
  const r2 = await syncOnce(new SqliteStore(db2), fake(db2, [timeout]).deps);
  assert.equal(r2.newMessages, 0);
  assert.equal(getState(db2, "talk_revision"), "1");
  const db3 = newDb();
  await assert.rejects(syncOnce(new SqliteStore(db3), fake(db3, [timeout]).deps), /timed out/);
});

test("running_since is set while a run is in progress and cleared on success and on error; sync_status reports it", async () => {
  const db = newDb();
  const st = new SqliteStore(db);
  setState(db, "talk_revision", "1");
  const f = fake(db, [page([msgOp(2, "a")])]);
  const seen: { running: boolean; since: number | null }[] = [];
  const inner = f.deps.sync;
  f.deps.sync = async (a) => { const s = await st.getStatus(); seen.push({ running: s.running, since: s.running_since }); return inner(a); };
  await syncOnce(st, f.deps);
  assert.equal(seen[0].running, true);
  assert.ok(seen[0].since! > 0);
  assert.equal(getState(db, "running_since"), "");
  assert.equal((await st.getStatus()).running, false);

  const f2 = fake(db, [new Error("boom")]);
  await assert.rejects(syncOnce(st, f2.deps), /boom/);
  assert.equal(getState(db, "running_since"), "");
  assert.equal((await st.getStatus()).running, false);
});

test("running_since older than 6 minutes is reported as an interrupted run (running:false + stale_run_since)", async () => {
  const db = newDb();
  const st = new SqliteStore(db);
  const now = Date.now();
  setState(db, "running_since", new Date(now - 5 * 60_000).toISOString());
  let s = await st.getStatus();
  assert.deepEqual([s.running, s.stale_run_since], [true, null]);
  setState(db, "running_since", new Date(now - 7 * 60_000).toISOString());
  s = await st.getStatus();
  assert.equal(s.running, false);
  assert.equal(s.running_since, null);
  assert.equal(s.stale_run_since, Date.parse(getState(db, "running_since")!));
});

test("each saved backfill batch also refreshes the heartbeat", async () => {
  const db = newDb();
  setState(db, "talk_revision", "1");
  setState(db, "backfill_pending", JSON.stringify(["c1", "c2"]));
  let t = 5_000_000;
  const f = fake(db, [page([])], { clock: () => t });
  f.deps.backfillChat = async () => { t += 1_000; return { added: 0 }; };
  const beats: (string | null)[] = [];
  const save = SqliteStore.prototype.saveState;
  const st = new SqliteStore(db);
  st.saveState = async function (kv) { if ("backfill_pending" in kv) beats.push(kv.heartbeat ?? null); return save.call(this, kv); };
  await syncOnce(st, f.deps, { startedAt: t, backfillConcurrency: 1 });
  assert.equal(beats.length, 2);
  assert.ok(beats.every((b) => b !== null && Number(b) >= 5_000_000));
});

test("last_message_at: one read, tracked in memory, written with the batch saves (not once per message) and never goes backwards", async () => {
  const db = newDb();
  setState(db, "last_message_at", "5000");
  const inner = new SqliteStore(db);
  let reads = 0, writes = 0;
  const st = new Proxy(inner, {
    get(t, k) {
      if (k === "getState") return (key: string) => { if (key === "last_message_at") reads++; return t.getState(key); };
      if (k === "setState") return (key: string, v: string) => { if (key === "last_message_at") writes++; return t.setState(key, v); };
      if (k === "saveState") return (kv: Record<string, string>) => { if ("last_message_at" in kv) writes++; return t.saveState(kv); };
      const v = (t as never)[k as never] as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  }) as SqliteStore;
  const tracker = new LastMessageTracker(st);
  const f = fake(db, [page([msgOp(1, "a"), msgOp(2, "b"), msgOp(3, "c")]), page([])]);
  setState(db, "talk_revision", "0");
  const store = f.deps.storeMessage;
  f.deps.storeMessage = async (raw) => { const r = await store(raw); if (r.isNew) await tracker.note(Number((raw as { createdTime: number }).createdTime)); return r; };
  f.deps.extraState = () => tracker.take();
  await syncOnce(st, f.deps);
  assert.equal(reads, 1, "state read once, not per message");
  assert.equal(writes, 0, "messages older than what is stored: no write at all");
  assert.equal(getState(db, "last_message_at"), "5000");

  // newer message than stored: written once at the end of the batch
  const f2 = fake(db, [page([{ ...msgOp(10, "z"), message: { ...msgOp(10, "z").message!, createdTime: 9_000 } as never }, msgOp(11, "y")]), page([])]);
  const store2 = f2.deps.storeMessage;
  f2.deps.storeMessage = async (raw) => { const r = await store2(raw); if (r.isNew) await tracker.note(Number((raw as { createdTime: number }).createdTime)); return r; };
  f2.deps.extraState = () => tracker.take();
  await syncOnce(st, f2.deps);
  assert.equal(getState(db, "last_message_at"), "9000");
  assert.equal(writes, 1, "two newer messages -> one write");
  assert.equal(reads, 1, "still one read for the whole process");
});
