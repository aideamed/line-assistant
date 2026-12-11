// allow (whitelist) and deny (blacklist) modes: one rule, isReadable, used by every layer
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@evex-dev/linejs-types";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ChatGate, NO_ALLOWLIST_HINT, isReadable, readPolicy, writeAllowlist } from "../src/allowlist.ts";
import { getState, insertMessage, openWritable, upsertChat } from "../src/db.ts";
import { createApp } from "../src/server.ts";
import { SqliteStore } from "../src/store.ts";
import { newCtx, storeMessage } from "../src/sync.ts";

const S = { syncSecret: "s".repeat(32), mcpToken: "t".repeat(32), mcpPathSecret: "p".repeat(40), loginSecret: "l".repeat(40) };
const T = Date.UTC(2026, 11, 11);

function world() {
  const db = openWritable(join(mkdtempSync(join(tmpdir(), "da-mode-")), "t.db"));
  const st = new SqliteStore(db);
  upsertChat(db, "c1", "Family", "GROUP");
  upsertChat(db, "c2", "Secret club", "GROUP");
  upsertChat(db, "uBOB", "Bob", "USER");
  upsertChat(db, "cNEW", "Brand new", "GROUP");
  const add = (chat: string, n: number, at = T, text = "needle") => { for (let i = 0; i < n; i++) insertMessage(db, { id: `${chat}-${at}-${i}`, chat_mid: chat, sender_mid: "uA", created_at: at + i, content_type: "NONE", text, raw_json: "{}" }); };
  add("c1", 3); add("c2", 5, T + 100_000); add("uBOB", 2, T + 50_000);
  return { db, st, add };
}

async function serve(st: SqliteStore) {
  const app = createApp({ store: st, secrets: S, runSync: async () => 0, login: async () => ({ displayName: "x" }) });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${base}/settings/${S.loginSecret}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body) });
    return { status: r.status, j: (await r.json()) as Record<string, any> };
  };
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${S.mcpPathSecret}`)));
    try {
      const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      return { isError: Boolean(r.isError), text: r.content[0].text };
    } finally { await c.close(); }
  };
  return { app, base, post, mcp, close: () => { app.closeAllConnections(); app.close(); } };
}

test("isReadable: allow = ticked only, deny = all but ticked; empty list means nothing (allow) / everything (deny)", () => {
  const some = new Set(["a"]), none = new Set<string>();
  assert.deepEqual(["a", "b"].map((m) => isReadable(m, "allow", some)), [true, false]);
  assert.deepEqual(["a", "b"].map((m) => isReadable(m, "deny", some)), [false, true]);
  assert.equal(isReadable("anything", "allow", none), false);
  assert.equal(isReadable("anything", "deny", none), true);
});

test("readPolicy: no list_mode = allow (deployments made before modes keep their meaning); unset only for allow + empty", async () => {
  const { st } = world();
  let p = await readPolicy(st);
  assert.deepEqual([p.mode, p.unset], ["allow", true]);
  await writeAllowlist(st, ["c1"]);
  p = await readPolicy(st);
  assert.deepEqual([p.mode, p.unset, p.readable("c1"), p.readable("c2")], ["allow", false, true, false]);
  await writeAllowlist(st, [], Date.now(), "deny");
  p = await readPolicy(st);
  assert.deepEqual([p.mode, p.unset, p.readable("c1")], ["deny", false, true]);
  await st.setState("list_mode", "garbage");
  assert.equal((await readPolicy(st)).mode, "allow", "anything unknown falls back to the safe mode");
});

test("MCP tools in deny mode: ticked chats are hidden, everything else (new chats too) is readable; empty deny list = all readable, empty allow list = hint", async () => {
  const { st, add } = world();
  const w = await serve(st);
  try {
    // allow + empty -> hint
    assert.equal((await w.mcp("list_chats", {})).text, NO_ALLOWLIST_HINT);
    // deny + empty -> everything
    await writeAllowlist(st, [], Date.now(), "deny");
    assert.deepEqual(JSON.parse((await w.mcp("list_chats", {})).text).map((c: { mid: string }) => c.mid).sort(), ["c1", "c2", "cNEW", "uBOB"]);
    assert.equal(JSON.parse((await w.mcp("get_messages", { chat_mid: "c2" })).text).length, 5);
    // deny [c2]
    await writeAllowlist(st, ["c2"], Date.now(), "deny");
    assert.deepEqual(JSON.parse((await w.mcp("list_chats", {})).text).map((c: { mid: string }) => c.mid).sort(), ["c1", "cNEW", "uBOB"]);
    assert.equal(JSON.parse((await w.mcp("get_messages", { chat_mid: "c1" })).text).length, 3);
    const denied = await w.mcp("get_messages", { chat_mid: "c2" });
    assert.deepEqual([denied.isError, denied.text], [true, "chat not found or not readable"]);
    assert.equal((await w.mcp("search_messages", { keyword: "needle", chat_mid: "c2" })).isError, true);
    // c2's matches are the NEWEST, limit 1: the answer must still be a readable chat (filter before the limit)
    const found = JSON.parse((await w.mcp("search_messages", { keyword: "needle", limit: 1 })).text);
    assert.equal(found.results.length, 1);
    assert.notEqual(found.results[0].chat_mid, "c2");
    // a chat that appears later is readable without any setting
    upsertChat(st.db, "cLATER", "Later", "GROUP"); add("cLATER", 1, T + 200_000);
    assert.ok(JSON.parse((await w.mcp("list_chats", {})).text).some((c: { mid: string }) => c.mid === "cLATER"));
    const status = JSON.parse((await w.mcp("sync_status", {})).text);
    assert.deepEqual([status.list_mode, status.allowed_chats, status.counts], ["deny", 4, { chats: 4, messages: 3 + 2 + 1 }]);
    // allow mode again: the same ticked list now means the opposite
    await writeAllowlist(st, ["c2"], Date.now(), "allow");
    assert.deepEqual(JSON.parse((await w.mcp("list_chats", {})).text).map((c: { mid: string }) => c.mid), ["c2"]);
    assert.equal((await w.mcp("get_messages", { chat_mid: "c1" })).isError, true);
  } finally { w.close(); }
});

const raw = (id: string, from: string, at: number): Message =>
  ({ id, from, to: "uSELF", toType: "USER", createdTime: at, text: `hello ${id}`, contentType: "NONE", contentMetadata: {}, chunks: [] } as unknown as Message);

test("sync layer + backfill queue in deny mode: ticked chats are skipped, new chats are stored, empty deny list stores everything", async () => {
  const { st } = world();
  const base = { profile: { mid: "uSELF" }, e2ee: { decryptE2EEMessage: async (m: Message) => m } };
  await writeAllowlist(st, ["uCAROL"], Date.now(), "deny");
  const ctx = newCtx(st, base as never);
  const carol = await storeMessage(ctx, raw("m1", "uCAROL", T));
  const dave = await storeMessage(ctx, raw("m2", "uDAVE", T)); // never seen before, not ticked: readable and stored
  assert.deepEqual([carol.skipped, carol.isNew, dave.skipped, dave.isNew], [true, false, false, true]);
  assert.deepEqual(await new ChatGate(st).filter(["uCAROL", "uDAVE", "c1"]), ["uDAVE", "c1"], "backfill queue = readable chats only");
  await writeAllowlist(st, [], Date.now(), "deny");
  const ctx2 = newCtx(st, base as never);
  assert.equal((await storeMessage(ctx2, raw("m3", "uCAROL", T + 1))).isNew, true);
  await writeAllowlist(st, [], Date.now(), "allow"); // empty allow list: nothing
  assert.equal((await storeMessage(newCtx(st, base as never), raw("m4", "uCAROL", T + 2))).skipped, true);
});

test("preview/save numbers when the MODE changes: newly readable chats are queued for backfill, newly unreadable chats are purged", async () => {
  const { db, st } = world();
  const w = await serve(st);
  try {
    await writeAllowlist(st, ["c1", "uBOB"], Date.now(), "allow"); // readable now: c1, uBOB
    // allow [c1,uBOB] -> deny [c2]: readable after = c1, uBOB, cNEW. c2 (5 messages) becomes unreadable
    const p = await w.post("/preview", { mode: "deny", mids: ["c2"] });
    assert.deepEqual([p.j.mode, p.j.mode_changed, p.j.from_mode, p.j.add, p.j.remove, p.j.delete_messages], ["deny", true, "allow", 1, 0, 5]);
    assert.deepEqual(p.j.top, [{ name: "Secret club", count: 5 }]);
    assert.deepEqual([getState(db, "list_mode"), getState(db, "allowlist")], ["allow", '["c1","uBOB"]'], "preview writes nothing");
    const s = await w.post("/save", { token: p.j.token });
    assert.deepEqual([s.status, s.j.mode, s.j.added, s.j.removed, s.j.deleted_messages, s.j.readable], [200, "deny", 1, 0, 5, 3]);
    assert.deepEqual([getState(db, "list_mode"), getState(db, "allowlist")], ["deny", '["c2"]']);
    assert.deepEqual(JSON.parse(getState(db, "backfill_pending")!), ["cNEW"]);
    assert.deepEqual(await st.countMessages(["c1", "c2", "uBOB"]), { c1: 3, c2: 0, uBOB: 2 });

    // deny [c2] -> allow [c2]: only c2 readable. c1, uBOB, cNEW stop being readable; their messages are purged
    const back = await w.post("/preview", { mode: "allow", mids: ["c2"] });
    assert.deepEqual([back.j.add, back.j.remove, back.j.delete_messages], [1, 3, 5]); // c2 in; c1+uBOB+cNEW out; 3+2 messages
    // switching mode with the same ticks and nothing to move is still a change worth confirming
    const same = await w.post("/preview", { mode: "deny", mids: ["c2"] });
    assert.deepEqual([same.j.mode_changed, same.j.add, same.j.remove, same.j.delete_messages], [false, 0, 0, 0]);
    assert.equal((await w.post("/save", { token: back.j.token })).status, 200);
    assert.deepEqual(await st.countMessages(["c1", "uBOB"]), { c1: 0, uBOB: 0 });
    assert.equal(getState(db, "list_mode"), "allow");

    // deny + empty list = everything readable: everything that is not readable now is added
    const all = await w.post("/preview", { mode: "deny", mids: [] });
    assert.deepEqual([all.j.add, all.j.remove, all.j.delete_messages], [3, 0, 0]);
    assert.equal(all.j.mode_changed, true);
    // allow + empty list = nothing readable
    const none = await w.post("/preview", { mode: "allow", mids: [] });
    assert.deepEqual([none.j.add, none.j.remove], [0, 1]);
  } finally { w.close(); }
});

test("the confirmation token is bound to the mode: changing the mode elsewhere makes the old preview invalid; bad modes are rejected", async () => {
  const { st } = world();
  const w = await serve(st);
  try {
    await writeAllowlist(st, ["c1"], Date.now(), "allow");
    const p = await w.post("/preview", { mode: "allow", mids: ["c1", "c2"] });
    await st.setState("list_mode", "deny"); // changed from another browser, list untouched
    const r = await w.post("/save", { token: p.j.token });
    assert.deepEqual([r.status, r.j.error], [409, "設定已在別處變更，請重新按「儲存」。"]);
    assert.equal((await w.post("/preview", { mode: "maybe", mids: [] })).status, 400);
    assert.equal((await w.post("/preview", { mids: [] })).status, 400, "mode is required");
  } finally { w.close(); }
});

test("settings page: shows both options with their one-line explanations, the mode from the state, and mode-dependent labels in the script", async () => {
  const { st } = world();
  await writeAllowlist(st, ["c2"], Date.now(), "deny");
  const w = await serve(st);
  try {
    const html = await (await fetch(`${w.base}/settings/${S.loginSecret}`)).text();
    for (const t of ["白名單", "黑名單", "只有打勾的聊天室，AI 才讀得到。之後新出現的聊天室預設不讀。", "打勾的聊天室，AI 讀不到；其餘全部都讀得到。之後新出現的聊天室預設會被讀。", "給 AI 讀", "排除"]) assert.ok(html.includes(t), t);
    const data = JSON.parse(/<script type="application\/json" id="data">(.*?)<\/script>/s.exec(html)![1]);
    assert.deepEqual([data.mode, data.allowed], ["deny", ["c2"]]);
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])[0];
    assert.doesNotThrow(() => new Function(script));
  } finally { w.close(); }
});
