import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { openWritable } from "../src/db.ts";
import { createApp } from "../src/server.ts";
import { SqliteStore } from "../src/store.ts";

const render = (stream: string) => {
  const r = spawnSync("bash", ["-c", "source scripts/login-stream.sh; render_login_stream"], { input: stream, encoding: "utf-8" });
  return { out: r.stdout, code: r.status };
};
const ev = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

test("deploy.sh stream parser: QR, big PIN, progress, then 'logged in' (pings and the SVG event are ignored)", () => {
  const qr = "▄▄▄▄▄\n█ ▄ █\n▀▀▀▀▀";
  const r = render(`: ping\n\n${ev("qr", { svg: "<svg/>", url: "https://line.me/x" })}${ev("qr_text", { text: qr })}: ping\n\n${ev("pin", { pin: "4321" })}${ev("progress", { text: "登入成功，正在做第一次同步" })}${ev("done", { displayName: "Amy", syncExit: 0 })}`);
  assert.equal(r.code, 0);
  assert.ok(r.out.includes(qr));
  assert.match(r.out, /在手機的 LINE 輸入這個數字.*4321/);
  assert.match(r.out, /登入成功，正在做第一次同步/);
  assert.match(r.out, /已登入：Amy/);
  assert.doesNotMatch(r.out, /<svg/);
});

test("stream parser: CRLF line endings and data split over several lines", () => {
  const r = render("event: done\r\ndata: {\"displayName\":\r\ndata: \"Amy\"}\r\n\r\n");
  assert.equal(r.code, 0);
  assert.match(r.out, /已登入：Amy/);
});

test("stream parser: fail event -> 1; stream that ends without a result -> 2; server busy -> 3", () => {
  const f = render(ev("fail", { message: "timeout" }));
  assert.equal(f.code, 1);
  assert.match(f.out, /登入沒有成功：timeout/);
  assert.equal(render(`: ping\n\n${ev("pin", { pin: "1" })}`).code, 2);
  assert.equal(render("").code, 2);
  assert.equal(render("busy").code, 3);
  assert.equal(render("busy-login").code, 3);
  assert.equal(render("busy-sync").code, 4);
  assert.equal(render("busy-settings").code, 5);
});

test("stream parser: 'progress' means logged in -> 0 even if the stream ends before 'done' (first sync cut off by the curl timeout)", () => {
  const r = render(`${ev("pin", { pin: "1" })}${ev("progress", { text: "登入成功，正在做第一次同步" })}: ping\n\n`);
  assert.equal(r.code, 0);
  assert.match(r.out, /已登入 LINE。第一次同步還在背景進行/);
  const full = render(`${ev("progress", { text: "p" })}${ev("done", { displayName: "Amy", syncExit: 0 })}`);
  assert.equal(full.code, 0);
  assert.match(full.out, /已登入：Amy/);
});

// the real server's output through real curl and the real parser
const S = { syncSecret: "s".repeat(32), mcpToken: "t".repeat(32), mcpPathSecret: "p".repeat(40), loginSecret: "l".repeat(40) };
const db = openWritable(join(mkdtempSync(join(tmpdir(), "da-ls-")), "t.db"));
const server = createApp({
  store: new SqliteStore(db), secrets: S,
  runSync: async () => 0,
  login: async (cb) => { cb.onQr("https://line.me/R/au/q/abc"); cb.onPin("2468"); return { displayName: "Amy" }; },
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
after(() => { server.closeAllConnections(); server.close(); db.close(); });

test("real server -> curl -> parser: a terminal QR, the PIN and the account name come out", async () => {
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/login/${S.loginSecret}/events`;
  const { stdout } = await promisify(execFile)("bash", ["-c", `source scripts/login-stream.sh; render_login_stream < <(curl -sN --max-time 20 '${url}')`]);
  assert.match(stdout, /[█▀▄]/);
  assert.match(stdout, /2468/);
  assert.match(stdout, /已登入：Amy/);
});

test("login events: 409 tells 'a login is running' (busy-login) from 'a sync is running' (busy-sync)", async () => {
  let gate: () => void = () => {};
  let syncGate: (() => void) | undefined;
  const app = createApp({
    store: new SqliteStore(db), secrets: S,
    runSync: async () => { if (syncGate) await new Promise<void>((r) => (syncGate = r)); return 0; },
    login: async () => { await new Promise<void>((r) => (gate = r)); return { displayName: "Amy" }; },
  });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const u = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const ev1 = `${u}/login/${S.loginSecret}/events`;
  try {
    const first = fetch(ev1); // login in progress
    await new Promise((r) => setTimeout(r, 80));
    const a = await fetch(ev1);
    assert.deepEqual([a.status, await a.text()], [409, "busy-login"]);
    gate();
    await (await first).text();
    syncGate = () => {}; // now a sync is running
    const sync = fetch(`${u}/tasks/sync`, { method: "POST", headers: { "x-sync-secret": S.syncSecret } });
    await new Promise((r) => setTimeout(r, 80));
    const b = await fetch(ev1);
    assert.deepEqual([b.status, await b.text()], [409, "busy-sync"]);
    syncGate(); syncGate = undefined;
    assert.equal((await sync).status, 200);
  } finally { app.closeAllConnections(); app.close(); }
});
