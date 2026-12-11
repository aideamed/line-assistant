// The decision table in src/settings.ts: three locks (syncing / loggingIn / savingSettings) x four triggers.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { insertMessage, openWritable, upsertChat } from "../src/db.ts";
import { writeAllowlist } from "../src/allowlist.ts";
import { createApp } from "../src/server.ts";
import { SqliteStore } from "../src/store.ts";

const S = { syncSecret: "s".repeat(32), mcpToken: "t".repeat(32), mcpPathSecret: "p".repeat(40), loginSecret: "l".repeat(40) };
const db = openWritable(join(mkdtempSync(join(tmpdir(), "da-lock-")), "t.db"));
const inner = new SqliteStore(db);
upsertChat(db, "keep", "Keep", "GROUP");
upsertChat(db, "drop", "Drop", "GROUP");
let n = 0;
const fill = () => { for (let i = 0; i < 3; i++) insertMessage(db, { id: `m${n++}`, chat_mid: "drop", sender_mid: "u", created_at: 1000 + n, content_type: "NONE", text: "x", raw_json: "{}" }); };

// gates: each one, when set, blocks that operation until released
const gate: { sync?: () => void; login?: () => void; purge?: () => void } = {};
const hold = (k: keyof typeof gate) => new Promise<void>((r) => { gate[k] = r; });
const store = new Proxy(inner, {
  get(t, k) {
    if (k === "purgeChatMessages") return async (...a: Parameters<SqliteStore["purgeChatMessages"]>) => { if ("purge" in gate) await hold("purge"); return t.purgeChatMessages(...a); };
    const v = (t as never)[k as never] as unknown;
    return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
  },
}) as SqliteStore;
const server = createApp({
  store, secrets: S,
  runSync: async () => { if ("sync" in gate) await hold("sync"); return 0; },
  login: async () => { if ("login" in gate) await hold("login"); return { displayName: "Amy" }; },
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { server.closeAllConnections(); server.close(); db.close(); });

const wait = () => new Promise((r) => setTimeout(r, 60));
const sched = () => fetch(`${base}/tasks/sync`, { method: "POST", headers: { "x-sync-secret": S.syncSecret } });
const login = () => fetch(`${base}/login/${S.loginSecret}/events`);
const post = (path: string, body: unknown) => fetch(`${base}/settings/${S.loginSecret}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body) });
const preview = async () => (await (await post("/preview", { mode: "allow", mids: ["keep"] })).json()) as { token: string };

/** every trigger while `lock` is held: [sync, login, save, preview] */
async function matrix(token: string) {
  const s = await sched();
  const l = await login();
  const v = await post("/save", { token });
  const p = await post("/preview", { mode: "allow", mids: ["keep"] });
  return { sync: s.status, login: [l.status, l.status === 409 ? await l.text() : ""], save: v.status, preview: p.status };
}

test("nothing held: every trigger is accepted", async () => {
  await writeAllowlist(store, ["keep", "drop"]);
  fill();
  assert.equal((await sched()).status, 200);
  assert.equal((await (await login()).text()).includes("event: done"), true);
  assert.equal((await post("/preview", { mode: "allow", mids: ["keep"] })).status, 200);
});

test("syncing held: scheduler 409, login 409 busy-sync, save 409 (token kept), preview 200", async () => {
  const { token } = await preview();
  gate.sync = () => {};
  const running = sched();
  await wait();
  assert.deepEqual(await matrix(token), { sync: 409, login: [409, "busy-sync"], save: 409, preview: 200 });
  gate.sync!(); delete gate.sync;
  assert.equal((await running).status, 200);
  assert.equal((await post("/save", { token })).status, 200, "the token survived the 409");
});

test("loggingIn held: scheduler 409, login 409 busy-login, save 409, preview 200", async () => {
  await writeAllowlist(store, ["keep", "drop"]); fill();
  const { token } = await preview();
  gate.login = () => {};
  const running = login();
  await wait();
  assert.deepEqual(await matrix(token), { sync: 409, login: [409, "busy-login"], save: 409, preview: 200 });
  gate.login!(); delete gate.login;
  await (await running).text();
});

test("savingSettings held: scheduler 409, login 409 busy-settings, a second save 409, preview 200; all free again afterwards", async () => {
  await writeAllowlist(store, ["keep", "drop"]); fill();
  const { token } = await preview();
  const other = await preview();
  gate.purge = () => {};
  const saving = post("/save", { token });
  await wait();
  assert.deepEqual(await matrix(other.token), { sync: 409, login: [409, "busy-settings"], save: 409, preview: 200 });
  gate.purge!(); delete gate.purge;
  assert.equal((await saving).status, 200);
  assert.equal((await sched()).status, 200);
});
