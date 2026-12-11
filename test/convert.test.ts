import { test } from "node:test";
import assert from "node:assert/strict";
import type { Message } from "@evex-dev/linejs-types";
import { briefError, chatMidOf, isAuthError, messageToRow } from "../src/convert.ts";

const SELF = "uSELF";
const msg = (o: Partial<Message>): Message =>
  ({ id: "9007199254740993", from: "uBOB", to: SELF, toType: "USER", createdTime: 1_700_000_000_000n, text: "", contentType: "NONE", contentMetadata: {}, chunks: [], ...o }) as unknown as Message;

test("plain 1:1 incoming: chat is the sender; bigint ids/times survive", async () => {
  const { row, decryptFailed } = await messageToRow(msg({ text: "hi" }), SELF, async () => { throw new Error("must not decrypt"); });
  assert.equal(decryptFailed, false);
  assert.equal(row.id, "9007199254740993");
  assert.equal(row.chat_mid, "uBOB");
  assert.equal(row.sender_mid, "uBOB");
  assert.equal(row.created_at, 1_700_000_000_000);
  assert.equal(row.text, "hi");
  assert.equal(JSON.parse(row.raw_json).createdTime, "1700000000000");
});

test("1:1 sent by me: chat is the recipient; group: chat is `to`; numeric toType works", async () => {
  assert.equal(chatMidOf(msg({ from: SELF, to: "uBOB" }), SELF), "uBOB");
  assert.equal(chatMidOf(msg({ from: "uBOB", to: "cGRP", toType: "GROUP" }), SELF), "cGRP");
  assert.equal(chatMidOf(msg({ from: "uBOB", to: "cGRP", toType: 2 as never }), SELF), "cGRP");
  assert.equal(chatMidOf(msg({ from: "uBOB", to: SELF, toType: 0 as never }), SELF), "uBOB");
});

test("E2EE message is decrypted; original is not mutated; chunks are not stored", async () => {
  const raw = msg({ contentMetadata: { e2eeVersion: "2" }, chunks: [Buffer.from("x")] });
  const { row } = await messageToRow(raw, SELF, async (m) => { m.text = "secret"; m.contentMetadata = { ...m.contentMetadata, extra: "1" }; return m; });
  assert.equal(row.text, "secret");
  assert.equal(raw.text, "");
  assert.equal(JSON.parse(row.raw_json).chunks, undefined);
});

test("E2EE decrypt failure keeps the row: text=null, chunks kept as base64, no throw", async () => {
  const raw = msg({ from: "uBOB", to: "cGRP", toType: "GROUP", contentMetadata: { e2eeVersion: "2" }, chunks: [Buffer.from("abc")] });
  const { row, decryptFailed } = await messageToRow(raw, SELF, async () => { throw new Error("no key"); });
  assert.equal(decryptFailed, true);
  assert.equal(row.text, null);
  assert.equal(row.chat_mid, "cGRP");
  assert.deepEqual(JSON.parse(row.raw_json).chunks, [Buffer.from("abc").toString("base64")]);
});

test("non-text message (sticker) has null text", async () => {
  const { row } = await messageToRow(msg({ contentType: "STICKER", text: "" }), SELF, async (m) => m);
  assert.equal(row.content_type, "STICKER");
  assert.equal(row.text, null);
});

test("isAuthError / briefError", () => {
  assert.equal(isAuthError(Object.assign(new Error("Request internal failed, getProfile -> {\"code\":\"AUTHENTICATION_FAILED\"}"), { type: "RequestError" })), true);
  assert.equal(isAuthError(Object.assign(new Error("x"), { type: "RequestError", data: { code: "NOT_AUTHORIZED_DEVICE" } })), true);
  assert.equal(isAuthError(new Error("fetch failed")), false);
  assert.equal(briefError(new Error("a".repeat(500))).length < 140, true);
});
