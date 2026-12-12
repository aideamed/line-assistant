// Read-only mirror of one personal LINE account. The only LINE-side write is the
// NOTIFICATION_DISABLED_WITH_SUB setting (see ensureNotifications); test/readonly.test.ts enforces that.
import { createHash } from "node:crypto";
import { Client } from "@evex-dev/linejs";
import { BaseClient } from "@evex-dev/linejs/base";
import type { Message, Operation } from "@evex-dev/linejs-types";
import { renderUnicodeCompact } from "uqr";
import { syncConfig } from "./config.ts";
import { briefError, chatMidOf, isAuthError, messageToRow, midTypeOf } from "./convert.ts";
import { openWritable } from "./db.ts";
import { FirestoreStore, newFirestore } from "./firestore-store.ts";
import { ChatGate } from "./allowlist.ts";
import { continuePurge } from "./purge.ts";
import { LastMessageTracker, syncOnce, type OnceDeps } from "./once.ts";
import { backfillPerRun, jitter, nextGap } from "./pace.ts";
import { firestoreSecrets, fileSecrets, saveTokenSoon, type Secrets } from "./secrets.ts";
import { SqliteStore, type Store } from "./store.ts";

const DEVICE = "IOSIPAD" as const;
const BACKFILL_COUNT = Number(process.env.BACKFILL_COUNT ?? 100);
export const EXIT_AUTH_REVOKED = 3;

const log = (msg: string) => console.error(`${new Date().toISOString()} ${msg}`);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const short = (mid: string) => mid.slice(0, 8);
const fingerprint = (t: string | null) => (t ? createHash("sha256").update(t).digest("hex").slice(0, 16) : "");

/** run `fn` over `items`, `n` at a time */
async function pmap<T>(items: T[], n: number, fn: (x: T) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < items.length; i += n) await Promise.all(items.slice(i, i + n).map(fn));
}

export interface Runtime { store: Store; secrets: Secrets }

/** STORE=firestore (Cloud Run, ADC) or sqlite (default; STATE_DIR, must be 700). */
export async function openRuntime(opts: { create?: boolean; store?: Store } = {}): Promise<Runtime> {
  if (process.env.STORE === "firestore") {
    const store = opts.store ?? new FirestoreStore(newFirestore());
    return { store, secrets: await firestoreSecrets((store as FirestoreStore).fs) };
  }
  const cfg = syncConfig(process.env, opts);
  return { store: opts.store ?? new SqliteStore(openWritable(cfg.dbPath)), secrets: fileSecrets(cfg) };
}

export interface LoginCallbacks { onQr(url: string): void; onPin(pin: string): void }

/** Interactive QR login; saves token + E2EE keys through rt.secrets. Returns the account name for confirmation. */
export async function performLogin(rt: Runtime, cb: LoginCallbacks): Promise<{ displayName: string; mid: string }> {
  const { storage } = rt.secrets;
  const base = new BaseClient({ device: DEVICE, storage });
  base.on("update:authtoken", (t) => saveTokenSoon(storage, t, log));
  base.on("qrcall", cb.onQr);
  base.on("pincall", cb.onPin);
  await base.loginProcess.login({ qr: true });
  if (!base.authToken) throw new Error("login finished without an auth token");
  // the stored profile is bound to the token fingerprint, so a new token never reuses an older account's mid
  await storage.set("authToken", base.authToken);
  await rt.secrets.flush();
  // empty next_contact_at / notif_checked_at = contact and check on the next run
  await rt.store.saveState({ last_error: "", logged_in: "1", next_contact_at: "", notif_checked_at: "", ...profileState(base) });
  return { displayName: base.profile?.displayName ?? "(unknown)", mid: base.profile?.mid ?? "" };
}

/** `sync login`: terminal QR. */
export async function login(): Promise<void> {
  const rt = await openRuntime({ create: true });
  const r = await performLogin(rt, {
    onQr: (url) => console.error(`\n${renderUnicodeCompact(url, { ecc: "M", border: 2 })}\nScan with LINE (Settings > Devices / QR) or open:\n${url}\n`),
    onPin: (pin) => console.error(`Enter this PIN in the LINE app: ${pin}\n`),
  });
  console.error(`Logged in as: ${r.displayName}  (mid ${short(r.mid)}...)`);
  console.error("Saved. Now start the sync.");
  await rt.store.close();
}

/** own profile kept in state, bound to the token it was read with */
const profileState = (base: BaseClient) => ({
  profile_mid: base.profile?.mid ?? "", profile_name: base.profile?.displayName ?? "", profile_fp: fingerprint(base.authToken ?? null),
});

/** Restore the session from the saved token. With a stored profile for THIS token there is no getProfile call: the first
 *  real request (talk.sync) is what tells us whether LINE still accepts it. Otherwise (new or refreshed token) getProfile once. */
async function connectSaved(rt: Runtime): Promise<{ base: BaseClient; client: Client }> {
  const token = await rt.secrets.token();
  if (!token) throw Object.assign(new Error("no saved token; run `sync login`"), { type: "NotAuthorized" });
  const base = new BaseClient({ device: DEVICE, storage: rt.secrets.storage });
  base.on("update:authtoken", (t) => saveTokenSoon(base.storage, t, log));
  const st = rt.store;
  const [mid, name, fp] = [await st.getState("profile_mid"), await st.getState("profile_name"), await st.getState("profile_fp")];
  const known = !!mid && !!name && fp === fingerprint(token);
  if (known) base.profile = { mid, displayName: name } as NonNullable<BaseClient["profile"]>;
  await base.loginProcess.login({ authToken: token, skipCheck: known });
  if (!known) await st.saveState(profileState(base));
  return { base, client: new Client(base) };
}

async function markRevoked(rt: Runtime): Promise<number> {
  await rt.store.saveState({ last_error: "AUTH_REVOKED", logged_in: "0", revoked_token_fp: fingerprint(await rt.secrets.token()) });
  log("AUTH_REVOKED: LINE no longer accepts the saved credentials; run `sync login` again");
  return EXIT_AUTH_REVOKED;
}

/** revoked and nobody re-logged in since */
async function stillRevoked(rt: Runtime): Promise<boolean> {
  return (await rt.store.getState("last_error")) === "AUTH_REVOKED" &&
    fingerprint(await rt.secrets.token()) === ((await rt.store.getState("revoked_token_fp")) ?? "");
}

async function ensureNotifications(base: BaseClient): Promise<void> {
  const get = async () => {
    const s = await base.talk.getSettingsAttributes2({ attributesToRetrieve: ["NOTIFICATION_DISABLED_WITH_SUB"] });
    return s.notificationDisabledWithSub === true;
  };
  if (!(await get())) {
    log("notificationDisabledWithSub=false (ok)");
    return;
  }
  await base.talk.updateSettingsAttributes2({
    reqSeq: await base.getReqseq(),
    settings: { notificationDisabledWithSub: false },
    attributesToUpdate: ["NOTIFICATION_DISABLED_WITH_SUB"],
  });
  log(`notificationDisabledWithSub was true, set to false, read back: ${await get()}`);
}

async function listBoxIds(base: BaseClient): Promise<string[]> {
  const ids = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const res = await base.talk.getMessageBoxes({
      messageBoxListRequest: {
        ...(cursor ? { minChatId: cursor } : {}),
        messageBoxCountLimit: 100,
        activeOnly: false,
        lastMessagesPerMessageBoxCount: 0,
        withUnreadCount: false,
        unreadOnly: false,
      },
    });
    const pageIds = (res.messageBoxes ?? []).map((b) => b.id);
    const before = ids.size;
    pageIds.forEach((i) => ids.add(i));
    if (!res.hasNext || ids.size === before) break; // ponytail: paging by minChatId is unverified against a live account; guard against loops
    cursor = pageIds.toSorted().at(-1);
  }
  return [...ids];
}

/** Per-run bookkeeping so that names are resolved once, only for what this run actually saw. */
export interface Ctx { st: Store; base: BaseClient; knownChats: Set<string>; senders: Set<string>; last: LastMessageTracker; gate: ChatGate }
export const newCtx = (st: Store, base: BaseClient): Ctx => ({ st, base, knownChats: new Set(), senders: new Set(), last: new LastMessageTracker(st), gate: new ChatGate(st) });

async function resolveNames(base: BaseClient, st: Store, mids: string[]): Promise<void> {
  const todo = await st.missingContacts([...new Set(mids)].filter((m) => m.startsWith("u")));
  const put = async (r: { targetUserMid: string; targetProfileDetail?: { profileName?: string } }) => {
    if (r.targetProfileDetail?.profileName) await st.upsertContact(r.targetUserMid, r.targetProfileDetail.profileName);
  };
  for (let i = 0; i < todo.length; i += 100) {
    const batch = todo.slice(i, i + 100);
    try {
      for (const r of (await base.relation.getContactsV3({ mids: batch })).responses) await put(r);
    } catch (e) {
      if (isAuthError(e)) throw e;
      for (const mid of batch.slice(0, 50)) {
        try {
          for (const r of (await base.relation.getContactsV3({ mids: [mid] })).responses) await put(r);
        } catch (e2) {
          if (isAuthError(e2)) throw e2;
        }
      }
    }
  }
}

/** chats + contacts. Returns the chat mids to backfill. */
async function syncDirectory(client: Client, st: Store): Promise<string[]> {
  const base = client.base;
  const self = base.profile!;
  await st.upsertContact(self.mid, self.displayName);
  const friends = (await client.fetchUsers()).filter((u) => u.raw.targetProfileDetail?.profileName);
  await pmap(friends, 20, (u) => st.upsertContact(u.mid, u.raw.targetProfileDetail.profileName));
  const chats = new Map<string, string>(); // mid -> type
  const groups = await client.fetchJoinedChats();
  await pmap(groups, 20, (c) => st.upsertChat(c.mid, c.name || null, "GROUP"));
  groups.forEach((c) => chats.set(c.mid, "GROUP"));
  for (const id of await listBoxIds(base)) {
    if (!chats.has(id)) chats.set(id, id.startsWith("u") ? "USER" : id.startsWith("r") ? "ROOM" : "GROUP");
  }
  await resolveNames(base, st, [...chats.keys()]);
  await pmap([...chats].filter(([, type]) => type !== "GROUP"), 20, async ([mid, type]) => st.upsertChat(mid, await st.contactName(mid), type));
  log(`directory: chats=${chats.size} friends=${friends.length}`);
  return [...chats.keys()];
}

/** Stores a message only when its chat is on the allowlist. Other chats are never decrypted or stored: only the chat row and its last activity time are kept. */
export async function storeMessage(ctx: Ctx, raw: Message) {
  // copy first and synchronously: listen() decrypts the same object in place
  const snap = { ...raw, contentMetadata: { ...raw.contentMetadata } } as Message;
  const chatMid = chatMidOf(snap, ctx.base.profile!.mid);
  let firstSeen = false;
  if (!ctx.knownChats.has(chatMid)) {
    firstSeen = await ctx.st.ensureChat(chatMid, midTypeOf(snap.toType)); // true only the very first time this chat is ever seen
    ctx.knownChats.add(chatMid);
  }
  if (!(await ctx.gate.allowed(chatMid))) {
    const t = Number(snap.createdTime);
    ctx.gate.noteActivity(chatMid, Number.isFinite(t) ? t : Date.now());
    return { isNew: false, decryptFailed: false, skipped: true, firstSeen, chatMid, row: undefined };
  }
  const { row, decryptFailed } = await messageToRow(snap, ctx.base.profile!.mid, (m) => ctx.base.e2ee.decryptE2EEMessage(m));
  const isNew = await ctx.st.insertMessage(row);
  if (isNew) {
    ctx.senders.add(row.sender_mid);
    await ctx.last.note(row.created_at); // written with the next batch / heartbeat save, not per message
  }
  return { isNew, decryptFailed, skipped: false, firstSeen, chatMid, row };
}

async function backfillChat(ctx: Ctx, mid: string): Promise<{ added: number; undecrypted: number }> {
  let added = 0, undecrypted = 0;
  if (!(await ctx.gate.allowed(mid))) return { added, undecrypted }; // queued earlier, removed from the list since
  const msgs = await ctx.base.talk.getRecentMessagesV2({ messageBoxId: mid, messagesCount: BACKFILL_COUNT });
  for (const m of msgs) {
    const r = await storeMessage(ctx, m);
    if (r.isNew) added++;
    if (r.decryptFailed) undecrypted++;
  }
  return { added, undecrypted };
}

async function backfill(ctx: Ctx, chatMids: string[]): Promise<void> {
  let added = 0, undecrypted = 0, failedChats = 0;
  for (const mid of chatMids) {
    try {
      const r = await backfillChat(ctx, mid);
      added += r.added;
      undecrypted += r.undecrypted;
    } catch (e) {
      if (isAuthError(e)) throw e;
      failedChats++;
      log(`backfill ${short(mid)} failed: ${briefError(e)}`);
    }
    await sleep(150);
  }
  await resolveNames(ctx.base, ctx.st, [...ctx.senders]);
  log(`backfill: chats=${chatMids.length} new=${added} undecryptable=${undecrypted} failedChats=${failedChats}`);
}

/** Resolves never; rejects when the connection should be rebuilt (or auth is gone). */
function listenUntilFailure(ctx: Ctx, client: Client, stopped: () => boolean): Promise<void> {
  const { st, base } = ctx;
  const ac = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let chain: Promise<unknown> = Promise.resolve();
  let received = 0, undecryptable = 0, pusherErrors = 0;
  return new Promise<void>((_resolve, reject) => {
    base.on("end", () => reject(Object.assign(new Error("session ended (NOT_AUTHORIZED_DEVICE)"), { type: "NotAuthorized" })));
    base.on("log", ({ type }) => {
      if (type === "LegyPusherError_cannot_init") reject(new Error("push connection could not be established"));
      else if (type === "LegyPusherError") pusherErrors++; // pusher reconnects by itself; decrypt failures inside listen() also land here
    });
    client.on("event", (ev: Operation) => {
      if (ev.type !== "SEND_MESSAGE" && ev.type !== "RECEIVE_MESSAGE") return;
      // storeMessage copies the message synchronously before listen() decrypts the same object in place
      const p = storeMessage(ctx, ev.message);
      chain = chain.then(() => p).then(async (r) => {
        received++;
        if (r.decryptFailed) undecryptable++;
        if (r.isNew && r.row) await resolveNames(base, st, [r.row.sender_mid]);
      }).catch((e) => {
        if (isAuthError(e)) reject(e);
        else log(`event store failed: ${briefError(e)}`);
      });
    });
    client.listen({ talk: true, square: false, signal: ac.signal });
    log("listening (talk only)");
    let fails = 0;
    timer = setInterval(async () => {
      if (stopped()) return reject(new Error("stopping"));
      try {
        await base.talk.getProfile(); // watchdog: confirms the token still works and LINE is reachable
        fails = 0;
        await ctx.gate.flush().catch((e) => log(`activity flush failed (kept for the next heartbeat): ${briefError(e)}`)); // must not count as a watchdog failure
        await st.saveState({ heartbeat: String(Date.now()), ...ctx.last.take() });
        log(`heartbeat received=${received} undecryptable=${undecryptable} pusherErrors=${pusherErrors}`);
        received = undecryptable = pusherErrors = 0;
      } catch (e) {
        if (isAuthError(e) || ++fails >= 3) reject(e);
        else log(`watchdog failed (${fails}/3): ${briefError(e)}`);
      }
    }, 60_000);
  }).finally(async () => {
    clearInterval(timer);
    ac.abort();
    await ctx.gate.flush().catch(() => {});
    const rest = ctx.last.take();
    if (Object.keys(rest).length) await st.saveState(rest).catch(() => {}); // last_message_at is informational; do not mask the real error
  });
}

/** `sync run`: login from storage -> notification check -> directory -> backfill -> listen, with backoff reconnect. */
export async function run(): Promise<number> {
  const rt = await openRuntime();
  const { store: st } = rt;
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  // after AUTH_REVOKED do not touch LINE until the stored token differs from the revoked one (manual re-login)
  while (!stopping && (await stillRevoked(rt))) {
    log("AUTH_REVOKED: waiting for a manual `sync login` (no LINE traffic)");
    await st.setState("heartbeat", String(Date.now()));
    await sleep(30_000);
  }

  let backoff = 5_000;
  while (!stopping) {
    try {
      const { base, client } = await connectSaved(rt);
      log(`logged in as mid ${short(base.profile!.mid)}...`);
      await st.setState("last_error", "");
      await ensureNotifications(base);
      const ctx = newCtx(st, base);
      await backfill(ctx, await ctx.gate.filter(await syncDirectory(client, st)));
      await ctx.gate.flush().catch((e) => log(`activity flush failed (kept for later): ${briefError(e)}`));
      await st.saveState({ heartbeat: String(Date.now()), ...ctx.last.take() });
      backoff = 5_000;
      await listenUntilFailure(ctx, client, () => stopping);
    } catch (e) {
      if (stopping) break;
      if (isAuthError(e) || (e as { type?: string })?.type === "NotAuthorized") {
        const code = await markRevoked(rt);
        await st.close();
        return code;
      }
      await st.setState("last_error", briefError(e));
      log(`error: ${briefError(e)}; reconnect in ${backoff / 1000}s`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 300_000);
    } finally {
      await rt.secrets.flush();
    }
  }
  await st.close();
  return 0;
}

/** One bounded catch-up pass (<= 50s). Returns 0 ok, 1 error, 3 AUTH_REVOKED. Used by `sync once` and POST /tasks/sync. */
export async function runOnce(rt: Runtime, startedAt = Date.now(), rand: () => number = Math.random, o: { paced?: boolean } = {}): Promise<number> {
  const paced = o.paced ?? true;
  let setRunning = false;
  const { store: st } = rt;
  try {
    // finish an interrupted purge of unreadable chats first (needs no LINE access), within a slice of this run's budget
    await continuePurge(st, { deadline: startedAt + 15_000 }).catch((e) => log(`purge failed (retried next run): ${briefError(e)}`));
    if (await stillRevoked(rt)) {
      log("AUTH_REVOKED: waiting for a manual login (no LINE traffic)");
      return EXIT_AUTH_REVOKED;
    }
    const next = Number(await st.getState("next_contact_at")) || 0;
    if (paced && Date.now() < next) {
      // the service is alive, it just is not LINE's turn yet; a failed write here must not replace the real last_error
      await st.setState("heartbeat", String(Date.now())).catch((e) => log(`heartbeat write failed: ${briefError(e)}`));
      log(`paced: next LINE contact ${new Date(next).toISOString()} (no LINE traffic)`);
      return 0;
    }
    if (paced && next) { // not right after a login (the login page is waiting) and not for the CLI
      await st.setState("running_since", new Date().toISOString()); // sync_status shows the run while it waits (the server already answers busy)
      setRunning = true; // cleared in finally if we fail before syncOnce takes over
      await sleep(jitter(rand));
      startedAt = Date.now();
    }
    // set before contacting: an error then waits for the next slot instead of retrying every minute
    await st.setState("next_contact_at", String(Date.now() + nextGap(Date.now(), rand)));
    const { base, client } = await connectSaved(rt);
    log(`connected as mid ${short(base.profile!.mid)}...`);
    if ((await st.getState("logged_in")) !== "1") await st.saveState({ logged_in: "1" }); // flag backfill for deployments made before it existed
    if (Number(await st.getState("notif_checked_at") || 0) < Date.now() - 86_400_000) {
      // at most once a day: polling can flip the phone's push setting back; also picks up a changed display name.
      // A failure here must not stop the sync: log it and try again tomorrow.
      try {
        await ensureNotifications(base);
        base.profile = await base.talk.getProfile();
        await st.saveState(profileState(base));
      } catch (e) {
        if (isAuthError(e)) throw e;
        log(`daily check failed (retried tomorrow): ${briefError(e)}`);
      }
      await st.setState("notif_checked_at", String(Date.now()));
    }
    const ctx = newCtx(st, base);
    const deps: OnceDeps = {
      sync: (o) => base.talk.sync(o) as never,
      storeMessage: async (raw) => {
        const r = await storeMessage(ctx, raw);
        return { isNew: r.isNew, decryptFailed: r.decryptFailed, chatMid: r.chatMid, skipped: r.skipped, firstSeen: r.firstSeen };
      },
      onChatEvent: async (mid) => {
        try {
          const c = await client.getChat(mid);
          await st.upsertChat(c.mid, c.name || null, "GROUP");
        } catch (e) {
          if (isAuthError(e)) throw e;
          log(`chat refresh ${short(mid)} failed: ${briefError(e)}`);
        }
      },
      listChats: async () => ctx.gate.filter(await syncDirectory(client, st)), // only allowed chats are queued for backfill
      backfillChat: async (mid) => ({ added: (await backfillChat(ctx, mid)).added }),
      fillNames: async (mids) => {
        for (const mid of mids) {
          if (await st.chatName(mid)) continue;
          if (mid.startsWith("u")) {
            await resolveNames(base, st, [mid]);
            const n = await st.contactName(mid);
            if (n) await st.upsertChat(mid, n, "USER");
          } else {
            try { await st.upsertChat(mid, (await client.getChat(mid)).name || null, "GROUP"); } catch (e) { if (isAuthError(e)) throw e; }
          }
        }
      },
      beforeSave: () => ctx.gate.flush(),
      extraState: () => ctx.last.take(),
      now: Date.now,
      log,
    };
    const r = await syncOnce(st, deps, { startedAt, backfillPerRun: backfillPerRun(rand) });
    await resolveNames(base, st, [...ctx.senders]);
    log(`once: ops=${r.opsCount} new=${r.newMessages} undecryptable=${r.undecryptable} firstRun=${r.firstRun} gap=${r.gap} backfilled=${r.backfilled} backfillLeft=${r.backfillLeft} truncated=${r.truncated} ms=${r.ms}`);
    return 0;
  } catch (e) {
    if (isAuthError(e) || (e as { type?: string })?.type === "NotAuthorized") return markRevoked(rt);
    await st.setState("last_error", briefError(e));
    log(`error: ${briefError(e)}`);
    return 1;
  } finally {
    if (setRunning) await st.setState("running_since", "").catch(() => {}); // syncOnce clears it too; this covers failures before it
    await rt.secrets.flush();
  }
}

/** `sync once` CLI. */
export async function once(): Promise<number> {
  const rt = await openRuntime();
  // manual run: contact LINE now. From cron set SYNC_PACED=1, otherwise cron gives LINE a fixed rhythm.
  try { return await runOnce(rt, Date.now(), Math.random, { paced: process.env.SYNC_PACED === "1" }); } finally { await rt.store.close(); }
}
