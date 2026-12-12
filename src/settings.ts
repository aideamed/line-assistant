// Settings page: the ONLY way to change which chats the AI may read (see allowlist.ts for why there is no MCP tool for it).
// GET /settings/<LOGIN_SECRET>               page
// POST /settings/<LOGIN_SECRET>/preview      {mids} -> what saving would change + a one-time token
// POST /settings/<LOGIN_SECRET>/save         {token} -> writes the list, deletes stored messages of chats that are not on it
//
// DECISION TABLE (server.ts holds three flags in one process; at most ONE is true at any time, Cloud Run runs max 1 instance)
//
//  trigger \ flag held      | none                          | syncing        | loggingIn      | savingSettings
//  -------------------------+-------------------------------+----------------+----------------+-----------------
//  POST /tasks/sync (sched) | run, hold syncing             | 409 busy       | 409 busy       | 409 busy
//  GET login/events         | hold loggingIn; after login   | 409 busy-sync  | 409 busy-login | 409 busy-settings
//                           | hold syncing for 1st sync     |                |                |
//  POST settings/preview    | read-only (only stores a token): answered in EVERY state
//  POST settings/save       | steps below                   | 409 busy       | 409 busy       | 409 busy
//                           |                               | (token kept, press Save again in a minute)
//
//  MODE (state list_mode, per chat decided ONLY by isReadable in allowlist.ts; the page always sends {mode, mids = ticked chats}):
//   allow: ticked = readable, new chats NOT readable | deny: ticked = NOT readable, new chats readable.
//   list \ mode          | allow                      | deny
//   empty                | nothing readable (+ hint)  | everything readable
//   preview / save plan  | add    = chats unreadable before and readable after (-> backfill queue)
//                        | remove = chats readable before and unreadable after
//                        | doomed = chats unreadable after that still have stored messages (-> purge_pending)
//                        Switching the mode alone therefore moves chats between those sets; the confirm window shows the numbers.
//   token                | bound to mode + list + saved_at: any change of those in between -> 409 on save
//
//  save, in this order (token = what the user confirmed in preview; one use)
//   S0 checks      busy flag -> 409 (token kept) | unknown / used / expired token -> 400 | allowlist changed since preview -> 409
//                  "設定已在別處變更" (token consumed). Nothing is written in any of these cases.
//   S1 hold flag   savingSettings = true (released in finally, whatever happens below)
//   S2 ONE atomic state write: allowlist + allowlist_saved_at + backfill_pending (queue += newly ticked chats, -= removed ones)
//                  + purge_pending (old pending + chats to purge, - chats ticked again) + last_message_at (recomputed over the readable chats only).
//                  Fails -> nothing changed (single doc / one SQLite transaction), answer 500, press Save again.
//                  From here on the AI cannot read the removed chats (MCP filters by the new list) and sync stops storing them.
//   S3 purge       delete stored messages chat by chat (Firestore batches of 400, counters kept right per batch), within SAVE_PURGE_MS;
//                  after each finished chat purge_pending is rewritten. Fails / runs out of time -> list + queue stay saved, the
//                  unfinished chats stay in purge_pending, answer 200 with purge_left > 0. The next save and the start of every sync
//                  run (within its budget) continue from purge_pending.
//   S4 answer      200 {added, removed, deleted_messages, purge_left, allowed}
//
//  failure after step | list saved | backfill queued | messages deleted      | what the user sees
//  S0 / S2            | no         | no              | no                     | error text, nothing changed
//  S3                 | yes        | yes             | partly (rest pending)  | "已儲存", purge_left chats still to delete
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { policyOf, readPolicy, type ListMode } from "./allowlist.ts";
import { briefError } from "./convert.ts";
import { fmtTime } from "./db.ts";
import { continuePurge, readPurgePending } from "./purge.ts";
import type { Store } from "./store.ts";

const TOKEN_TTL_MS = 10 * 60_000;
const SAVE_PURGE_MS = 40_000; // time the save request itself spends deleting; the rest is finished by the next save / sync run
const MAX_BODY = 1_000_000;

export interface SettingsDeps {
  store: Store;
  /** true while a sync / login / another save is running: saving then would race with it */
  busy(): boolean;
  /** held for the duration of a save */
  hold(on: boolean): void;
}

type Reply = (res: ServerResponse, code: number, body?: string, type?: string) => unknown;

// ponytail: tokens live in this process's memory (Cloud Run runs max 1 instance); a restart between preview and save just asks the user to press Save again
const tokens = new Map<string, { mode: ListMode; desired: string[]; expires: number; version: string }>();
/** what the stored list looked like when the preview was made: a save is only valid against that same list */
const versionOf = async (store: Store) => `${(await store.getState("list_mode")) ?? ""}|${(await store.getState("allowlist")) ?? ""}|${(await store.getState("allowlist_saved_at")) ?? ""}`;

/** Origin (or Referer) must be this very host: blocks a page on another site from posting to the settings URL */
export function sameOrigin(req: IncomingMessage): boolean {
  const from = (req.headers.origin as string | undefined) || (req.headers.referer as string | undefined);
  if (!from || !req.headers.host) return false;
  try { return new URL(from).host === req.headers.host; } catch { return false; }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) return null;
    chunks.push(c as Buffer);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

const readJsonList = async (st: Store, key: string): Promise<string[]> => {
  try { const v = JSON.parse((await st.getState(key)) || "[]"); return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; }
};
const json = (reply: Reply, res: ServerResponse, code: number, v: unknown) => reply(res, code, JSON.stringify(v), "application/json");

/** what the user ticked (only chats that really exist) and the mode they chose */
async function choiceFrom(store: Store, body: Record<string, unknown>): Promise<{ mode: ListMode; desired: string[] } | null> {
  if ((body.mode !== "allow" && body.mode !== "deny") || !Array.isArray(body.mids) || body.mids.length > 20_000 || !body.mids.every((m) => typeof m === "string")) return null;
  const known = new Set((await store.listDirectory()).map((c) => c.mid));
  return { mode: body.mode, desired: [...new Set(body.mids as string[])].filter((m) => known.has(m)) };
}

/** What saving would change. Everything is decided by Policy.readable (= isReadable): before vs after, over the known chats. */
async function plan(store: Store, mode: ListMode, desired: string[]) {
  const before = await readPolicy(store);
  const after = policyOf(mode, desired);
  const dir = await store.listDirectory(); // chat rows carry their stored-message counters: no per-chat count query
  const names = new Map(dir.map((c) => [c.mid, c.name]));
  const doomed = dir.filter((c) => !after.readable(c.mid) && c.message_count > 0).map((c) => [c.mid, c.message_count] as const).sort((a, b) => b[1] - a[1]);
  return {
    after, dir, modeChanged: before.mode !== mode, fromMode: before.mode,
    add: dir.filter((c) => !before.readable(c.mid) && after.readable(c.mid)).map((c) => c.mid), // become readable: queued for backfill
    remove: dir.filter((c) => before.readable(c.mid) && !after.readable(c.mid)).map((c) => c.mid), // stop being readable
    doomed: doomed.map(([mid]) => mid),
    doomedMessages: doomed.reduce((a, [, n]) => a + n, 0),
    top: doomed.slice(0, 10).map(([mid, count]) => ({ name: names.get(mid) || `（未命名）${mid.slice(0, 8)}`, count })),
  };
}

export async function handleSettings(d: SettingsDeps, req: IncomingMessage, res: ServerResponse, rest: string, reply: Reply): Promise<unknown> {
  if (rest === "") {
    if (req.method !== "GET") return reply(res, 405);
    const [dir, policy] = await Promise.all([d.store.listDirectory(), readPolicy(d.store)]);
    const data = {
      chats: dir.map((c) => ({ mid: c.mid, name: c.name, type: c.type, last: fmtTime(c.last_activity_at)?.slice(0, 16) ?? null })),
      mode: policy.mode,
      allowed: policy.list, // the ticked chats (readable in allow mode, excluded in deny mode)
    };
    return reply(res, 200, PAGE.replace("__DATA__", () => JSON.stringify(data).replace(/</g, "\\u003c")), "text/html; charset=utf-8");
  }
  if (rest !== "/preview" && rest !== "/save") return reply(res, 404);
  if (req.method !== "POST") return reply(res, 405);
  if (!sameOrigin(req) || !/^application\/json/i.test(req.headers["content-type"] ?? "")) return json(reply, res, 403, { error: "不接受這個來源的請求" });
  const body = await readJson(req);
  if (!body) return json(reply, res, 400, { error: "請求內容不正確" });

  if (rest === "/preview") {
    const choice = await choiceFrom(d.store, body);
    if (!choice) return json(reply, res, 400, { error: "請求內容不正確" });
    const p = await plan(d.store, choice.mode, choice.desired);
    const now = Date.now();
    for (const [k, v] of tokens) if (v.expires < now) tokens.delete(k);
    while (tokens.size >= 50) tokens.delete(tokens.keys().next().value!); // over the cap: drop the oldest only
    const token = randomBytes(24).toString("hex");
    tokens.set(token, { mode: choice.mode, desired: choice.desired, expires: now + TOKEN_TTL_MS, version: await versionOf(d.store) });
    return json(reply, res, 200, { mode: choice.mode, mode_changed: p.modeChanged, from_mode: p.fromMode, add: p.add.length, remove: p.remove.length, delete_messages: p.doomedMessages, top: p.top, token });
  }

  // save
  const t = typeof body.token === "string" ? tokens.get(body.token) : undefined;
  if (!t || t.expires < Date.now()) {
    if (typeof body.token === "string") tokens.delete(body.token);
    return json(reply, res, 400, { error: "這次的確認已使用過或已逾時，請重新按「儲存」。" });
  }
  if (d.busy()) return json(reply, res, 409, { error: "現在正在同步訊息，請 1 分鐘後再按「儲存」。" }); // token kept
  d.hold(true); // before any await: two saves cannot both get past the busy check
  tokens.delete(body.token as string); // one use only: a repeated send is refused
  try {
    if (t.version !== (await versionOf(d.store))) return json(reply, res, 409, { error: "設定已在別處變更，請重新按「儲存」。" });
    const p = await plan(d.store, t.mode, t.desired);
    const keepQueued = (await readJsonList(d.store, "backfill_pending")).filter((m) => p.after.readable(m));
    const queue = [...new Set([...keepQueued, ...p.add])]; // chats that just became readable are read from LINE next run
    const lastReadable = Math.max(0, ...p.dir.filter((c) => p.after.readable(c.mid)).map((c) => c.last_message_at ?? 0)); // newest message among readable chats
    const purge = [...new Set([...(await readPurgePending(d.store)), ...p.doomed])].filter((m) => !p.after.readable(m));
    await d.store.saveState({ // S2: one atomic write
      allowlist: JSON.stringify(t.desired), list_mode: t.mode, allowlist_saved_at: String(Date.now()),
      backfill_pending: JSON.stringify(queue), purge_pending: JSON.stringify(purge),
      last_message_at: lastReadable ? String(lastReadable) : "",
    });
    let deleted = 0, left = purge.length;
    try { // S3
      ({ deleted, left } = await continuePurge(d.store, { deadline: Date.now() + SAVE_PURGE_MS }));
    } catch (e) {
      console.error(`purge interrupted: ${briefError(e)}`); // the list is saved; the rest stays in purge_pending
      left = (await readPurgePending(d.store).catch(() => purge)).length;
    }
    console.error(`chat list saved: mode=${t.mode} ticked=${t.desired.length}, added=${p.add.length} removed=${p.remove.length} deletedMessages=${deleted} purgeLeft=${left}`);
    return json(reply, res, 200, { ok: true, mode: t.mode, added: p.add.length, removed: p.remove.length, deleted_messages: deleted, purge_left: left, readable: p.dir.filter((c) => p.after.readable(c.mid)).length });
  } finally { d.hold(false); }
}

const PAGE = `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>LINE 助理：設定可讀聊天室</title>
<style>
body{font-family:-apple-system,"Noto Sans TC",sans-serif;max-width:640px;margin:0 auto;padding:16px 16px 120px;line-height:1.6;color:#222}
h1{font-size:1.4rem;margin:8px 0}
.box{background:#f4f6f8;border-radius:10px;padding:12px 16px;margin:12px 0}
.ok{background:#e6f7ec}.err{background:#fdeaea}.warn{background:#fff6e0}
.mode{display:flex;gap:10px;align-items:flex-start;padding:12px;margin:8px 0;border:2px solid #dde;border-radius:10px}
.mode.on{border-color:#06c755;background:#f0fbf4}
.mode input{width:22px;height:22px;flex:none;margin-top:3px}
.mode b{font-size:1.05rem}.mode span{font-size:.9rem;color:#444}
input[type=search]{width:100%;box-sizing:border-box;font-size:1.05rem;padding:12px;border:1px solid #ccd;border-radius:10px}
.bar{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}
button{font-size:1rem;padding:10px 14px;border:1px solid #bbb;border-radius:10px;background:#fff}
#save{font-size:1.2rem;padding:14px 32px;border:0;background:#06c755;color:#fff}
#save:disabled{background:#9bd8b4}
label.row{display:flex;gap:12px;align-items:center;padding:12px 4px;border-bottom:1px solid #eee}
label.row input{width:24px;height:24px;flex:none}
.name{font-weight:600;word-break:break-all}.sub{font-size:.85rem;color:#666}
.tag{font-size:.75rem;background:#e8eef7;border-radius:6px;padding:1px 6px;margin-left:6px;font-weight:400}
.cbl{margin-left:auto;font-size:.8rem;color:#06803a;flex:none}
#foot{position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #ddd;padding:10px 16px;text-align:center}
</style></head><body>
<h1>設定 AI 可以讀哪些聊天室</h1>
<div class="box">請先選一種方式，再勾選聊天室。AI 讀不到的聊天室，已儲存的訊息會被刪除，也不會再儲存新訊息。</div>
<label class="mode" id="m-allow"><input type="radio" name="mode" value="allow"><div><b>白名單</b><br><span>只有打勾的聊天室，AI 才讀得到。之後新出現的聊天室預設不讀。</span></div></label>
<label class="mode" id="m-deny"><input type="radio" name="mode" value="deny"><div><b>黑名單</b><br><span>打勾的聊天室，AI 讀不到；其餘全部都讀得到。之後新出現的聊天室預設會被讀。</span></div></label>
<input type="search" id="q" placeholder="搜尋聊天室名稱">
<div class="bar"><button id="all">全選目前顯示的</button><button id="none">取消目前顯示的</button></div>
<div id="count" class="sub"></div>
<div id="hint"></div>
<div id="list"></div>
<div id="msg"></div>
<div id="foot"><button id="save">儲存</button></div>
<script type="application/json" id="data">__DATA__</script>
<script>
const D=JSON.parse(document.getElementById('data').textContent);
const sel=new Set(D.allowed);let mode=D.mode;
const $=id=>document.getElementById(id);
const label=c=>c.name||('（未命名）'+c.mid.slice(0,8));
const MODE={allow:'白名單',deny:'黑名單'};
function shown(){const k=$('q').value.trim().toLowerCase();return D.chats.filter(c=>!k||label(c).toLowerCase().includes(k))}
function render(){
  document.querySelector('input[value='+mode+']').checked=true;
  $('m-allow').className='mode'+(mode==='allow'?' on':'');$('m-deny').className='mode'+(mode==='deny'?' on':'');
  const list=$('list');list.textContent='';
  const rows=shown();
  if(!D.chats.length){const b=document.createElement('div');b.className='box';b.textContent='目前還沒有任何聊天室。請先完成 LINE 登入並等第一次同步（約 1 至 2 分鐘），再重新整理這個頁面。';list.append(b)}
  for(const c of rows){
    const row=document.createElement('label');row.className='row';
    const cb=document.createElement('input');cb.type='checkbox';cb.checked=sel.has(c.mid);
    cb.onchange=()=>{cb.checked?sel.add(c.mid):sel.delete(c.mid);count()};
    const box=document.createElement('div');
    const n=document.createElement('div');n.className='name';n.textContent=label(c);
    const tag=document.createElement('span');tag.className='tag';tag.textContent=c.type==='USER'?'個人':(c.type==='GROUP'||c.type==='ROOM')?'群組':'聊天室';n.append(tag);
    const s=document.createElement('div');s.className='sub';s.textContent=c.last?('最後活動：'+c.last):'沒有活動紀錄';
    const l=document.createElement('span');l.className='cbl';l.textContent=mode==='allow'?'給 AI 讀':'排除';
    box.append(n,s);row.append(cb,box,l);list.append(row);
  }
  count();
}
function count(){
  const total=D.chats.length,n=sel.size,f=$('q').value.trim()?'（目前顯示 '+shown().length+' 個）':'';
  $('count').textContent=mode==='allow'?('已勾選 '+n+' 個給 AI 讀，共 '+total+' 個聊天室'+f):('已排除 '+n+' 個，其餘都讀得到，共 '+total+' 個聊天室'+f);
  const h=$('hint');h.textContent='';
  if(mode==='allow'&&!n)h.append(hint('目前沒有勾選任何聊天室，AI 讀不到任何聊天室。'));
  if(mode==='deny'&&!n)h.append(hint('目前沒有排除任何聊天室，AI 讀得到全部聊天室。'));
}
function hint(t){const b=document.createElement('div');b.className='box warn';b.textContent=t;return b}
function note(t,cls){const m=$('msg');m.textContent='';const b=document.createElement('div');b.className='box '+(cls||'');b.textContent=t;m.append(b);b.scrollIntoView()}
document.querySelectorAll('input[name=mode]').forEach(r=>r.onchange=()=>{mode=r.value;render()});
$('q').oninput=render;
$('all').onclick=()=>{shown().forEach(c=>sel.add(c.mid));render()};
$('none').onclick=()=>{shown().forEach(c=>sel.delete(c.mid));render()};
async function post(path,body){
  const r=await fetch(location.pathname.replace(/\\/$/,'')+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const j=await r.json().catch(()=>({}));
  if(!r.ok)throw new Error(j.error||'發生問題，請稍後再試');
  return j;
}
$('save').onclick=async()=>{
  $('save').disabled=true;$('msg').textContent='';
  try{
    const p=await post('/preview',{mode,mids:[...sel]});
    if(!p.mode_changed&&!p.add&&!p.remove&&!p.delete_messages){note('沒有任何變更。');return}
    let t='方式：'+MODE[p.mode]+(p.mode_changed?'（原本是'+MODE[p.from_mode]+'）':'')+'。\\n將新增 '+p.add+' 個可讀的聊天室（會排進回補，開始讀取過去的訊息）、'+p.remove+' 個變成讀不到。\\n將刪除已存訊息 '+p.delete_messages+' 則。';
    if(p.top.length){t+='\\n\\n會刪除訊息的聊天室（最多列 10 個）：\\n'+p.top.map(x=>x.name+'：'+x.count+' 則').join('\\n')}
    t+='\\n\\n刪除後無法復原。確定要儲存嗎？';
    if(!confirm(t)){note('已取消，沒有改變任何設定。');return}
    const r=await post('/save',{token:p.token});
    note('已儲存（'+MODE[r.mode]+'）。目前有 '+r.readable+' 個聊天室可被 AI 讀取（新增 '+r.added+'、移除 '+r.removed+'，刪除已存訊息 '+r.deleted_messages+' 則）。新加入的聊天室會在之後幾次同步中陸續讀取過去的訊息（白天大多 6～35 分鐘一次，每次讀一小批）。'+(r.purge_left?' 還有 '+r.purge_left+' 個聊天室的已存訊息尚未刪完，系統會在下一次同步時接著刪（這段時間 AI 仍然讀不到它們）。':''),'ok');
  }catch(e){note('儲存失敗：'+e.message,'err')}
  finally{$('save').disabled=false}
};
render();
</script></body></html>`;
