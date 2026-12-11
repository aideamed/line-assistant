// Where linejs keeps its credentials (token, refresh token, E2EE keys, reqseq): a 600 file locally, one Firestore doc on Cloud Run.
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { FieldValue, type Firestore } from "@google-cloud/firestore";
import { BaseStorage, FileStorage, type Storage } from "@evex-dev/linejs/storage";
import { tightenFile, type Config } from "./config.ts";

export interface Secrets {
  storage: BaseStorage;
  token(): Promise<string | null>;
  /** persist buffered writes (Firestore); no-op for the file */
  flush(): Promise<void>;
}

export function fileSecrets(cfg: Config): Secrets {
  if (!existsSync(cfg.storagePath)) closeSync(openSync(cfg.storagePath, "a", 0o600)); // create as 600 before linejs writes tokens/keys into it
  const storage = new FileStorage(cfg.storagePath);
  tightenFile(cfg.storagePath);
  return {
    storage,
    async token() {
      try {
        const t = JSON.parse(readFileSync(cfg.storagePath, "utf-8") || "{}").authToken;
        return typeof t === "string" && t ? t : null;
      } catch { return null; }
    },
    async flush() {},
  };
}

/** Fire-and-forget save of a rotated token (linejs event handlers cannot await). A failed write must not crash the process:
 *  the value stays in memory with the storage marked dirty (set() does that before writing), so the final flush() retries it. */
export function saveTokenSoon(storage: BaseStorage, token: string, log: (msg: string) => void): void {
  storage.set("authToken", token).catch((e) => log(`saving the refreshed token failed (will retry at the end of the run): ${(e as Error)?.name ?? "Error"}`));
}

// keys whose loss would force a new QR login: write them through immediately
const EAGER = /^(authToken|refreshToken|expire|e2eeKeys)/;

/** Key/value map in ONE doc (`secrets/line-storage`): field `kv` is a map, one entry per key holding the JSON text of the value.
 *  A flush writes only the keys THIS instance changed (merge + FieldValue.delete), so an old instance finishing its run cannot
 *  overwrite a token that a newer one saved in the meantime. Legacy layout (`kv` = one JSON string) is converted on load.
 *  1 MB doc limit, ~7 KB per 1,000 chats seen locally. */
export class FirestoreStorage extends BaseStorage {
  #ref;
  #kv: Record<string, Storage["Value"]> = {};
  #pending = new Map<string, { del: boolean; ver: number }>(); // keys changed here and not yet written
  #ver = 0; // bumped on every change, so a write that raced with flush() is not forgotten
  constructor(fs: Firestore) {
    super();
    this.#ref = fs.collection("secrets").doc("line-storage");
  }
  async load(): Promise<this> {
    const snap = await this.#ref.get();
    const kv = snap.exists ? snap.data()?.kv : undefined;
    this.#kv = {};
    this.#pending.clear();
    if (typeof kv === "string") { // legacy: whole map as a JSON string; rewrite as a per-key map once
      this.#kv = JSON.parse(kv || "{}");
      for (const k of Object.keys(this.#kv)) this.#touch(k, false);
      await this.flush();
    } else if (kv && typeof kv === "object") {
      for (const [k, v] of Object.entries(kv as Record<string, string>)) this.#kv[k] = JSON.parse(v);
    }
    return this;
  }
  async flush(): Promise<void> {
    if (this.#pending.size === 0) return;
    const sent = [...this.#pending];
    const kv: Record<string, unknown> = {};
    for (const [k, p] of sent) kv[k] = p.del ? FieldValue.delete() : JSON.stringify(this.#kv[k]);
    // object keys are field-path segments here, so keys with dots or slashes stay literal; merge keeps every other key untouched
    await this.#ref.set({ kv, updated_at: Date.now() }, { merge: true }); // throws -> entries stay pending, the caller (or the next flush) retries
    for (const [k, p] of sent) if (this.#pending.get(k)?.ver === p.ver) this.#pending.delete(k);
  }
  async set(key: string, value: Storage["Value"]) {
    this.#kv[key] = value;
    this.#touch(key, false);
    if (EAGER.test(key)) await this.flush(); // reqseq changes on every call: it is flushed once at the end of a run instead
  }
  async get(key: string) { return this.#kv[key]; }
  async delete(key: string) { delete this.#kv[key]; this.#touch(key, true); await this.flush(); }
  async clear() { for (const k of Object.keys(this.#kv)) this.#touch(k, true); this.#kv = {}; await this.flush(); }
  #touch(key: string, del: boolean) { this.#pending.set(key, { del, ver: ++this.#ver }); }
  async migrate(storage: BaseStorage) { for (const [k, v] of Object.entries(this.#kv)) await storage.set(k, v); }
}

export async function firestoreSecrets(fs: Firestore): Promise<Secrets> {
  const storage = await new FirestoreStorage(fs).load();
  return {
    storage,
    async token() { const t = await storage.get("authToken"); return typeof t === "string" && t ? t : null; },
    flush: () => storage.flush(),
  };
}
