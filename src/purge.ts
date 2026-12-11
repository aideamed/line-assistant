// Resumable deletion of stored messages of chats that are no longer readable. State `purge_pending` = JSON array of chat mids still to delete.
// Called by the settings save (within its time budget) and at the start of every sync run (within the run's budget); an interrupted purge
// just continues the next time. The MCP layer already hides these chats, so a pending purge never exposes anything.
import { readPolicy } from "./allowlist.ts";
import type { Store } from "./store.ts";

export async function readPurgePending(st: Pick<Store, "getState">): Promise<string[]> {
  try {
    const v = JSON.parse((await st.getState("purge_pending")) || "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch { return []; }
}

/** Delete chat by chat until `deadline`; the list is rewritten after every finished chat. Chats that became readable again are dropped from it, not deleted. */
export async function continuePurge(st: Store, o: { deadline: number }): Promise<{ deleted: number; left: number }> {
  const raw = await readPurgePending(st);
  if (!raw.length) return { deleted: 0, left: 0 };
  const policy = await readPolicy(st);
  let pending = raw.filter((m) => !policy.readable(m));
  if (pending.length !== raw.length) await st.setState("purge_pending", JSON.stringify(pending));
  let deleted = 0;
  while (pending.length && Date.now() < o.deadline) {
    const r = await st.purgeChatMessages([pending[0]], o.deadline);
    deleted += r.deleted;
    if (!r.finished) break;
    pending = pending.slice(1);
    await st.setState("purge_pending", JSON.stringify(pending));
  }
  return { deleted, left: pending.length };
}
