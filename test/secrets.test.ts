import { test } from "node:test";
import assert from "node:assert/strict";
import type { BaseStorage } from "@evex-dev/linejs/storage";
import type { Firestore } from "@google-cloud/firestore";
import { FirestoreStorage, saveTokenSoon } from "../src/secrets.ts";

test("saveTokenSoon: a failing write is logged (without the token) and does not become an unhandled rejection", async () => {
  const seen: unknown[] = [];
  const onUnhandled = (e: unknown) => seen.push(e);
  process.on("unhandledRejection", onUnhandled);
  const logs: string[] = [];
  const storage = { set: async () => { throw new Error("PERMISSION_DENIED secret-token-value"); } } as unknown as BaseStorage;
  saveTokenSoon(storage, "secret-token-value", (m) => logs.push(m));
  await new Promise((r) => setTimeout(r, 20));
  process.off("unhandledRejection", onUnhandled);
  assert.equal(seen.length, 0);
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes("secret-token-value"));
});

test("saveTokenSoon: success stores the token", async () => {
  const got: Record<string, unknown> = {};
  const storage = { set: async (k: string, v: unknown) => { got[k] = v; } } as unknown as BaseStorage;
  saveTokenSoon(storage, "t1", () => assert.fail("no log expected"));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(got.authToken, "t1");
});

test("FirestoreStorage.flush: a failed write keeps the data dirty and throws; the next flush retries it", async () => {
  let fail = true;
  const written: unknown[] = [];
  const ref = {
    get: async () => ({ exists: false }),
    set: async (d: unknown) => { if (fail) throw new Error("UNAVAILABLE"); written.push(d); },
  };
  const fs = { collection: () => ({ doc: () => ref }) } as unknown as Firestore;
  const st = await new FirestoreStorage(fs).load();
  await assert.rejects(st.set("authToken", "tok"), /UNAVAILABLE/); // eager key: write-through fails loudly
  fail = false;
  await st.flush(); // still dirty -> written now
  assert.equal(written.length, 1);
  assert.equal((written[0] as { kv: Record<string, string> }).kv.authToken, '"tok"');
  await st.flush(); // clean now -> nothing more
  assert.equal(written.length, 1);
});
