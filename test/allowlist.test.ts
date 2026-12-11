import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@evex-dev/linejs-types";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ChatGate, NO_ALLOWLIST_HINT, readAllowlist, writeAllowlist } from "../src/allowlist.ts";
import { getState, insertMessage, openWritable, setState, upsertChat, upsertContact } from "../src/db.ts";
import { createHttpServer } from "../src/mcp.ts";
import { syncOnce, type OnceDeps } from "../src/once.ts";
import { SqliteStore } from "../src/store.ts";
import { newCtx, storeMessage } from "../src/sync.ts";

const db = openWritable(join(mkdtempSync(join(tmpdir(), "da-al-")), "t.db"));
const st = new SqliteStore(db);
const T = Date.UTC(2026, 11, 11);
upsertChat(db, "c1", "Family", "GROUP");
upsertChat(db, "c2", "Secret club", "GROUP");
upsertContact(db, "uA", "Amy");
// legacy data: c2 still has stored messages from before the allowlist existed
for (const [id, chat, text] of [["1", "c1", "dinner at 7"], ["2", "c2", "dinner is secret"], ["3", "c2", "other"]] as const) {
  insertMessage(db, { id, chat_mid: chat, sender_mid: "uA", created_at: T + Number(id) * 1000, content_type: "NONE", text, raw_json: "{}" });
}

const server = createHttpServer({ store: () => st, token: "s3cret" });
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { server.closeAllConnections(); server.close(); db.close(); });

async function ask(name: string, args: Record<string, unknown>) {
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: "Bearer s3cret" } } }));
  try {
    const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: Boolean(r.isError), text: r.content[0].text };
  } finally { await c.close(); }
}

test("empty or missing allowlist: all three tools answer with the hint (no URL) and return nothing", async () => {
  assert.deepEqual(await readAllowlist(st), []);
  for (const [name, args] of [["list_chats", {}], ["get_messages", { chat_mid: "c1" }], ["search_messages", { keyword: "dinner" }]] as const) {
    const r = await ask(name, args);
    assert.equal(r.text, NO_ALLOWLIST_HINT, name);
    assert.doesNotMatch(r.text, /https?:|\/settings/);
  }
  setState(db, "allowlist", "not json"); // unreadable = empty
  assert.equal((await ask("list_chats", {})).text, NO_ALLOWLIST_HINT);
});

test("allowlist [c1]: list_chats / get_messages / search_messages only see c1, even though c2 still has stored rows", async () => {
  await writeAllowlist(st, ["c1"]);
  assert.deepEqual(JSON.parse((await ask("list_chats", {})).text).map((c: { mid: string }) => c.mid), ["c1"]);
  assert.deepEqual(JSON.parse((await ask("list_chats", { query: "secret" })).text), []);
  assert.equal(JSON.parse((await ask("get_messages", { chat_mid: "c1" })).text).length, 1);
  const denied = await ask("get_messages", { chat_mid: "c2" });
  assert.deepEqual([denied.isError, denied.text], [true, "chat not found or not readable"]);
  const missing = await ask("get_messages", { chat_mid: "nope" });
  assert.equal(missing.text, denied.text, "an unknown chat and a not-allowed chat look the same");
  const found = JSON.parse((await ask("search_messages", { keyword: "dinner" })).text);
  assert.deepEqual(found.results.map((m: { id: string }) => m.id), ["1"]); // c2's "dinner is secret" is not returned
  assert.equal((await ask("search_messages", { keyword: "dinner", chat_mid: "c2" })).isError, true);
  assert.equal(JSON.parse((await ask("sync_status", {})).text).allowed_chats, 1);
  assert.equal(JSON.parse((await ask("sync_status", {})).text).purge_pending, 0);
  const status = JSON.parse((await ask("sync_status", {})).text);
  assert.deepEqual(status.counts, { chats: 1, messages: 1 }, "c2 still has 2 stored rows, which the count does not include; no contacts count");
  setState(db, "purge_pending", JSON.stringify(["x", "y"]));
  assert.equal(JSON.parse((await ask("sync_status", {})).text).purge_pending, 2, "sync_status shows how many chats are still being purged");
  setState(db, "purge_pending", "[]");
});

test("the MCP server has no tool that can change the allowlist", async () => {
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: "Bearer s3cret" } } }));
  const names = (await c.listTools()).tools.map((t) => t.name).sort();
  await c.close();
  assert.deepEqual(names, ["get_messages", "list_chats", "search_messages", "sync_status"]);
});

// ---- sync layer: the real storeMessage with a fake LINE client ----
const raw = (id: string, from: string, at: number): Message =>
  ({ id, from, to: "uSELF", toType: "USER", createdTime: at, text: `hello ${id}`, contentType: "NONE", contentMetadata: { e2eeVersion: "2" }, chunks: [] } as unknown as Message);

test("sync layer: a chat that is not on the list is neither decrypted nor stored, but its row and last activity are kept; allowed chats are stored", async () => {
  await writeAllowlist(st, ["uBOB"]);
  let decrypts = 0;
  const base = { profile: { mid: "uSELF" }, e2ee: { decryptE2EEMessage: async (m: Message) => { decrypts++; return m; } } };
  const ctx = newCtx(st, base as never);
  const a = await storeMessage(ctx, raw("m1", "uBOB", T + 5_000));
  const b = await storeMessage(ctx, raw("m2", "uCAROL", T + 9_000));
  const c = await storeMessage(ctx, raw("m3", "uCAROL", T + 7_000));
  assert.deepEqual([a.isNew, a.skipped, b.isNew, b.skipped, c.skipped], [true, false, false, true, true]);
  assert.equal(decrypts, 1, "only the allowed chat's message was decrypted");
  assert.deepEqual(Object.values(await st.countMessages(["uBOB", "uCAROL"])), [1, 0]);
  await ctx.gate.flush();
  const dir = Object.fromEntries((await st.listDirectory()).map((d) => [d.mid, d.last_activity_at]));
  assert.equal(dir.uCAROL, T + 9_000, "newest op time, content not stored");
  assert.equal(dir.uBOB, T + 5_000);
  assert.equal(((await st.listChats(undefined, (m) => m === "uCAROL")).length), 1); // the row exists
  // the allowed list is re-read: after adding uCAROL its next message is stored
  await writeAllowlist(st, ["uBOB", "uCAROL"]);
  const ctx2 = newCtx(st, base as never);
  assert.equal((await storeMessage(ctx2, raw("m4", "uCAROL", T + 11_000))).isNew, true);
});

test("sync layer: skipped chats are named later (once passes them to fillNames) and the backfill queue only holds allowed chats", async () => {
  await writeAllowlist(st, ["c1"]);
  const gate = new ChatGate(st);
  assert.deepEqual(await gate.filter(["c1", "c2", "c3"]), ["c1"]);
  const named: string[][] = [];
  let seen = 0;
  const deps: OnceDeps = {
    async sync() { return seen++ ? { operationResponse: { operations: [] } } : { operationResponse: { operations: [{ type: "RECEIVE_MESSAGE", revision: 1, message: raw("z1", "uZED", T) }] } }; },
    storeMessage: async () => ({ isNew: false, decryptFailed: false, chatMid: "uZED", skipped: true, firstSeen: true }),
    onChatEvent: async () => {}, listChats: async () => ["c1"], backfillChat: async () => ({ added: 0 }),
    fillNames: async (m) => { named.push(m); }, now: Date.now, log: () => {},
  };
  setState(db, "talk_revision", "0");
  const r = await syncOnce(st, deps);
  assert.deepEqual(named, [["uZED"]]);
  assert.equal(r.newMessages, 0);
  assert.equal(getState(db, "last_message_at"), null); // skipped messages do not move it
});

test("a failing last-activity write never stops the sync, and the activity is kept for the next save", async () => {
  await writeAllowlist(st, ["c1"]);
  const base = { profile: { mid: "uSELF" }, e2ee: { decryptE2EEMessage: async (m: Message) => m } };
  const ctx = newCtx(st, base as never);
  await storeMessage(ctx, raw("q1", "uQUIET", T + 20_000)); // not allowed: only its activity is noted
  let fail = true;
  const real = st.touchChats.bind(st);
  const flaky = new Proxy(st, { get: (t, k) => (k === "touchChats" ? async (i: never) => { if (fail) throw new Error("firestore unavailable"); return real(i); } : (t as never)[k as never]) }) as SqliteStore;
  const gate = new ChatGate(flaky);
  gate.noteActivity("uQUIET", T + 20_000);
  await assert.rejects(gate.flush(), /unavailable/);
  fail = false;
  await gate.flush(); // the same activity goes out now
  assert.equal(((await st.listDirectory()).find((d) => d.mid === "uQUIET"))?.last_activity_at, T + 20_000);

  // once-level: beforeSave throws every time, the run still finishes and saves its cursor
  const logs: string[] = [];
  setState(db, "talk_revision", "0");
  let calls = 0;
  const deps: OnceDeps = {
    async sync() { return calls++ ? { operationResponse: { operations: [] } } : { operationResponse: { operations: [{ type: "RECEIVE_MESSAGE", revision: 7, message: raw("q2", "uQUIET", T) }] } }; },
    storeMessage: async () => ({ isNew: false, decryptFailed: false, chatMid: "uQUIET", skipped: true }),
    onChatEvent: async () => {}, listChats: async () => [], backfillChat: async () => ({ added: 0 }), fillNames: async () => {},
    beforeSave: async () => { throw new Error("boom"); }, now: Date.now, log: (m) => logs.push(m),
  };
  const r = await syncOnce(st, deps);
  assert.equal(getState(db, "talk_revision"), "7");
  assert.equal(r.opsCount, 1);
  assert.ok(logs.some((l) => /activity flush failed/.test(l)));
  assert.equal(getState(db, "last_error"), "");
});

test("a chat that is not stored is named once (first sighting only), not on every later run", async () => {
  await writeAllowlist(st, ["c1"]);
  const base = { profile: { mid: "uSELF" }, e2ee: { decryptE2EEMessage: async (m: Message) => m } };
  const run1 = newCtx(st, base as never);
  const a = await storeMessage(run1, raw("n1", "uNEWBIE", T + 30_000));
  const a2 = await storeMessage(run1, raw("n2", "uNEWBIE", T + 31_000));
  assert.deepEqual([a.skipped, a.firstSeen, a2.firstSeen], [true, true, false]);
  const run2 = newCtx(st, base as never); // the next scheduled run
  assert.equal((await storeMessage(run2, raw("n3", "uNEWBIE", T + 32_000))).firstSeen, false);
  assert.equal(await st.ensureChat("uNEWBIE", "USER"), false);
  assert.equal(await st.ensureChat("uFRESH", "USER"), true);

  // once: only the first-sighting message queues the chat for fillNames
  const named: string[][] = [];
  let step = 0;
  const msg = (id: string, first: boolean) => ({ type: "RECEIVE_MESSAGE", revision: ++step, message: raw(id, "uNEWBIE", T) , first });
  const mk = (ops: ReturnType<typeof msg>[]): OnceDeps => {
    let served = false;
    return {
      async sync() { if (served) return { operationResponse: { operations: [] } }; served = true; return { operationResponse: { operations: ops } }; },
      storeMessage: async (m) => ({ isNew: false, decryptFailed: false, chatMid: "uNEWBIE", skipped: true, firstSeen: ops.find((o) => o.message === m)!.first }),
      onChatEvent: async () => {}, listChats: async () => [], backfillChat: async () => ({ added: 0 }),
      fillNames: async (mids) => { named.push(mids); }, now: Date.now, log: () => {},
    };
  };
  setState(db, "talk_revision", "0");
  await syncOnce(st, mk([msg("o1", true), msg("o2", false)]));
  await syncOnce(st, mk([msg("o3", false)]));
  assert.deepEqual(named, [["uNEWBIE"]], "named once in the first run, never again");
});
