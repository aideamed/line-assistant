#!/usr/bin/env bash
# 一鍵部署 LINE 助理到「你自己的」Google Cloud 專案。請在 Cloud Shell 裡執行：  bash deploy.sh
# 可重複執行：重跑 = 更新到最新版本（專案、網址、金鑰都會沿用）。
set -euo pipefail
cd "$(dirname "$0")"

# shellcheck disable=SC1091
source ./deploy.config
SERVICE="line-assistant"
JOB="line-assistant-sync"
LABEL="created-by=line-assistant"

say()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die()  { printf '\n\033[1;31m[出錯了]\033[0m %s\n\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "找不到指令 $1。請在 Google Cloud Shell 裡執行這個腳本。"; }
need gcloud; need openssl; need python3

# 1) 專案 ---------------------------------------------------------------------
say "步驟 1/8：準備專案"
PROJECT="$(gcloud config get-value project 2>/dev/null || true)"
if [[ -n "${PROJECT}" && "$(gcloud projects describe "${PROJECT}" --format='value(labels.created-by)' 2>/dev/null || true)" == "line-assistant" ]]; then
  echo "沿用既有專案：${PROJECT}"
else
  # 之前跑過但 Cloud Shell 重開、忘了選專案：找回本工具建的專案
  PROJECT="$(gcloud projects list --filter="labels.created-by=line-assistant AND lifecycleState=ACTIVE" --limit=1 --format='value(projectId)' 2>/dev/null || true)"
  if [[ -z "${PROJECT}" ]]; then
    PROJECT="line-assistant-$(openssl rand -hex 3)"
    echo "建立新專案：${PROJECT}（顯示名稱「LINE Assistant」）"
    gcloud projects create "${PROJECT}" --name="LINE Assistant" --labels="${LABEL}" --quiet \
      || die "建立專案失敗。若訊息提到「組織政策」或「配額」，請把這段訊息貼給提供者。"
  else
    echo "找回既有專案：${PROJECT}"
  fi
  gcloud config set project "${PROJECT}" --quiet
fi

# 2) 帳單 ---------------------------------------------------------------------
say "步驟 2/8：連結帳單帳戶"
if [[ "$(gcloud billing projects describe "${PROJECT}" --format='value(billingEnabled)' 2>/dev/null || true)" == "True" ]]; then
  echo "帳單已連結。"
else
  # shellcheck disable=SC1091
  source ./scripts/pick-billing.sh
  BILLING="$(pick_billing "${BILLING_ACCOUNT:-}")" || exit 1
  gcloud billing projects link "${PROJECT}" --billing-account="${BILLING}" --quiet >/dev/null 2>&1 \
    || die "連結帳單失敗。請聯絡提供者，請他把你的 Google 帳號加入「帳單使用者」（Billing Account User），加好後再重新執行 bash deploy.sh。"
  echo "已連結帳單。"
fi

# 3) API 與資料庫 ---------------------------------------------------------------
say "步驟 3/8：啟用服務、建立資料庫（第一次約 2 到 3 分鐘）"
gcloud services enable run.googleapis.com firestore.googleapis.com cloudscheduler.googleapis.com \
  cloudbuild.googleapis.com artifactregistry.googleapis.com --quiet
if ! gcloud firestore databases describe --database='(default)' >/dev/null 2>&1; then
  gcloud firestore databases create --location="${REGION}" --type=firestore-native --quiet \
    || die "建立資料庫失敗。請等 1 分鐘後重新執行 bash deploy.sh；若仍失敗，請把訊息貼給提供者。"
fi
# 查某個聊天室的訊息要用這個索引（資料庫是空的，建立只要幾秒）
# shellcheck disable=SC1091
source ./scripts/create-index.sh
create_index || die "建立資料庫索引失敗（上面是 Google 的訊息）。請等 1 分鐘後重新執行 bash deploy.sh；若仍失敗，請把訊息貼給提供者。"

PROJECT_NUMBER="$(gcloud projects describe "${PROJECT}" --format='value(projectNumber)')"
SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
# 新專案的預設服務帳號不一定有權限：明確給「建置」與「讀寫資料庫」（重複執行無害）
for ROLE in roles/cloudbuild.builds.builder roles/datastore.user; do
  gcloud projects add-iam-policy-binding "${PROJECT}" --member="serviceAccount:${SA}" --role="${ROLE}" --condition=None --quiet >/dev/null
done

# 4) 金鑰 ---------------------------------------------------------------------
# 選擇：放在 Cloud Run 的環境變數，不用 Secret Manager。
# 理由：這個專案只有你自己有權限（提供者零權限），能讀環境變數的人 = 能讀 Secret Manager 的人；
#       環境變數不需要多啟用一個服務與額外授權，重跑腳本也最單純。
say "步驟 4/8：產生（或沿用）金鑰"
# shellcheck disable=SC1091
source ./scripts/load-secrets.sh
load_secrets || exit 1

# 5) 部署 ---------------------------------------------------------------------
say "步驟 5/8：部署服務（約 3 到 5 分鐘，請不要關掉視窗）"
# 新專案剛啟用的服務權限要幾分鐘才生效，第一次部署常會先失敗：自動重試
for try in 1 2 3 4; do
  if gcloud run deploy "${SERVICE}" --source . --region="${REGION}" --quiet \
    --allow-unauthenticated --min-instances=0 --max-instances=1 --cpu=1 --memory=512Mi --timeout=300 \
    --set-env-vars="STORE=firestore,GOOGLE_CLOUD_PROJECT=${PROJECT},SYNC_SECRET=${SYNC_SECRET},MCP_TOKEN=${MCP_TOKEN},MCP_PATH_SECRET=${MCP_PATH_SECRET},LOGIN_SECRET=${LOGIN_SECRET}"; then
    break
  fi
  [[ ${try} -eq 4 ]] && die "部署失敗。請把上面最後幾行紅字貼給提供者；如果只是逾時，直接重新執行 bash deploy.sh。"
  echo "（第 ${try} 次沒成功，通常是新專案權限還在生效中，60 秒後自動重試…）"; sleep 60
done
URL="$(gcloud run services describe "${SERVICE}" --region="${REGION}" --format='value(status.url)')"

# 6) 排程 ---------------------------------------------------------------------
say "步驟 6/8：設定自動同步（不固定時間連 LINE）"
SCHED_ARGS=(--location="${REGION}" --schedule="* * * * *" --time-zone="Asia/Taipei" --uri="${URL}/tasks/sync"
  --http-method=POST --update-headers="X-Sync-Secret=${SYNC_SECRET}" --attempt-deadline=300s --max-retry-attempts=0 --quiet)
if gcloud scheduler jobs describe "${JOB}" --location="${REGION}" >/dev/null 2>&1; then
  gcloud scheduler jobs update http "${JOB}" "${SCHED_ARGS[@]}" >/dev/null
else
  gcloud scheduler jobs create http "${JOB}" "${SCHED_ARGS[@]//--update-headers/--headers}" >/dev/null
fi

# 7) LINE 登入 -----------------------------------------------------------------
say "步驟 7/8：登入 LINE（在這個視窗掃 QR 碼）"
# shellcheck disable=SC1091
source ./scripts/login-stream.sh
STATUS="$(curl -s --max-time 60 "${URL}/health" || true)"
LOGGED_IN="$(python3 -c 'import json,sys
try: print(json.loads(sys.argv[1]).get("logged_in", False))
except Exception: print(False)' "${STATUS}")"
if [[ "${LOGGED_IN}" == "True" ]]; then
  echo "已經登入過 LINE，略過這一步。"
else
  echo "等一下會出現 QR 碼。請拿出手機，打開 LINE，用右上角的掃描功能掃它（約 3 分鐘內有效）。"
  RC=0
  render_login_stream < <(curl -sN --max-time 240 "${URL}/login/${LOGIN_SECRET}/events" || true) || RC=$?
  case "${RC}" in
    0) ;;
    3) echo "另一個登入正在進行中。請等 2 分鐘，再重新執行 bash deploy.sh 就可以了。" ;;
    4) echo "伺服器正在同步訊息。請等 1 分鐘，再重新執行 bash deploy.sh 就可以了。" ;;
    5) echo "伺服器正在儲存設定。請等 1 分鐘，再重新執行 bash deploy.sh 就可以了。" ;;
    *) echo "這次沒有登入成功（可能是逾時沒掃）。沒關係，重新執行 bash deploy.sh 就會再出現一次 QR 碼。" ;;
  esac
fi

# 8) 結果 ---------------------------------------------------------------------
say "步驟 8/8：完成"
INFO="${HOME}/line-assistant-資訊.txt"
( umask 077
  cat > "${INFO}" <<INFOEOF
LINE 助理：資訊（這個檔案等同鑰匙，不要給別人）

Claude 網頁版連接器網址：
${URL}/mcp/${MCP_PATH_SECRET}

設定 AI 可以讀哪些聊天室（白名單或黑名單；第一次一定要設定，否則 AI 讀不到任何聊天室）：
${URL}/settings/${LOGIN_SECRET}

LINE 登入網頁（LINE 被登出時，用電腦打開它重新掃 QR）：
${URL}/login/${LOGIN_SECRET}

Claude Code 指令：
claude mcp add --transport http line-assistant ${URL}/mcp --header "Authorization: Bearer ${MCP_TOKEN}"

INFOEOF
)
chmod 600 "${INFO}"
cat <<MSG

┌──────────────────────────────────────────────────────────────┐

  Claude 連接器網址：

     ${URL}/mcp/${MCP_PATH_SECRET}

  到 Claude > 設定 > 連接器 > 新增自訂連接器，把上面這一整條貼上。
  這個網址等同鑰匙，不要給別人。

  設定 AI 可以讀哪些聊天室（白名單或黑名單）：${URL}/settings/${LOGIN_SECRET}
  （第一次一定要設定，否則 AI 讀不到任何聊天室）

└──────────────────────────────────────────────────────────────┘

其他資訊（LINE 登入網頁、Claude Code 指令，以及上面兩個網址）存在 ${INFO}
要更新版本時，重新執行 bash deploy.sh 即可。
MSG
