#!/usr/bin/env bash
# Sourced by deploy.sh. Renders the server's login SSE stream (read from stdin) in the terminal.
# Returns: 0 logged in (the 'progress' event already means the phone confirmed; the first sync is only running), 1 login failed,
# 2 stream ended before the login was confirmed (timeout / dropped), 3 another login is in progress, 4 the server is syncing right now, 5 the settings are being saved.

json_field() { # json_field '<json>' <field>  -> decoded value (newlines kept)
  python3 -c 'import json,sys; v=json.loads(sys.argv[1]).get(sys.argv[2], ""); print(v if isinstance(v, str) else json.dumps(v))' "$1" "$2"
}

render_login_stream() {
  local line event="" data="" have_data=0 result=2 text logged=0
  while IFS= read -r line || [[ -n "${line}" ]]; do
    line="${line%$'\r'}"
    if [[ -z "${line}" ]]; then # a blank line ends one SSE event
      if [[ ${have_data} -eq 1 ]]; then
        case "${event}" in
          qr_text)
            printf '\n請用手機的 LINE 掃描下面的 QR 碼（LINE 首頁右上角的掃描圖示）：\n\n%s\n\n' "$(json_field "${data}" text)" ;;
          pin)
            printf '\n┌────────────────────────────────────────┐\n   在手機的 LINE 輸入這個數字：  \033[1m%s\033[0m\n└────────────────────────────────────────┘\n\n' "$(json_field "${data}" pin)" ;;
          progress) # sent right after the login succeeded; keep reading so the request stays open while the first sync runs
            logged=1; printf '%s\n' "$(json_field "${data}" text)" ;;
          done)
            printf '\n已登入：%s\n' "$(json_field "${data}" displayName)"; return 0 ;;
          fail)
            printf '\n登入沒有成功：%s\n' "$(json_field "${data}" message)"; return 1 ;;
          *) ;; # qr (SVG for the web page) and anything else: ignore
        esac
      fi
      event=""; data=""; have_data=0
      continue
    fi
    case "${line}" in
      ":"*) ;;                                  # comment / keep-alive ping
      "event:"*) event="${line#event:}"; event="${event# }" ;;
      "data:"*) text="${line#data:}"; text="${text# }"
                if [[ ${have_data} -eq 1 ]]; then data+=$'\n'"${text}"; else data="${text}"; have_data=1; fi ;;
      "busy-sync") result=4 ;;
      "busy-settings") result=5 ;;                  # the server answers a second login attempt with one of these words
      "busy"|"busy-login") result=3 ;;
      *) ;;
    esac
  done
  if [[ ${logged} -eq 1 ]]; then
    printf '\n已登入 LINE。第一次同步還在背景進行，之後會在不固定的時間自動接續（白天大多 6～35 分鐘一次）。\n'
    return 0
  fi
  return "${result}"
}
