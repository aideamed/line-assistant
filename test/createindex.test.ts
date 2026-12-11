import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// stub gcloud: each call prints/exits per the script list ("ok" | "exists" | "fail:<text>"), the last entry repeats; calls are counted in a file
function run(script: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "da-ci-"));
  const counter = join(dir, "n");
  writeFileSync(counter, "0");
  writeFileSync(join(dir, "plan"), script.join("\n"));
  writeFileSync(join(dir, "gcloud"), `#!/usr/bin/env bash
n=$(( $(cat "${counter}") + 1 )); echo "$n" > "${counter}"
total=$(wc -l < "${dir}/plan" | tr -d ' '); total=$((total + 1))
idx=$n; [[ $idx -gt $total ]] && idx=$total
line="$(sed -n "\${idx}p" "${dir}/plan")"
case "$line" in
  ok) exit 0 ;;
  exists) echo "ERROR: (gcloud.firestore.indexes.composite.create) ALREADY_EXISTS: index already exists" >&2; exit 1 ;;
  fail:*) echo "ERROR: \${line#fail:}" >&2; exit 1 ;;
esac
`);
  chmodSync(join(dir, "gcloud"), 0o755);
  const r = spawnSync("bash", ["-c", "set -euo pipefail; source scripts/create-index.sh; create_index"], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, INDEX_RETRY_SECONDS: "0" }, encoding: "utf-8",
  });
  return { code: r.status, err: r.stderr, calls: Number(readFileSync(counter, "utf-8")) };
}

test("created: one call, success", () => {
  const r = run(["ok"]);
  assert.deepEqual([r.code, r.calls], [0, 1]);
});

test("ALREADY_EXISTS is fine and not retried", () => {
  const r = run(["exists"]);
  assert.deepEqual([r.code, r.calls], [0, 1]);
});

test("another error: retried 3 times, then fails and shows the message", () => {
  const r = run(["fail:PERMISSION_DENIED api not enabled"]);
  assert.equal(r.code, 1);
  assert.equal(r.calls, 3);
  assert.match(r.err, /PERMISSION_DENIED api not enabled/);
});

test("a transient error followed by success: ok on the retry", () => {
  const r = run(["fail:UNAVAILABLE", "ok"]);
  assert.deepEqual([r.code, r.calls], [0, 2]);
});
