// `sync once`: one bounded catch-up pass driven by LINE's own operation revision. No linejs import here:
// everything LINE-facing comes in through OnceDeps, so the progress logic is testable with fakes.
import type { Message } from "@evex-dev/linejs-types";
import { isAuthError } from "./convert.ts";
import type { Store } from "./store.ts";

type Rev = number | bigint;

export interface SyncOp { type: string | number; revision: Rev; param1?: string; message?: Message }
export interface SyncRes {
  operationResponse?: {
    operations?: SyncOp[];
    hasMoreOps?: boolean;
    globalEvents?: { lastRevision?: Rev };
    individualEvents?: { lastRevision?: Rev };
  };
  fullSyncResponse?: { nextRevision?: Rev };
}

export interface OnceDeps {
  sync(o: { revision: Rev; globalRev: Rev; individualRev: Rev; limit: number; timeout: number }): Promise<SyncRes>;
  /** decrypt + INSERT OR IGNORE. Must have written to the DB when it resolves. */
  storeMessage(raw: Message): Promise<{ isNew: boolean; decryptFailed: boolean; chatMid: string; skipped?: boolean; firstSeen?: boolean }>;
  /** group created / renamed / joined: refresh that chat's row */
  onChatEvent(chatMid: string): Promise<void>;
  /** chats + contacts directory refresh; returns every chat mid to backfill */
  listChats(): Promise<string[]>;
  backfillChat(mid: string): Promise<{ added: number }>;
  /** resolve names for chats first seen through messages */
  fillNames(chatMids: string[]): Promise<void>;
  /** runs before each progress save (writes the last-activity times of chats that are not stored) */
  beforeSave?(): Promise<void>;
  /** extra state to write together with each batch's saveState (e.g. last_message_at); called once per save */
  extraState?(): Record<string, string>;
  now(): number;
  log(msg: string): void;
}

/** Newest stored message time, kept in memory; written with the batch's state save instead of once per message. */
export class LastMessageTracker {
  #max = 0;
  #saved: number | undefined;
  #st;
  constructor(st: Store) { this.#st = st; }
  async note(createdAt: number): Promise<void> {
    this.#saved ??= Number((await this.#st.getState("last_message_at")) ?? 0) || 0; // one read per run
    if (createdAt > this.#max) this.#max = createdAt;
  }
  /** the state patch to write now ({} when nothing newer than what is stored) */
  take(): Record<string, string> {
    if (this.#saved === undefined || this.#max <= this.#saved) return {};
    this.#saved = this.#max;
    return { last_message_at: String(this.#max) };
  }
}

export interface OnceResult {
  opsCount: number; newMessages: number; undecryptable: number; gap: boolean; firstRun: boolean;
  backfilled: number; backfillLeft: number; truncated: boolean; ms: number;
}

const MSG_OPS = new Set(["SEND_MESSAGE", "RECEIVE_MESSAGE", "25", "26"]);
const CHAT_OPS = new Set(["CREATE_CHAT", "UPDATE_CHAT", "NOTIFIED_UPDATE_CHAT", "NOTIFIED_INVITE_INTO_CHAT", "NOTIFIED_ACCEPT_CHAT_INVITATION", "120", "121", "122", "124", "130"]);

const big = (v: string | null): bigint => (v ? BigInt(v) : 0n);
const maxRev = (a: bigint, b: Rev | undefined): bigint => (b != null && BigInt(b) > a ? BigInt(b) : a);

async function syncOnceInner(st: Store, deps: OnceDeps, opts: { startedAt?: number; budgetMs?: number; backfillConcurrency?: number; backfillPerRun?: number } = {}): Promise<OnceResult> {
  const startedAt = opts.startedAt ?? deps.now();
  const deadline = startedAt + (opts.budgetMs ?? 50_000);
  const left = () => deadline - deps.now();

  const saved = await st.getState("talk_revision");
  const firstRun = saved == null;
  let revision = big(saved);
  let globalRev = big(await st.getState("talk_global_rev"));
  let individualRev = big(await st.getState("talk_individual_rev"));
  const r: OnceResult = { opsCount: 0, newMessages: 0, undecryptable: 0, gap: false, firstRun, backfilled: 0, backfillLeft: 0, truncated: false, ms: 0 };
  const unnamed = new Set<string>();
  let wantFull = (await st.getState("backfill_requested")) === "1";
  // last-activity times are informational: a failed write must never stop the sync; they stay in memory and go out with the next save
  const flushActivity = async () => {
    try { await deps.beforeSave?.(); } catch (e) { deps.log(`activity flush failed (kept for the next save): ${(e as Error)?.name ?? "Error"}`); }
  };

  for (let i = 0; i < 1000; i++) {
    if (left() <= 0) { r.truncated = true; break; }
    let res: SyncRes;
    try {
      res = await deps.sync({ revision, globalRev, individualRev, limit: 100, timeout: Math.min(left(), firstRun ? 20_000 : 8_000) });
    } catch (e) {
      // LINE long-polls when nothing is new: once we have a cursor, a timeout just means "nothing new"
      if ((i > 0 || !firstRun) && ["TimeoutError", "AbortError"].includes((e as Error).name)) break;
      throw e;
    }
    const full = res.fullSyncResponse;
    const ops = res.operationResponse?.operations ?? [];
    if (full) {
      // server asks for a full resync (or this is our first call): restart from its revision, backfill every chat later
      if (!firstRun) { r.gap = true; deps.log("gap: server requested a full resync"); }
      revision = maxRev(revision, full.nextRevision);
      wantFull = true;
    }
    globalRev = maxRev(globalRev, res.operationResponse?.globalEvents?.lastRevision);
    individualRev = maxRev(individualRev, res.operationResponse?.individualEvents?.lastRevision);

    for (const op of ops) {
      const t = String(op.type);
      if (MSG_OPS.has(t) && op.message) {
        const m = await deps.storeMessage(op.message); // data first ...
        if (m.isNew) r.newMessages++;
        // a chat first seen through a message needs its name once (the settings page lists it); chats we do not store are NOT retried every run
        if (m.isNew || m.firstSeen) unnamed.add(m.chatMid);
        if (m.decryptFailed) r.undecryptable++;
      } else if (CHAT_OPS.has(t) && op.param1) {
        await deps.onChatEvent(op.param1);
      }
      revision = maxRev(revision, op.revision);
    }
    r.opsCount += ops.length;

    // ... then progress, for the whole batch. A crash before this line just re-fetches the batch (dedup by message id).
    await flushActivity();
    await st.saveState({
      talk_revision: String(revision), talk_global_rev: String(globalRev), talk_individual_rev: String(individualRev),
      ...(wantFull ? { backfill_requested: "1" } : {}),
      ...(r.gap ? { last_gap_at: String(deps.now()) } : {}),
      ...deps.extraState?.(),
    });
    if (!ops.length && !full) break; // nothing new
  }

  if (unnamed.size) await deps.fillNames([...unnamed]);

  if (wantFull) {
    const chats = await deps.listChats();
    await st.saveState({ backfill_pending: JSON.stringify(chats), backfill_requested: "0" });
  }
  // backfill queue survives across runs, so a big first run finishes over several invocations
  const pending: string[] = JSON.parse((await st.getState("backfill_pending")) || "[]");
  // a few chats per run, one at a time: a burst of history requests from a new device stands out
  const conc = opts.backfillConcurrency ?? 1;
  let budget = opts.backfillPerRun ?? 15;
  while (pending.length && left() > 0 && budget > 0) {
    const batch = pending.slice(0, Math.min(conc, budget));
    budget -= batch.length;
    await Promise.all(batch.map(async (mid) => {
      try {
        r.newMessages += (await deps.backfillChat(mid)).added;
      } catch (e) {
        deps.log(`backfill ${mid.slice(0, 8)} failed: ${(e as Error).name}`);
        if (isAuthError(e)) throw e;
      }
    }));
    pending.splice(0, batch.length);
    r.backfilled += batch.length;
    await flushActivity();
    await st.saveState({ backfill_pending: JSON.stringify(pending), heartbeat: String(deps.now()), ...deps.extraState?.() }); // one write per batch, not per chat
  }
  r.backfillLeft = pending.length;
  if (pending.length) r.truncated = true;

  r.ms = deps.now() - startedAt;
  await flushActivity();
  await st.saveState({
    last_run_at: String(deps.now()), last_run_ms: String(r.ms), ops_count: String(r.opsCount),
    new_messages: String(r.newMessages), last_run_gap: r.gap ? "1" : "0", heartbeat: String(deps.now()), last_error: "",
    ...deps.extraState?.(),
  });
  return r;
}

/** Marks the run as in progress (state `running_since`, ISO) and always clears it, on success or exception. */
export async function syncOnce(st: Store, deps: OnceDeps, opts: Parameters<typeof syncOnceInner>[2] = {}): Promise<OnceResult> {
  await st.setState("running_since", new Date(opts.startedAt ?? deps.now()).toISOString());
  try {
    return await syncOnceInner(st, deps, opts);
  } finally {
    await st.setState("running_since", "").catch(() => {}); // a failed clear must not mask the real error; the 6-minute stale rule covers it
  }
}
