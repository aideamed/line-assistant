#!/usr/bin/env bash
# Sourced by deploy.sh. create_index: the composite index get_messages needs (messages: chat_mid asc, created_at desc).
# "Already exists" is fine; any other error is retried (INDEX_RETRY_SECONDS apart, 3 tries) and then reported, because without the index
# get_messages fails later for the user. Returns 1 after printing the last gcloud message.
create_index() {
  local try out wait="${INDEX_RETRY_SECONDS:-20}"
  for try in 1 2 3; do
    if out="$(gcloud firestore indexes composite create --collection-group=messages \
      --field-config=field-path=chat_mid,order=ascending --field-config=field-path=created_at,order=descending --quiet 2>&1)"; then
      return 0
    fi
    if [[ "${out}" == *ALREADY_EXISTS* ]]; then return 0; fi
    if [[ ${try} -lt 3 ]]; then
      echo "（建立索引沒成功，${wait} 秒後重試第 $((try + 1)) 次…）" >&2
      sleep "${wait}"
    fi
  done
  printf '%s\n' "${out}" >&2
  return 1
}
