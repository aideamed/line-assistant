import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const SRC = new URL("../src/", import.meta.url);
const files = readdirSync(SRC).filter((f) => f.endsWith(".ts"));

// Any LINE API name that changes account state. The single exception is the notification setting.
const FORBIDDEN =
  /^(send(?![a-z])\w*|\w*Checked|react(?![a-z])\w*|unsend\w*|leave(?![a-z])\w*|invite\w*|kick\w*|acceptChat\w*|rejectChat\w*|block(?![a-z])\w*|deleteSelf\w*|deleteOther\w*|addFriend\w*|addContact\w*|createChat\w*|update(Chat|Profile|Contact|Settings|Message|Friend)\w*|delete(Message|Chat|Friend)\w*|registerE2EE\w*)$/;
const ALLOWED = new Set(["updateSettingsAttributes2"]);

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

test("src never calls a state-changing LINE API (except updateSettingsAttributes2)", () => {
  const hits: string[] = [];
  for (const f of files) {
    const code = stripComments(readFileSync(new URL(f, SRC), "utf-8"));
    for (const [id] of code.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) {
      if (FORBIDDEN.test(id) && !ALLOWED.has(id)) hits.push(`${f}: ${id}`);
    }
  }
  assert.deepEqual(hits, []);
});

test("updateSettingsAttributes2 is used once, only for NOTIFICATION_DISABLED_WITH_SUB", () => {
  const code = readFileSync(new URL("sync.ts", SRC), "utf-8");
  assert.equal(code.match(/updateSettingsAttributes2\(/g)?.length, 1);
  assert.match(code, /attributesToUpdate: \["NOTIFICATION_DISABLED_WITH_SUB"\]/);
  for (const f of files.filter((f) => f !== "sync.ts")) {
    assert.doesNotMatch(readFileSync(new URL(f, SRC), "utf-8"), /updateSettingsAttributes2/);
  }
});

test("the scanner catches what it should", () => {
  for (const bad of ["sendChatChecked", "sendMessage", "react", "leaveChat", "inviteIntoChat", "kickout", "deleteSelfFromChat"]) {
    assert.match(bad, FORBIDDEN, bad);
  }
  for (const ok of ["getRecentMessagesV2", "getProfile", "updated_at", "insertMessage", "sender_mid", "getMessageBoxes", "registerTool"]) {
    assert.doesNotMatch(ok, FORBIDDEN, ok);
  }
});

test("MCP side does not import linejs", () => {
  for (const f of ["mcp.ts", "db.ts", "config.ts"]) {
    const code = readFileSync(new URL(f, SRC), "utf-8");
    assert.doesNotMatch(code.replace(/\/\/.*$/gm, ""), /linejs|sync\.ts|convert\.ts/, f);
  }
});
