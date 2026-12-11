#!/usr/bin/env bash
# Sourced by deploy.sh. pick_billing [PREFILLED_ID]: prints the chosen billing account ID on stdout, talks to the user on stderr.
# Returns 1 (after explaining in plain words) when the user's Google account has no usable billing account.
pick_billing() {
  local prefilled="${1:-}" ids=() names=() id name i choice
  while IFS=$'\t' read -r id name; do
    if [[ -n "${id}" ]]; then ids+=("${id}"); names+=("${name}"); fi
  done < <(gcloud billing accounts list --filter=open=true --format='value(name.basename(),displayName)' 2>/dev/null || true)

  if [[ ${#ids[@]} -eq 0 ]]; then
    printf '%s\n' "你的 Google 帳號沒有可用的帳單帳戶。" \
      "請聯絡提供者把你加為帳單使用者，或到 https://console.cloud.google.com/billing 建一個（需要信用卡）。" \
      "弄好之後，再執行一次 bash deploy.sh。" >&2
    return 1
  fi
  if [[ -n "${prefilled}" ]]; then
    for i in "${!ids[@]}"; do
      if [[ "${ids[${i}]}" == "${prefilled}" ]]; then
        printf '使用預先指定的帳單帳戶：%s（%s）\n' "${names[${i}]}" "${ids[${i}]}" >&2
        echo "${ids[${i}]}"; return 0
      fi
    done
    echo "預先指定的帳單帳戶不在你可用的清單裡，改由你自己選。" >&2
  fi
  if [[ ${#ids[@]} -eq 1 ]]; then
    printf '使用帳單帳戶：%s（%s）\n' "${names[0]}" "${ids[0]}" >&2
    echo "${ids[0]}"; return 0
  fi
  echo "你有多個帳單帳戶，請輸入要使用的編號：" >&2
  for i in "${!ids[@]}"; do printf '  %d) %s（%s）\n' "$((i + 1))" "${names[${i}]}" "${ids[${i}]}" >&2; done
  while true; do
    printf '編號 [1-%d]：' "${#ids[@]}" >&2
    if ! read -r choice; then echo "沒有收到輸入，請重新執行 bash deploy.sh 並選擇編號。" >&2; return 1; fi
    if [[ "${choice}" =~ ^[0-9]+$ ]] && (( choice >= 1 && choice <= ${#ids[@]} )); then
      echo "${ids[$((choice - 1))]}"; return 0
    fi
    echo "請輸入 1 到 ${#ids[@]} 之間的數字。" >&2
  done
}
