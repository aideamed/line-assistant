import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// stub gcloud: `run services list` and `run services describe` answer from env vars
function run(o: { list?: string; listRc?: number; desc?: string; descRc?: number }) {
  const dir = mkdtempSync(join(tmpdir(), "da-ls-"));
  writeFileSync(join(dir, "gcloud"), `#!/usr/bin/env bash
case "$3" in
  list) printf '%s' "\${STUB_LIST:-}"; exit "\${STUB_LIST_RC:-0}" ;;
  describe) printf '%s' "\${STUB_DESC:-}"; exit "\${STUB_DESC_RC:-0}" ;;
esac
exit 9
`);
  chmodSync(join(dir, "gcloud"), 0o755);
  const r = spawnSync("bash", ["-c", 'set -euo pipefail; SERVICE=line-assistant; REGION=asia-east1; source scripts/load-secrets.sh; load_secrets || exit 7; echo "${SYNC_SECRET}|${MCP_TOKEN}|${MCP_PATH_SECRET}|${LOGIN_SECRET}"'], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, STUB_LIST: o.list ?? "", STUB_LIST_RC: String(o.listRc ?? 0), STUB_DESC: o.desc ?? "", STUB_DESC_RC: String(o.descRc ?? 0) },
    encoding: "utf-8",
  });
  return { out: r.stdout.trim(), err: r.stderr, code: r.status };
}
const svc = (env: Record<string, string>) => JSON.stringify({ spec: { template: { spec: { containers: [{ env: [{ name: "STORE", value: "firestore" }, ...Object.entries(env).map(([name, value]) => ({ name, value }))] }] } } } });

test("service does not exist: four new 48-hex secrets are generated", () => {
  const r = run({ list: "" });
  assert.equal(r.code, 0);
  const parts = r.out.split("|");
  assert.equal(parts.length, 4);
  for (const p of parts) assert.match(p, /^[0-9a-f]{48}$/);
  assert.equal(new Set(parts).size, 4);
});

test("service exists: its four secrets are reused as they are", () => {
  const r = run({ list: "line-assistant\n", desc: svc({ SYNC_SECRET: "s1", MCP_TOKEN: "t1", MCP_PATH_SECRET: "p1", LOGIN_SECRET: "l1" }) });
  assert.deepEqual([r.code, r.out], [0, "s1|t1|p1|l1"]);
});

test("service exists but describe fails: stop, never generate new secrets", () => {
  const r = run({ list: "line-assistant\n", descRc: 1 });
  assert.equal(r.code, 7);
  assert.equal(r.out, "");
  assert.match(r.err, /讀不到既有設定，為避免換掉你的網址先停止，請重新執行/);
});

test("service exists but describe output is unreadable: stop", () => {
  const r = run({ list: "line-assistant\n", desc: "<html>not json" });
  assert.equal(r.code, 7);
  assert.match(r.err, /讀不到既有設定/);
});

test("listing services fails: stop (we do not know whether the service exists)", () => {
  const r = run({ listRc: 1 });
  assert.equal(r.code, 7);
  assert.equal(r.out, "");
  assert.match(r.err, /為避免換掉你的網址先停止/);
});
