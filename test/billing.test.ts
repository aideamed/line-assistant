import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// stub `gcloud billing accounts list` with the given "ID<TAB>name" lines, run pick_billing, return stdout/stderr/exit
function run(accounts: string[], prefilled: string, input = "") {
  const dir = mkdtempSync(join(tmpdir(), "da-gc-"));
  writeFileSync(join(dir, "gcloud"), `#!/usr/bin/env bash\ncat <<'EOF'\n${accounts.join("\n")}\nEOF\n`);
  chmodSync(join(dir, "gcloud"), 0o755);
  const r = spawnSync("bash", ["-c", `source scripts/pick-billing.sh; pick_billing "${prefilled}"`], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, input, encoding: "utf-8",
  });
  return { out: r.stdout.trim(), err: r.stderr, code: r.status };
}
const A = "AAAAAA-111111-AAAAAA\t公司帳單", B = "BBBBBB-222222-BBBBBB\t個人 帳單";

test("no billing account: plain-language explanation and non-zero exit", () => {
  const r = run([], "");
  assert.equal(r.code, 1);
  assert.match(r.err, /沒有可用的帳單帳戶/);
  assert.match(r.err, /帳單使用者/);
  assert.match(r.err, /console\.cloud\.google\.com\/billing/);
  assert.equal(r.out, "");
});

test("exactly one: used without asking, name shown", () => {
  const r = run([A], "");
  assert.deepEqual([r.code, r.out], [0, "AAAAAA-111111-AAAAAA"]);
  assert.match(r.err, /公司帳單/);
});

test("several: numbered menu, bad input asks again", () => {
  const r = run([A, B], "", "x\n0\n3\n2\n");
  assert.deepEqual([r.code, r.out], [0, "BBBBBB-222222-BBBBBB"]);
  assert.match(r.err, /1\) 公司帳單/);
  assert.match(r.err, /2\) 個人 帳單/);
  assert.equal((r.err.match(/請輸入 1 到 2/g) ?? []).length, 3);
});

test("several + prefilled ID that is in the list: used without a prompt", () => {
  const r = run([A, B], "BBBBBB-222222-BBBBBB");
  assert.deepEqual([r.code, r.out], [0, "BBBBBB-222222-BBBBBB"]);
  assert.doesNotMatch(r.err, /編號/);
});

test("prefilled ID not in the user's list: ignored, user chooses", () => {
  const r = run([A, B], "CCCCCC-333333-CCCCCC", "1\n");
  assert.equal(r.out, "AAAAAA-111111-AAAAAA");
  assert.match(r.err, /不在你可用的清單/);
});

test("several but no input available: stops with a message instead of looping", () => {
  const r = run([A, B], "", "");
  assert.equal(r.code, 1);
  assert.match(r.err, /沒有收到輸入/);
});
