import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const expand = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

type Env = Record<string, string | undefined>;

/** One deployment = one person. These dirs hold that person's LINE data, so they must be 700. */
function checkDir(dir: string, create: boolean): void {
  if (!existsSync(dir) && create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(dir)) throw new Error(`${dir} does not exist`);
  const mode = statSync(dir).mode & 0o777;
  if (mode !== 0o700) {
    throw new Error(`${dir} has mode ${mode.toString(8)}; it holds one person's LINE data and must be 700 (chmod 700 ${dir}, owned by the container user)`);
  }
}

/** sync side: STATE_DIR holds the LINE token/keys (line-storage.json); STATE_DIR/db holds the SQLite file. */
export function syncConfig(env: Env = process.env, opts: { create?: boolean } = {}) {
  const stateDir = expand(env.STATE_DIR || "./state");
  checkDir(stateDir, Boolean(opts.create));
  const dbDir = join(stateDir, "db");
  checkDir(dbDir, true);
  return { stateDir, dbPath: join(dbDir, "line.db"), storagePath: join(stateDir, "line-storage.json") };
}

/** MCP side: only sees the db dir (DB_DIR), never the LINE token file. */
export function mcpConfig(env: Env = process.env) {
  const dbDir = expand(env.DB_DIR || join(env.STATE_DIR || "./state", "db"));
  checkDir(dbDir, false);
  return { dbPath: join(dbDir, "line.db") };
}

export type Config = ReturnType<typeof syncConfig>;

export function tightenFile(path: string): void {
  chmodSync(path, 0o600);
}
