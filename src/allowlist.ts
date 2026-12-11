// Which chats the AI may read. State: `allowlist` = JSON array of the ticked chat mids (the key keeps its name so deployments made before
// modes existed keep working), `allowlist_saved_at`, and `list_mode`:
//   allow (default when missing)  ticked chats are readable, every other chat (new ones too) is not   -> empty list = nothing readable
//   deny                          ticked chats are NOT readable, every other chat (new ones too) is    -> empty list = everything readable
// EVERY readable-or-not decision (sync layer, backfill queue, MCP tools, purge plan, status counts) goes through isReadable() below.
// The list and mode are changed ONLY by the settings page (server.ts), never by an MCP tool:
// chat content can contain text that tries to instruct the AI, and a tool that edits the list would let that text widen its own access.
import type { Store } from "./store.ts";

export const NO_ALLOWLIST_HINT = "尚未設定可讀聊天室，請到設定頁勾選";

export async function readAllowlist(st: Pick<Store, "getState">): Promise<string[]> {
  try {
    const v = JSON.parse((await st.getState("allowlist")) || "[]");
    return Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && x !== ""))] : [];
  } catch { return []; }
}

export type ListMode = "allow" | "deny";

/** the one rule: allow mode = only ticked chats; deny mode = everything except ticked chats */
export function isReadable(mid: string, mode: ListMode, set: ReadonlySet<string>): boolean {
  return mode === "deny" ? !set.has(mid) : set.has(mid);
}

export interface Policy {
  mode: ListMode;
  list: string[]; // the ticked chats
  readable(mid: string): boolean;
  /** allow mode with nothing ticked: the AI is told to open the settings page */
  unset: boolean;
}

export function policyOf(mode: ListMode, list: string[]): Policy {
  const set = new Set(list);
  return { mode, list, readable: (mid) => isReadable(mid, mode, set), unset: mode === "allow" && !list.length };
}

export async function readListMode(st: Pick<Store, "getState">): Promise<ListMode> {
  return (await st.getState("list_mode")) === "deny" ? "deny" : "allow";
}

export async function readPolicy(st: Pick<Store, "getState">): Promise<Policy> {
  return policyOf(await readListMode(st), await readAllowlist(st));
}

export async function writeAllowlist(st: Pick<Store, "saveState">, mids: string[], now = Date.now(), mode: ListMode = "allow"): Promise<void> {
  await st.saveState({ allowlist: JSON.stringify([...new Set(mids)]), allowlist_saved_at: String(now), list_mode: mode });
}

const MEMO_MS = 5_000;

/** Sync-side view of the policy: memoised for a few seconds, and it collects "last activity" of chats we do not store. */
export class ChatGate {
  #st;
  #policy?: { at: number; p: Policy };
  #activity = new Map<string, number>();
  constructor(st: Store) { this.#st = st; }
  async allowed(mid: string): Promise<boolean> {
    if (!this.#policy || Date.now() - this.#policy.at > MEMO_MS) this.#policy = { at: Date.now(), p: await readPolicy(this.#st) };
    return this.#policy.p.readable(mid);
  }
  /** keep only the readable chats (backfill queue) */
  async filter(mids: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const m of mids) if (await this.allowed(m)) out.push(m);
    return out;
  }
  /** a message arrived in a chat that is not stored: remember when (the content is not kept) */
  noteActivity(mid: string, at: number): void {
    if (at > (this.#activity.get(mid) ?? 0)) this.#activity.set(mid, at);
  }
  async flush(): Promise<void> {
    if (!this.#activity.size) return;
    const items = [...this.#activity].map(([mid, at]) => ({ mid, at }));
    await this.#st.touchChats(items);
    this.#activity.clear();
  }
}
