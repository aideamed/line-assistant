import { test } from "node:test";
import assert from "node:assert/strict";
import { lazyRetry } from "../src/lazy.ts";

test("lazyRetry: success is cached, a failure is not", async () => {
  let n = 0;
  const get = lazyRetry(async () => {
    n++;
    if (n === 1) throw new Error("firestore down");
    return n;
  });
  await assert.rejects(get(), /firestore down/);
  assert.equal(await get(), 2); // retried after the failure
  assert.equal(await get(), 2); // cached now
  assert.equal(n, 2);
});

test("lazyRetry: concurrent callers share one in-flight call", async () => {
  let n = 0;
  const get = lazyRetry(async () => { n++; await new Promise((r) => setTimeout(r, 10)); return "ok"; });
  assert.deepEqual(await Promise.all([get(), get(), get()]), ["ok", "ok", "ok"]);
  assert.equal(n, 1);
});
