import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getState, openWritable, setState } from "../src/db.ts";
import { SqliteStore } from "../src/store.ts";
import { syncOnce } from "../src/once.ts";
import { backfillPerRun, isNight, jitter, nextGap } from "../src/pace.ts";
import { runOnce, EXIT_AUTH_REVOKED } from "../src/sync.ts";


const MIN = 60_000;
const taipeiAt = (day: number, h: number, m: number) => Date.UTC(2026, 11, 12 + day) - 8 * 3_600_000 + (h * 60 + m) * MIN;

test("no fixed rhythm: quiet hours move every day within 00:15-02:00 / 06:15-08:00; gaps, jitter and backfill size vary within bounds", () => {
  const starts = new Set<number>();
  for (let d = 0; d < 60; d++) {
    assert.equal(isNight(taipeiAt(d, 0, 14)), false);
    assert.equal(isNight(taipeiAt(d, 2, 1)), true);
    assert.equal(isNight(taipeiAt(d, 6, 14)), true);
    assert.equal(isNight(taipeiAt(d, 8, 1)), false);
    let s = 0;
    for (let m = 15; m <= 120; m++) if (isNight(taipeiAt(d, 0, m))) { s = m; break; }
    starts.add(s);
  }
  assert.ok(starts.size > 20, `quiet-hour start should differ from day to day (${starts.size} distinct in 60 days)`);
  for (let i = 0; i < 2000; i++) {
    const day = nextGap(taipeiAt(0, 14, 0)) / MIN;
    assert.ok((day >= 6 && day <= 35) || (day >= 45 && day <= 120), `day gap ${day}`);
    const t = taipeiAt(0, 5, 30);
    const g = nextGap(t);
    assert.ok(g >= 0 && t + g <= taipeiAt(0, 8, 0) + 35 * MIN, "a night gap never runs past the morning by more than a day gap");
    assert.ok(jitter() < 59_000);
    const b = backfillPerRun();
    assert.ok(b >= 5 && b <= 20);
  }
});

const newStore = () => new SqliteStore(openWritable(join(mkdtempSync(join(tmpdir(), "da-pace-")), "t.db")));
const noToken = { storage: {} as never, token: async () => null, flush: async () => {} };

test("before next_contact_at a run makes no LINE contact at all (would need a token) and only bumps the heartbeat", async () => {
  const store = newStore();
  const db = store.db;
  setState(db, "next_contact_at", String(Date.now() + 600_000));
  assert.equal(await runOnce({ store, secrets: noToken }), 0); // reaching LINE without a token would mean AUTH_REVOKED (3)
  assert.ok(Number(getState(db, "heartbeat")) > 0);
  // due: it goes on to connect, sets the next slot BEFORE contacting, and fails on the missing token
  setState(db, "next_contact_at", "");
  assert.equal(await runOnce({ store, secrets: noToken }), EXIT_AUTH_REVOKED);
  assert.ok(Number(getState(db, "next_contact_at")) > Date.now(), "next slot is set before LINE is contacted");
});

test("backfill: at most 15 chats per run by default, one at a time", async () => {
  const store = newStore();
  const db = store.db;
  setState(db, "talk_revision", "1");
  setState(db, "backfill_pending", JSON.stringify(Array.from({ length: 40 }, (_, i) => `c${i}`)));
  let inFlight = 0, maxInFlight = 0;
  const r = await syncOnce(store, {
    sync: async () => ({ operationResponse: { operations: [] } }),
    storeMessage: async () => ({ isNew: false, decryptFailed: false, chatMid: "" }),
    onChatEvent: async () => {}, listChats: async () => [], fillNames: async () => {},
    backfillChat: async () => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await new Promise((r) => setTimeout(r, 1)); inFlight--; return { added: 0 }; },
    now: Date.now, log: () => {},
  });
  assert.equal(r.backfilled, 15);
  assert.equal(r.backfillLeft, 25);
  assert.equal(maxInFlight, 1);
});

test("a due paced run that fails before syncOnce (here: no token) leaves running_since empty", async () => {
  const store = newStore();
  setState(store.db, "next_contact_at", String(Date.now() - 1));
  assert.equal(await runOnce({ store, secrets: noToken }, Date.now(), () => 0), EXIT_AUTH_REVOKED); // rand 0 = no jitter wait
  assert.equal(getState(store.db, "running_since") ?? "", "");
  assert.ok(Number(getState(store.db, "next_contact_at")) > Date.now());
});
