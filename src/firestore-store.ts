// Firestore (Native mode) implementation of Store. Free tier: 20k writes + 50k reads per day, so:
//  - sync writes only new messages (2 writes each: message + chat counters) and one state doc per batch
//  - reads are bounded: list_chats is cached 60s, search scans at most MAX_SCAN newest messages
import { Firestore, FieldValue, type Query } from "@google-cloud/firestore";
import { runState } from "./db.ts";
import type { ChatSummary, DirectoryChat, MessageOut, MessageRow, SearchOut, Status, Store } from "./store.ts";

const STATE_TTL_MS = 5_000;
const LIST_TTL_MS = 60_000;

const SECRET_COLLECTION = "secrets";

export function newFirestore(): Firestore {
  return new Firestore({ projectId: process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || "demo-line", ignoreUndefinedProperties: true });
}

export { SECRET_COLLECTION };

export class FirestoreStore implements Store {
  fs: Firestore;
  maxScan: number;
  #state?: { data: Record<string, string>; at: number };
  #chatCache?: { rows: ChatDoc[]; at: number };
  #scanCache = new Map<string, { at: number; rows: MessageDoc[]; scanned: number }>();

  constructor(fs: Firestore = newFirestore(), maxScan = Number(process.env.MAX_SCAN ?? 2000)) {
    this.fs = fs;
    this.maxScan = maxScan;
  }

  // ---- state (one doc) ----
  #stateRef = () => this.fs.collection("state").doc("main");
  async #loadState(): Promise<Record<string, string>> {
    if (this.#state && Date.now() - this.#state.at < STATE_TTL_MS) return this.#state.data;
    const snap = await this.#stateRef().get();
    this.#state = { data: (snap.data() as Record<string, string> | undefined) ?? {}, at: Date.now() };
    return this.#state.data;
  }
  async getState(key: string) { return (await this.#loadState())[key] ?? null; }
  async setState(key: string, value: string) { await this.saveState({ [key]: value }); }
  async saveState(kv: Record<string, string>) {
    await this.#stateRef().set(kv, { merge: true }); // a single-doc write is atomic
    const cur = await this.#loadState();
    this.#state = { data: { ...cur, ...kv }, at: Date.now() };
  }

  // ---- chats / contacts ----
  async upsertChat(mid: string, name: string | null, type: string) {
    await this.fs.collection("chats").doc(mid).set({ ...(name ? { name } : {}), type, updated_at: Date.now() }, { merge: true });
  }
  async ensureChat(mid: string, type: string) {
    try { await this.fs.collection("chats").doc(mid).create({ type, updated_at: Date.now() }); return true; }
    catch (e) { if ((e as { code?: number }).code !== 6) throw e; return false; } // 6 = ALREADY_EXISTS
  }
  async chatName(mid: string) { return ((await this.fs.collection("chats").doc(mid).get()).data()?.name as string | undefined) ?? null; }
  async upsertContact(mid: string, displayName: string) {
    await this.fs.collection("contacts").doc(mid).set({ display_name: displayName, updated_at: Date.now() }, { merge: true });
  }
  async contactName(mid: string) { return ((await this.fs.collection("contacts").doc(mid).get()).data()?.display_name as string | undefined) ?? null; }
  async missingContacts(mids: string[]) {
    const uniq = [...new Set(mids)];
    const missing: string[] = [];
    for (let i = 0; i < uniq.length; i += 300) {
      const refs = uniq.slice(i, i + 300).map((m) => this.fs.collection("contacts").doc(m));
      const snaps = await this.fs.getAll(...refs, { fieldMask: ["updated_at"] });
      snaps.forEach((s, j) => { if (!s.exists) missing.push(uniq[i + j]); });
    }
    return missing;
  }

  // ---- messages ----
  async insertMessage(m: MessageRow) {
    const msgRef = this.fs.collection("messages").doc(m.id);
    const chatRef = this.fs.collection("chats").doc(m.chat_mid);
    return this.fs.runTransaction(async (tx) => {
      if ((await tx.get(msgRef)).exists) return false; // dedup by message id
      const chat = (await tx.get(chatRef)).data();
      tx.create(msgRef, { chat_mid: m.chat_mid, sender_mid: m.sender_mid, created_at: m.created_at, content_type: m.content_type, text: m.text, raw_json: m.raw_json, inserted_at: Date.now() });
      tx.set(chatRef, {
        last_message_at: Math.max(Number(chat?.last_message_at ?? 0), m.created_at),
        message_count: FieldValue.increment(1),
        ...(chat ? {} : { type: "UNKNOWN", updated_at: Date.now() }),
      }, { merge: true });
      return true;
    });
  }

  async #chats(): Promise<ChatDoc[]> {
    if (this.#chatCache && Date.now() - this.#chatCache.at < LIST_TTL_MS) return this.#chatCache.rows;
    const snap = await this.fs.collection("chats").get();
    const rows = snap.docs.map((d) => ({ mid: d.id, ...(d.data() as Omit<ChatDoc, "mid">) }));
    this.#chatCache = { rows, at: Date.now() };
    return rows;
  }
  async listChats(query?: string, readable?: (mid: string) => boolean): Promise<ChatSummary[]> {
    const needle = query?.toLowerCase();
    return (await this.#chats())
      .filter((c) => !readable || readable(c.mid))
      .filter((c) => !needle || (c.name ?? "").toLowerCase().includes(needle) || c.mid.toLowerCase().includes(needle))
      .sort((a, b) => (b.last_message_at ?? -1) - (a.last_message_at ?? -1))
      .slice(0, 200)
      .map((c) => ({ mid: c.mid, name: c.name ?? null, type: c.type ?? null, last_message_at: c.last_message_at ?? null, message_count: c.message_count ?? 0 }));
  }

  async listDirectory(): Promise<DirectoryChat[]> {
    return (await this.#chats())
      .map((c) => ({ mid: c.mid, name: c.name ?? null, type: c.type ?? null, last_activity_at: Math.max(c.last_activity_at ?? 0, c.last_message_at ?? 0) || null, message_count: c.message_count ?? 0, last_message_at: c.last_message_at ?? null }))
      .sort((a, b) => (b.last_activity_at ?? -1) - (a.last_activity_at ?? -1));
  }

  async touchChats(list: { mid: string; at: number }[]) {
    const newest = new Map<string, number>();
    for (const x of list) newest.set(x.mid, Math.max(newest.get(x.mid) ?? 0, x.at));
    const items = [...newest].map(([mid, at]) => ({ mid, at }));
    for (let i = 0; i < items.length; i += 100) {
      const part = items.slice(i, i + 100);
      await this.fs.runTransaction(async (tx) => {
        const refs = part.map((x) => this.fs.collection("chats").doc(x.mid));
        const snaps = await tx.getAll(...refs, { fieldMask: ["last_activity_at"] });
        snaps.forEach((snap, j) => {
          if (snap.exists && Number(snap.data()?.last_activity_at ?? 0) >= part[j].at) return;
          tx.set(refs[j], { last_activity_at: part[j].at }, { merge: true }); // upsert: the chat row may not exist yet
        });
      });
    }
    this.#chatCache = undefined;
  }

  async countMessages(mids: string[]) {
    const out: Record<string, number> = {};
    for (let i = 0; i < mids.length; i += 20) { // 20 aggregate queries at a time
      await Promise.all(mids.slice(i, i + 20).map(async (mid) => {
        out[mid] = (await this.fs.collection("messages").where("chat_mid", "==", mid).count().get()).data().count;
      }));
    }
    return out;
  }

  async purgeChatMessages(mids: string[], deadline?: number) {
    let deleted = 0;
    let finished = true;
    try {
      outer: for (const mid of mids) {
        const chatRef = this.fs.collection("chats").doc(mid);
        for (;;) {
          const snap = await this.fs.collection("messages").where("chat_mid", "==", mid).select().limit(400).get(); // keys only
          if (snap.empty) break;
          const batch = this.fs.batch();
          snap.docs.forEach((d) => batch.delete(d.ref));
          await batch.commit();
          deleted += snap.size;
          await chatRef.set({ message_count: FieldValue.increment(-snap.size) }, { merge: true }); // counters stay right if we are cut off here
          if (deadline !== undefined && Date.now() >= deadline) { finished = false; break outer; }
        }
        await chatRef.set({ message_count: 0, last_message_at: FieldValue.delete() }, { merge: true });
      }
    } finally {
      this.#chatCache = undefined;
      this.#scanCache.clear();
    }
    return { deleted, finished };
  }

  async #enrich(docs: MessageDoc[]): Promise<MessageOut[]> {
    const names = async (col: string, ids: string[], field: string) => {
      const uniq = [...new Set(ids.filter(Boolean))];
      const out = new Map<string, string>();
      for (let i = 0; i < uniq.length; i += 300) {
        const snaps = await this.fs.getAll(...uniq.slice(i, i + 300).map((id) => this.fs.collection(col).doc(id)), { fieldMask: [field] });
        for (const s of snaps) if (s.exists && s.data()?.[field]) out.set(s.id, s.data()![field] as string);
      }
      return out;
    };
    const senders = await names("contacts", docs.map((d) => d.sender_mid), "display_name");
    const chats = await names("chats", docs.map((d) => d.chat_mid), "name");
    return docs.map((d) => ({
      id: d.id, chat_mid: d.chat_mid, chat_name: chats.get(d.chat_mid) ?? null, created_at: d.created_at, sender_mid: d.sender_mid ?? null,
      sender_name: senders.get(d.sender_mid) ?? null, content_type: d.content_type ?? null, text: d.text ?? null,
    }));
  }

  #base(o: { chatMid?: string; since?: number; until?: number }): Query {
    let qy: Query = this.fs.collection("messages");
    if (o.chatMid) qy = qy.where("chat_mid", "==", o.chatMid);
    if (o.since != null) qy = qy.where("created_at", ">=", o.since);
    if (o.until != null) qy = qy.where("created_at", "<=", o.until);
    return qy.orderBy("created_at", "desc");
  }
  async #run(qy: Query): Promise<MessageDoc[]> {
    try {
      return (await qy.get()).docs.map((d) => ({ id: d.id, ...(d.data() as Omit<MessageDoc, "id">) }));
    } catch (e) {
      if ((e as { code?: number }).code === 9) throw new Error("Firestore index is still building (a few minutes after the first deploy); retry shortly.");
      throw e;
    }
  }

  async getMessages(o: { chatMid: string; since?: number; until?: number; limit: number }) {
    const docs = await this.#run(this.#base(o).limit(o.limit));
    return this.#enrich(docs.reverse());
  }

  async searchMessages(o: { keyword: string; chatMid?: string; since?: number; limit: number; readable?: (mid: string) => boolean }): Promise<SearchOut> {
    const key = `${o.chatMid ?? ""}|${o.since ?? ""}`;
    let hit = this.#scanCache.get(key);
    if (!hit || Date.now() - hit.at > LIST_TTL_MS) {
      const rows = await this.#run(this.#base(o).limit(this.maxScan));
      hit = { at: Date.now(), rows, scanned: rows.length };
      this.#scanCache.clear();
      this.#scanCache.set(key, hit);
    }
    const kw = o.keyword.toLowerCase();
    const found = hit.rows.filter((d) => (!o.readable || o.readable(d.chat_mid)) && d.text?.toLowerCase().includes(kw)).slice(0, o.limit);
    const where = `${o.chatMid ? "chat " + o.chatMid.slice(0, 8) + "..., " : "all chats, "}${o.since != null ? "since the given time, " : ""}`;
    const capped = hit.scanned >= this.maxScan;
    return {
      rows: await this.#enrich(found),
      scope: `substring match over the newest ${hit.scanned} messages (${where}newest first)${capped ? `; the ${this.maxScan}-message scan cap was reached, so older matches are NOT included: narrow with chat_mid or since` : "; the whole range was scanned"}`,
    };
  }

  async getStatus(): Promise<Status> {
    const s = await this.#loadState();
    const num = (k: string) => (s[k] == null || s[k] === "" ? null : Number(s[k]));
    return {
      ...runState(s.running_since ?? null),
      heartbeat_at: num("heartbeat"), last_message_at: num("last_message_at"), last_error: s.last_error || null,
      once: {
        last_run_at: num("last_run_at"), last_run_ms: num("last_run_ms"), ops_count: num("ops_count"), new_messages: num("new_messages"),
        last_run_gap: s.last_run_gap == null ? null : s.last_run_gap === "1", last_gap_at: num("last_gap_at"),
        talk_revision: s.talk_revision ?? null, backfill_left: (JSON.parse(s.backfill_pending || "[]") as unknown[]).length,
        next_contact_at: num("next_contact_at"),
      },
    };
  }

  async close() { await this.fs.terminate(); }
}

interface ChatDoc { mid: string; name?: string; type?: string; last_message_at?: number; last_activity_at?: number; message_count?: number }
interface MessageDoc { id: string; chat_mid: string; sender_mid: string; created_at: number; content_type?: string; text?: string | null }

