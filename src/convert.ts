import type { Message } from "@evex-dev/linejs-types";
import type { MessageRow } from "./db.ts";

type Decrypt = (m: Message) => Promise<Message>;

// MIDType: 0 USER, 1 ROOM, 2 GROUP (linejs returns either the name or the number)
const MID_TYPE: Record<string, string> = { "0": "USER", USER: "USER", "1": "ROOM", ROOM: "ROOM", "2": "GROUP", GROUP: "GROUP" };

export function midTypeOf(toType: unknown): string {
  return MID_TYPE[String(toType)] ?? String(toType);
}

/** The chat a message belongs to, seen from this account. */
export function chatMidOf(m: Pick<Message, "from" | "to" | "toType">, selfMid: string): string {
  if (midTypeOf(m.toType) === "USER") return m.from === selfMid ? m.to : m.from;
  return m.to;
}

function isE2ee(m: Message): boolean {
  return Boolean(m.contentMetadata?.e2eeVersion) || (m.contentType === "NONE" || m.contentType === 0) && Boolean(m.chunks?.length);
}

function b64(c: string | Uint8Array): string {
  return typeof c === "string" ? c : Buffer.from(c).toString("base64");
}

/**
 * LINE message -> DB row. Never throws on decrypt failure: the row is kept with
 * text=null and the encrypted chunks inside raw_json so it can be retried later.
 */
export async function messageToRow(
  raw: Message,
  selfMid: string,
  decrypt: Decrypt,
): Promise<{ row: MessageRow; decryptFailed: boolean }> {
  let msg: Message = { ...raw, contentMetadata: { ...raw.contentMetadata } }; // decrypt mutates; keep the original intact
  let text: string | null;
  let decryptFailed = false;
  let keepChunks = false;
  if (isE2ee(raw)) {
    try {
      msg = await decrypt(msg);
      text = msg.text ? String(msg.text) : null;
    } catch {
      decryptFailed = true;
      keepChunks = true;
      text = null;
      msg = { ...raw, contentMetadata: { ...raw.contentMetadata } };
    }
  } else {
    text = raw.text ? String(raw.text) : null;
  }
  const { chunks, ...rest } = msg;
  const stored = keepChunks && chunks ? { ...rest, chunks: chunks.map(b64) } : rest;
  const created = Number(raw.createdTime);
  return {
    decryptFailed,
    row: {
      id: String(raw.id),
      chat_mid: chatMidOf(raw, selfMid),
      sender_mid: raw.from,
      created_at: Number.isFinite(created) ? created : Date.now(),
      content_type: String(raw.contentType),
      text,
      raw_json: JSON.stringify(stored, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
    },
  };
}

/** LINE rejected our credentials (token revoked / logged out from the phone). */
export function isAuthError(e: unknown): boolean {
  const o = e as { type?: string; message?: string; data?: unknown } | null;
  const s = `${o?.type ?? ""} ${o?.message ?? ""} ${(() => { try { return JSON.stringify(o?.data ?? ""); } catch { return ""; } })()}`;
  return /AUTHENTICATION_FAILED|NOT_AUTHORIZED|NotAuthorized|LOGGED_OUT|REVOKE|INVALID_ACCESS_TOKEN|V3_TOKEN_CLIENT_LOGGED_OUT/i.test(s);
}

/** Log-safe one-liner: error class and first 120 chars of the message (LINE errors carry codes, not chat content). */
export function briefError(e: unknown): string {
  const o = e as { name?: string; message?: string } | null;
  return `${o?.name ?? "Error"}: ${String(o?.message ?? e).slice(0, 120)}`;
}
