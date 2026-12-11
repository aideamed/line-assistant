#!/usr/bin/env bash
# shellcheck disable=SC2034  # the four secrets are read by deploy.sh
# Sourced by deploy.sh. load_secrets: sets SYNC_SECRET MCP_TOKEN MCP_PATH_SECRET LOGIN_SECRET (needs SERVICE and REGION).
# Re-use what the deployed service already has (changing them would break the Claude connector URL and the scheduler).
# New secrets are generated ONLY when the service is known not to exist; if it exists but its settings cannot be read, stop (return 1).
load_secrets() {
  local found envjson name value
  SYNC_SECRET=""; MCP_TOKEN=""; MCP_PATH_SECRET=""; LOGIN_SECRET=""
  if ! found="$(gcloud run services list --region="${REGION}" --filter="metadata.name=${SERVICE}" --format='value(metadata.name)' 2>/dev/null)"; then
    echo "查不到既有服務是否存在（可能是暫時性問題）。為避免換掉你的網址先停止，請重新執行 bash deploy.sh。" >&2
    return 1
  fi
  if [[ -n "${found}" ]]; then
    if ! envjson="$(gcloud run services describe "${SERVICE}" --region="${REGION}" --format=json 2>/dev/null)"; then
      echo "讀不到既有設定，為避免換掉你的網址先停止，請重新執行 bash deploy.sh。" >&2
      return 1
    fi
    if ! envjson="$(python3 -c '
import json,sys
for e in json.load(sys.stdin)["spec"]["template"]["spec"]["containers"][0].get("env",[]):
    if e["name"] in ("SYNC_SECRET","MCP_TOKEN","MCP_PATH_SECRET","LOGIN_SECRET"): print(e["name"] + "\t" + e.get("value",""))' <<<"${envjson}" 2>/dev/null)"; then
      echo "讀不到既有設定，為避免換掉你的網址先停止，請重新執行 bash deploy.sh。" >&2
      return 1
    fi
    while IFS=$'\t' read -r name value; do
      if [[ -n "${value}" ]]; then printf -v "${name}" '%s' "${value}"; fi # python only emits the four known names
    done <<<"${envjson}"
  fi
  for name in SYNC_SECRET MCP_TOKEN MCP_PATH_SECRET LOGIN_SECRET; do
    if [[ -z "${!name}" ]]; then printf -v "${name}" '%s' "$(openssl rand -hex 24)"; fi
  done
}
