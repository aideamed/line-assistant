// Cloud Run entry: one process serves the scheduler hook, the MCP endpoints and the login page.
// linejs is only loaded (dynamic import in main.ts) for the routes that need it; MCP reads the store only.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { renderSVG, renderUnicodeCompact } from "uqr";
import { serveMcp, tokenOk } from "./mcp.ts";
import { briefError } from "./convert.ts"; // type-only dependency on linejs
import { fmtTime } from "./db.ts";
import { handleSettings } from "./settings.ts";
import type { Store } from "./store.ts";

export interface AppDeps {
  store: Store;
  secrets: { syncSecret: string; mcpToken: string; mcpPathSecret: string; loginSecret: string };
  /** one bounded catch-up pass; resolves with the exit code of `sync once` (0 ok, 1 error, 3 auth revoked) */
  runSync(): Promise<number>;
  /** QR login; resolves when the phone has confirmed */
  login(cb: { onQr(url: string): void; onPin(pin: string): void }): Promise<{ displayName: string }>;
}

const sha = (s: string) => createHash("sha256").update(s).digest();
export const safeEq = (a: string | undefined, b: string) => a != null && timingSafeEqual(sha(a), sha(b));

export function checkSecrets(s: AppDeps["secrets"]): void {
  for (const [k, v] of Object.entries(s)) if (!v || v.length < 24) throw new Error(`${k} must be set and at least 24 characters`);
}

const reply = (res: ServerResponse, code: number, body = "", type = "text/plain; charset=utf-8", extra: Record<string, string> = {}) =>
  res.writeHead(code, { "content-type": type, "cache-control": "no-store", ...extra }).end(body);

const FRESH_MS = 15 * 60_000;

/** Logged in? Flag "1" = yes, "0" = revoked. No flag (deployed before the flag existed): yes if not revoked and the sync heartbeat is fresh. */
export async function isLoggedIn(store: Store, now = Date.now()): Promise<boolean> {
  const flag = await store.getState("logged_in");
  if (flag === "1") return true;
  if (flag === "0" || (await store.getState("last_error")) === "AUTH_REVOKED") return false;
  const hb = Number(await store.getState("heartbeat")) || 0;
  return now - hb <= FRESH_MS;
}

export function createApp(d: AppDeps): Server {
  checkSecrets(d.secrets);
  let syncing = false;
  let loggingIn = false;
  let savingSettings = false;

  const handleSync = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST" || !safeEq(req.headers["x-sync-secret"] as string | undefined, d.secrets.syncSecret)) return reply(res, 403, "forbidden");
    if (syncing || loggingIn || savingSettings) return reply(res, 409, JSON.stringify({ ok: false, busy: true }), "application/json");
    syncing = true;
    const t = Date.now();
    try {
      const exit = await d.runSync(); // CPU is only allocated while this request is open, so everything happens inside it
      reply(res, exit === 1 ? 500 : 200, JSON.stringify({ ok: exit === 0, exit, ms: Date.now() - t }), "application/json");
    } finally { syncing = false; }
  };

  const handleLogin = async (req: IncomingMessage, res: ServerResponse, rest: string) => {
    if (req.method !== "GET") return reply(res, 405);
    if (rest === "") return reply(res, 200, LOGIN_HTML, "text/html; charset=utf-8");
    if (rest !== "/events") return reply(res, 404);
    if (syncing || loggingIn || savingSettings) return reply(res, 409, loggingIn ? "busy-login" : syncing ? "busy-sync" : "busy-settings"); // deploy.sh tells them apart
    loggingIn = true;
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    const ev = (name: string, data: unknown) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    const ping = setInterval(() => res.write(": ping\n\n"), 15_000); // keep the request (and therefore the CPU) alive for the whole login
    try {
      const who = await d.login({
        onQr: (url) => {
          ev("qr", { svg: renderSVG(url, { ecc: "M", border: 2 }), url }); // the web page
          ev("qr_text", { text: renderUnicodeCompact(url, { ecc: "M", border: 2 }), url }); // deploy.sh prints this in the terminal
        },
        onPin: (pin) => ev("pin", { pin }),
      });
      ev("progress", { text: "登入成功，正在做第一次同步（約 1 至 2 分鐘）…" });
      loggingIn = false; syncing = true;
      const exit = await d.runSync().catch(() => 1);
      ev("done", { displayName: who.displayName, syncExit: exit });
    } catch (e) {
      ev("fail", { message: briefError(e) });
    } finally {
      clearInterval(ping);
      loggingIn = false; syncing = false;
      res.end();
    }
  };

  return createServer(async (req, res) => {
    const path = (req.url ?? "").split("?")[0];
    try {
      if (path === "/health") {
        const hb = Number(await d.store.getState("heartbeat")) || null;
        const loggedIn = await isLoggedIn(d.store); // lets deploy.sh skip the QR step when already logged in
        return reply(res, 200, JSON.stringify({ ok: true, heartbeat: fmtTime(hb), logged_in: loggedIn }), "application/json");
      }
      if (path === "/tasks/sync") return await handleSync(req, res);
      if (path === "/mcp") {
        if (!tokenOk(req.headers.authorization, d.secrets.mcpToken)) return reply(res, 401, "", "text/plain", { "www-authenticate": "Bearer" });
        return await serveMcp(req, res, () => d.store);
      }
      const m = /^\/(mcp|login|settings)\/([^/]+)(\/.*)?$/.exec(path);
      if (m && m[1] === "mcp" && !m[3] && safeEq(m[2], d.secrets.mcpPathSecret)) return await serveMcp(req, res, () => d.store);
      if (m && m[1] === "login" && safeEq(m[2], d.secrets.loginSecret)) return await handleLogin(req, res, m[3] ?? "");
      if (m && m[1] === "settings" && safeEq(m[2], d.secrets.loginSecret)) { // same secret as the login page
        return await handleSettings({ store: d.store, busy: () => syncing || loggingIn || savingSettings, hold: (on) => { savingSettings = on; } }, req, res, m[3] ?? "", reply);
      }
      reply(res, 404, "not found");
    } catch (e) {
      console.error(`request failed: ${briefError(e)}`);
      if (!res.headersSent) reply(res, 500, "error");
    }
  });
}

const LOGIN_HTML = `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>LINE 助理：登入</title>
<style>
body{font-family:-apple-system,"Noto Sans TC",sans-serif;max-width:560px;margin:0 auto;padding:24px;line-height:1.7;color:#222}
h1{font-size:1.5rem} button,.btn{font-size:1.2rem;padding:14px 28px;border:0;border-radius:10px;background:#06c755;color:#fff;text-decoration:none}
#qr{display:grid;place-items:center} #qr svg{width:100%;max-width:320px;height:auto;margin:16px auto;background:#fff}
#pin{font-size:2.6rem;letter-spacing:.3em;text-align:center;margin:12px 0;font-weight:700}
.box{background:#f4f6f8;border-radius:10px;padding:14px 18px;margin:14px 0} .ok{background:#e6f7ec} .err{background:#fdeaea}
</style></head><body>
<h1>LINE 助理：登入</h1>
<div class="box">這一步會讓本服務以「平板（iPad）」的身分，唯讀地同步你的 LINE 訊息。它不會發送訊息，也不會把訊息標為已讀。登入期間請不要關閉這個頁面。</div>
<button id="go">開始登入</button>
<div id="out"></div>
<script>
const out=document.getElementById('out'),go=document.getElementById('go');
function box(html,cls){out.innerHTML='<div class="box '+(cls||'')+'">'+html+'</div>'}
go.onclick=()=>{
  go.disabled=true; go.style.display='none'; box('準備中，請稍候…');
  const es=new EventSource(location.pathname.replace(/\\/$/,'')+'/events');
  let done=false;
  es.addEventListener('qr',e=>{const d=JSON.parse(e.data);
    out.innerHTML='<div class="box">請用<b>手機的 LINE</b> 掃描下面的 QR 碼（LINE 首頁右上角的掃描圖示）。<br>如果你正在用手機看這個頁面，改按下面的按鈕。</div><div id="qr">'+d.svg+'</div><p style="text-align:center"><a class="btn" href="'+d.url+'">用這支手機的 LINE 開啟</a></p><div id="pinbox"></div>'});
  es.addEventListener('pin',e=>{const d=JSON.parse(e.data);
    const p=document.getElementById('pinbox'); if(p)p.innerHTML='<div class="box">手機上出現輸入視窗時，請輸入這組數字：</div><div id="pin">'+d.pin+'</div>'});
  es.addEventListener('progress',e=>{box(JSON.parse(e.data).text)});
  es.addEventListener('done',e=>{done=true;es.close();const d=JSON.parse(e.data);
    box('已完成。登入帳號：<b>'+d.displayName.replace(/[<>&]/g,'')+'</b><br>下一步：請到設定頁決定 AI 可以讀哪些聊天室（白名單或黑名單；設定之前，AI 讀不到任何聊天室）。之後會在不固定的時間自動同步（白天大多 6～35 分鐘一次、偶爾更久，深夜很少）。<p style="text-align:center"><a class="btn" href="'+location.pathname.replace('/login/','/settings/').replace(/\\/$/,'')+'">前往設定頁</a></p>','ok')});
  es.addEventListener('fail',e=>{done=true;es.close();box('登入沒有成功：'+JSON.parse(e.data).message.replace(/[<>&]/g,'')+'<br>請重新整理頁面再試一次。','err')});
  es.onerror=()=>{if(!done){es.close();box('連線中斷了。請重新整理頁面再試一次。','err')}};
};
</script></body></html>`;
