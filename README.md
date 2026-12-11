# line-assistant: personal LINE read-only mirror + MCP

[![Open in Cloud Shell](https://gstatic.com/cloudssh/images/open-btn.svg)](https://shell.cloud.google.com/cloudshell/editor?cloudshell_git_repo=https://github.com/aideamed/line-assistant&cloudshell_tutorial=tutorial.md)

**Four steps (about 10 minutes):**

1. Click the **Open in Cloud Shell** button above and sign in with your Google account.
2. Run `bash deploy.sh` in the terminal (click "Authorize" if asked).
3. Scan the **LINE QR code** the script prints in the same terminal with your phone's LINE app.
4. Paste the **one URL** printed at the end into Claude (Settings > Connectors > Add custom connector).

Your messages stay in the Firestore database of your own Google Cloud project; the code only reads from LINE.
**We recommend turning on 2-step verification (MFA) for your Google account: this project's security is your Google account's security.**
Details: "Cloud Run edition" below.


Mirrors **one person's** personal LINE account (1:1 and groups, not OpenChat) into SQLite and exposes it read-only to
AI tools through a Remote MCP. One deployment = one person; several people run as several fully separate deployments.

- `sync` (container `line-sync`): logs in as an iPad secondary device (LINEJS, `IOSIPAD`), backfills recent messages,
  then listens for new ones. The only LINE-side write is `NOTIFICATION_DISABLED_WITH_SUB` -> false (so the phone keeps
  getting push notifications). A test scans `src/` and fails on any send / read-receipt / reaction / leave / invite / kick API.
- `mcp` (container `line-mcp`): Streamable HTTP, stateless, Bearer token. Opens only the SQLite dir, read-only. It never
  imports linejs and cannot see the LINE token file.
- Tools: `list_chats`, `get_messages`, `search_messages`, `sync_status`. Times are Asia/Taipei. Tool descriptions say that
  message text is data, not instructions.

## Local dev

```sh
npm ci
npm run typecheck
npm test                 # node --test, no network, no LINE login
```

Node 24 runs the TypeScript directly (type stripping); there is no build step.

## Local trial on a Mac (`sync once`)

`sync once` is the cron/serverless-friendly mode: one bounded pass (50 s max), no long-lived connection. It logs in from
the saved token, checks the notification setting (every run), then asks LINE for everything after the stored operation
revision (`talk.sync`) and stores new messages. Progress (`talk_revision`, `talk_global_rev`, `talk_individual_rev`) is saved
only after each batch's rows are written, so a crash just re-reads that batch (dedup by message id).

```sh
npm ci
export STATE_DIR=~/.config/aidea/line-personal      # created 700 by `sync login`; must stay 700
node src/main.ts sync login                         # QR in the terminal; scan with the phone, enter the PIN, confirm the display name
node src/main.ts sync once                          # first run: directory + backfill; later runs: only new operations
node src/main.ts sync once                          # run again / from cron; exit 0 ok, 1 error, 3 AUTH_REVOKED
MCP_TOKEN=dev PORT=8771 node src/main.ts mcp serve # optional: query it, sync_status shows the last run
sqlite3 $STATE_DIR/db/line.db "select key,value from sync_state"
```

First run vs. later runs: with no saved revision, `once` asks from revision 0; the server answers with a full-sync
response whose `nextRevision` becomes the starting point, and every chat is queued for a recent-message backfill (the queue
is resumable: if 50 s run out, the rest continues in the next run). A later full-sync response means a gap (too long between
runs): `last_gap_at` is set and all chats are backfilled again. Recorded in `sync_state` and shown by `sync_status`:
`last_run_at`, `last_run_ms`, `ops_count`, `new_messages`, `last_run_gap`, `last_gap_at`, `talk_revision`, `backfill_left`.
Do not run two `once` at the same time; overlapping runs are safe for the data (dedup) but waste LINE calls.

## Operations

- `sync_status` (MCP) or the `sync_state` table: `heartbeat` (last time LINE confirmed the session, written every minute),
  `last_message_at`, `last_error`. A stale heartbeat means the sync is down.
- Reconnects use exponential backoff (5s to 5min); recent messages are backfilled again after every reconnect, deduped by message id.
- If LINE rejects the token (`last_error = AUTH_REVOKED`, e.g. the iPad device was logged out from the phone), `line-sync`
  exits with code 3. `restart: on-failure` restarts it, but it then makes no LINE request and only waits until
  `line-storage.json` holds a different token. Fix: run `sync login` again; the waiting service resumes by itself.
- Logs contain only counts, 8-char mid prefixes and error class names; never tokens or message text.
- `BACKFILL_COUNT` (default 100): recent messages per chat fetched on each (re)connect. Older history is not fetched.

## Known risks

- **Unofficial protocol.** LINEJS reimplements LINE's private API; LINE can change it or lock accounts without notice.
  Use only with the account owner's informed consent.
- **Takes the iPad slot.** A LINE account has one iPad/tablet device; the mirror occupies it, and logging in on a real
  iPad logs the mirror out (then AUTH_REVOKED above).
- **History before login may be unreadable.** A newly registered device may not get the E2EE keys for earlier
  encrypted messages. Those rows are stored with `text = NULL` and the encrypted chunks kept in `raw_json` (not searchable).
  E2EE keys are registered by the QR login itself.
- Edited / unsent messages are not tracked (first copy wins); media is stored as metadata only, not files.
- The SQLite file and the token file are the whole secret surface: keep the dirs at 700 and back them up like credentials.

## Cloud Run edition (Google Cloud, one project per person)

One Cloud Run service `line-assistant` (asia-east1, request-based billing, min 0 / max 1 instance, 1 vCPU / 512 MiB) with Firestore:

| Route | Purpose |
| --- | --- |
| `POST /tasks/sync` | Cloud Scheduler every 5 min, header `X-Sync-Secret`; runs `sync once` (50 s budget). 403 on a wrong secret, 409 if one is already running. |
| `/mcp/<MCP_PATH_SECRET>` | MCP for Claude web custom connectors (the URL is the key). |
| `/mcp` + `Authorization: Bearer <MCP_TOKEN>` | MCP for Claude Code. |
| `GET /login/<LOGIN_SECRET>/events` | The same login as an SSE stream: events `qr` (SVG), `qr_text` (half-block QR for terminals), `pin`, `progress`, `done`, `fail`. `deploy.sh` reads this and prints the QR in the terminal. |
| `GET /login/<LOGIN_SECRET>` | Chinese login page; the QR/PIN are pushed over SSE and the whole login (and the first sync) happens inside that one request, because with request-based billing CPU is throttled once the response ends. Wrong secret = 404. |
| `GET /health` | `{ok, heartbeat, logged_in}` only. |

`STORE=firestore` (default for `main.ts server`): collections `chats`, `contacts`, `messages` (doc id = message id, dedup in a transaction),
`state/main` (revision cursor, backfill queue, run stats), `secrets/line-storage` (linejs token + E2EE keys in one doc, one map entry per key, only changed keys are written; token written
through at once, `reqseq` only flushed at the end of a run). `STORE=sqlite` stays for local dev (the Docker edition is not part of this repo).
`search_messages` on Firestore scans the newest `MAX_SCAN` (default 2,000) messages in memory and reports the scope it covered;
narrow with `chat_mid` / `since`. `get_messages` needs the composite index (`chat_mid`, `created_at desc`); `deploy.sh` creates it.

Deploy: in Cloud Shell, `bash deploy.sh` (idempotent; re-run = update; the final screen prints only the connector URL, the other URLs and the Claude Code command go to `~/line-assistant-資訊.txt`, mode 600). The provider fills `BILLING_ACCOUNT` in `deploy.config` first and
adds the owner's Google account as *Billing Account User*. Secrets live in Cloud Run env vars (only the project owner can read them).

### Tests

```sh
npm run typecheck
node --test test/*.test.ts                     # Firestore tests are skipped without an emulator
docker run -d --name fsemu -p 127.0.0.1:8086:8086 gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators \
  gcloud emulators firestore start --host-port=0.0.0.0:8086
FIRESTORE_EMULATOR_HOST=127.0.0.1:8086 node --test test/firestore.test.ts
```
