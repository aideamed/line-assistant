import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { insertMessage, openWritable, setState, upsertChat } from "../src/db.ts";
import { createApp, checkSecrets } from "../src/server.ts";
import { SqliteStore } from "../src/store.ts";

const S = { syncSecret: "sync-".padEnd(32, "s"), mcpToken: "tok-".padEnd(32, "t"), mcpPathSecret: "path-".padEnd(40, "p"), loginSecret: "login-".padEnd(40, "l") };
const db = openWritable(join(mkdtempSync(join(tmpdir(), "da-srv-")), "t.db"));
upsertChat(db, "c1", "Family", "GROUP");
insertMessage(db, { id: "1", chat_mid: "c1", sender_mid: "uA", created_at: Date.UTC(2026, 11, 11), content_type: "NONE", text: "dinner", raw_json: "{}" });
setState(db, "heartbeat", String(Date.UTC(2026, 11, 11, 0, 1)));
setState(db, "allowlist", JSON.stringify(["c1"]));

const calls = { sync: 0, login: 0 };
let syncExit = 0;
let release: (() => void) | undefined;
const server = createApp({
  store: new SqliteStore(db), secrets: S,
  runSync: async () => { calls.sync++; if (release) await new Promise<void>((r) => (release = r)); return syncExit; },
  login: async (cb) => { calls.login++; cb.onQr("https://line.me/R/au/q/abc"); cb.onPin("4321"); return { displayName: "Amy" }; },
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { server.closeAllConnections(); server.close(); db.close(); });

const sync = (secret?: string, method = "POST") => fetch(`${base}/tasks/sync`, { method, headers: secret ? { "x-sync-secret": secret } : {} });

test("/tasks/sync: missing/wrong secret or GET -> 403 and nothing runs; right secret runs once", async () => {
  assert.equal((await sync()).status, 403);
  assert.equal((await sync("wrong")).status, 403);
  assert.equal((await sync(S.syncSecret, "GET")).status, 403);
  assert.equal(calls.sync, 0);
  const r = await sync(S.syncSecret);
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { ok: boolean }).ok, true);
  assert.equal(calls.sync, 1);
  syncExit = 1;
  assert.equal((await sync(S.syncSecret)).status, 500); // error -> non-2xx so the scheduler shows a failure
  syncExit = 3;
  assert.equal((await sync(S.syncSecret)).status, 200); // revoked: retrying is pointless, reported in the body
  syncExit = 0;
});

test("/tasks/sync is single-flight: a second call while one runs gets 409", async () => {
  release = () => {};
  const first = sync(S.syncSecret);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await sync(S.syncSecret)).status, 409);
  release(); release = undefined;
  assert.equal((await first).status, 200);
});

test("MCP: /mcp needs the bearer token; /mcp/<secret> works without it; wrong secret path is 404", async () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const h = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: h, body })).status, 401);
  assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { ...h, authorization: "Bearer nope" }, body })).status, 401);
  assert.equal((await fetch(`${base}/mcp/${"x".repeat(40)}`, { method: "POST", headers: h, body })).status, 404);
  assert.equal((await fetch(`${base}/mcp/${S.mcpPathSecret}/extra`, { method: "POST", headers: h, body })).status, 404);
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${S.mcpPathSecret}`)));
  const r = (await c.callTool({ name: "list_chats", arguments: {} })) as { content: { text: string }[] };
  assert.equal(JSON.parse(r.content[0].text)[0].mid, "c1");
  await c.close();
  const c2 = new Client({ name: "t", version: "0" });
  await c2.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${S.mcpToken}` } } }));
  assert.equal((await c2.listTools()).tools.length, 4);
  await c2.close();
});

test("login page: wrong secret -> 404 (page and events); right secret -> Chinese page; events stream QR, PIN, done and then sync", async () => {
  assert.equal((await fetch(`${base}/login/${"x".repeat(40)}`)).status, 404);
  assert.equal((await fetch(`${base}/login/${"x".repeat(40)}/events`)).status, 404);
  assert.equal((await fetch(`${base}/login`)).status, 404);
  const page = await fetch(`${base}/login/${S.loginSecret}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /開始登入/);
  const before = calls.sync;
  const ev = await fetch(`${base}/login/${S.loginSecret}/events`);
  assert.match(ev.headers.get("content-type") ?? "", /text\/event-stream/);
  const text = await ev.text(); // the stream ends when login + first sync are done
  assert.match(text, /event: qr\ndata: .*<svg/);
  assert.match(text, /event: qr_text\ndata: .*[█▀▄]/); // terminal QR made of half blocks
  assert.match(text, /event: pin\ndata: {"pin":"4321"}/);
  assert.match(text, /event: done\ndata: {"displayName":"Amy","syncExit":0}/);
  assert.equal(calls.login, 1);
  assert.equal(calls.sync, before + 1); // first sync happens inside the same request
});

test("health is open and only shows the heartbeat; unknown paths 404; weak secrets refuse to start", async () => {
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ok: true, heartbeat: "2026-12-11 08:01:00+08:00", logged_in: false });
  setState(db, "logged_in", "1");
  assert.equal(((await (await fetch(`${base}/health`)).json()) as { logged_in: boolean }).logged_in, true);
  setState(db, "logged_in", ""); // restore for the later assertions
  assert.equal((await fetch(`${base}/anything`)).status, 404);
  assert.throws(() => checkSecrets({ ...S, loginSecret: "short" }), /loginSecret/);
  assert.throws(() => checkSecrets({ ...S, syncSecret: "" }), /syncSecret/);
});

test("/health logged_in: flag 1 -> true; no flag -> true only with a fresh heartbeat and no AUTH_REVOKED; revoked -> false", async () => {
  const logged = async () => ((await (await fetch(`${base}/health`)).json()) as { logged_in: boolean }).logged_in;
  const hb0 = Date.UTC(2026, 11, 11, 0, 1);
  // 1) flag "1"
  setState(db, "logged_in", "1");
  assert.equal(await logged(), true);
  // 2) no flag (old deployment)
  setState(db, "logged_in", "");
  setState(db, "heartbeat", String(Date.now() - 60_000));
  assert.equal(await logged(), true, "fresh heartbeat, not revoked");
  setState(db, "heartbeat", String(Date.now() - 16 * 60_000));
  assert.equal(await logged(), false, "stale heartbeat");
  setState(db, "heartbeat", String(Date.now() - 60_000));
  setState(db, "last_error", "AUTH_REVOKED");
  assert.equal(await logged(), false, "revoked even with a fresh heartbeat");
  // 3) explicit revoke flag
  setState(db, "last_error", "");
  setState(db, "logged_in", "0");
  assert.equal(await logged(), false);
  setState(db, "logged_in", "");
  setState(db, "heartbeat", String(hb0));
});

test("errors that are not Error objects (null, string) are reported safely: login -> fail event, handler crash -> 500, server keeps serving", async () => {
  let mode: "null" | "string" | "error" = "null";
  const app = createApp({
    store: new SqliteStore(db), secrets: S,
    runSync: async () => { throw mode === "string" ? "plain string" : null; },
    login: async () => { throw mode === "null" ? null : mode === "string" ? "plain string" : new Error("boom"); },
  });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const u = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  try {
    for (const m of ["null", "string", "error"] as const) {
      mode = m;
      const t = await (await fetch(`${u}/login/${S.loginSecret}/events`)).text();
      assert.match(t, /event: fail\ndata: {"message":"[^"]+"}/, m);
    }
    assert.match(await (await fetch(`${u}/login/${S.loginSecret}/events`)).text(), /Error: boom/);
    const r = await fetch(`${u}/tasks/sync`, { method: "POST", headers: { "x-sync-secret": S.syncSecret } }); // runSync throws null
    assert.equal(r.status, 500);
    assert.equal((await fetch(`${u}/health`)).status, 200);
  } finally { app.closeAllConnections(); app.close(); }
});

test("login page: the script is valid JavaScript and the done box links to the settings page", async () => {
  const html = await (await fetch(`${base}/login/${S.loginSecret}`)).text();
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new Function(scripts[0]));
  assert.match(html, /前往設定頁/);
  assert.match(html, /replace\('\/login\/','\/settings\/'\)/);
});
