#!/usr/bin/env bash
# Register a built MicroVM image with hatch and write its Config Vars.
#
# hatch stops the MicroVM of the previous image; the next request boots the new one.
#
# Config Vars come in two kinds, each as a JSON object of string values:
#   VARS_JSON / SECRETS_JSON            written on every deploy
#   SEED_VARS_JSON / SEED_SECRETS_JSON  written only for keys the environment does not have yet
#                                       (as a readable var or as a secret), so a value changed in
#                                       the Admin UI survives the next deploy
# A key in VARS_JSON or SECRETS_JSON wins over a seed of the same name.
#
# Required env vars: API_BASE_URL, CI_WEBHOOK_SECRET, ENV_ID, IMAGE_ARN
# Optional: METADATA_JSON (title, branch, commitSha, sourceUrl, author; cut to the lengths hatch accepts)
#
# Outputs: writes env_existed (true / false) to GITHUB_OUTPUT (or stdout outside GitHub Actions).
set -euo pipefail

: "${API_BASE_URL:?}" "${CI_WEBHOOK_SECRET:?}" "${ENV_ID:?}" "${IMAGE_ARN:?}"

# An empty input means "nothing"; anything else must be a JSON object of strings.
object_input() {
  local name="$1" value="${!1:-}"
  if [ -z "${value//[[:space:]]/}" ]; then
    echo '{}'
    return 0
  fi
  if ! jq -ce 'if type == "object" and all(.[]; type == "string") then . else error("not an object of strings") end' \
    <<<"$value" 2>/dev/null; then
    # The value may hold secrets: name the input, never print it.
    echo "::error::${name} must be a JSON object whose values are all strings" >&2
    exit 1
  fi
}

vars="$(object_input VARS_JSON)"
secrets="$(object_input SECRETS_JSON)"
seed_vars="$(object_input SEED_VARS_JSON)"
seed_secrets="$(object_input SEED_SECRETS_JSON)"
# A key that is written on every deploy wins over a seed of the same name, of either kind:
# hatch rejects a key given both as a var and as a secret.
always_keys="$(jq -cn --argjson vars "$vars" --argjson secrets "$secrets" '($vars + $secrets) | keys')"
seed_vars="$(jq -c --argjson always "$always_keys" 'with_entries(select(.key as $k | $always | index($k) | not))' <<<"$seed_vars")"
seed_secrets="$(jq -c --argjson always "$always_keys" 'with_entries(select(.key as $k | $always | index($k) | not))' <<<"$seed_secrets")"
metadata="$(object_input METADATA_JSON | jq -c '
  {title: 256, branch: 256, commitSha: 64, sourceUrl: 512, author: 128} as $limits
  | with_entries(select(.key as $k | $limits | has($k)) | .key as $k | .value |= .[0:$limits[$k]])')"

# hatch answers with the readable Config Vars and their values: keep every response in a file, out of the log.
res="$(mktemp)"
trap 'rm -f "$res"' EXIT
hatch_api() {
  local method="$1" path="$2"
  curl -sS -o "$res" -w '%{http_code}' -X "$method" "${API_BASE_URL%/}/api/envs/${ENV_ID}/${path}" \
    -H "Content-Type: application/json" \
    -H "X-CI-Secret: ${CI_WEBHOOK_SECRET}" \
    ${3:+--data-binary @-} <<<"${3:-}"
}
fail() {
  echo "::error::hatch $1 failed (HTTP $2): $(jq -r '.error // empty' "$res" 2>/dev/null)" >&2
  exit 1
}

status="$(hatch_api GET config)"
case "$status" in
  404)
    # First deploy: everything goes in with the registration.
    env_existed=false
    body="$(jq -cn --arg image "$IMAGE_ARN" --argjson metadata "$metadata" \
      --argjson vars "$seed_vars" --argjson moreVars "$vars" \
      --argjson secrets "$seed_secrets" --argjson moreSecrets "$secrets" '
      {imageIdentifier: $image}
      + (if $metadata == {} then {} else {metadata: $metadata} end)
      + (($vars + $moreVars) as $v | if $v == {} then {} else {config: $v} end)
      + (($secrets + $moreSecrets) as $s | if $s == {} then {} else {secrets: $s} end)')"
    patch='{}'
    ;;
  200)
    # Registering with Config Vars would replace all of them, so register the image alone
    # and add only what is missing or meant to be written every time.
    env_existed=true
    body="$(jq -cn --arg image "$IMAGE_ARN" --argjson metadata "$metadata" '
      {imageIdentifier: $image} + (if $metadata == {} then {} else {metadata: $metadata} end)')"
    patch="$(jq -c --argjson vars "$vars" --argjson secrets "$secrets" \
      --argjson seedVars "$seed_vars" --argjson seedSecrets "$seed_secrets" '
      ((.vars // {} | keys) + (.secrets // [])) as $have
      | def missing: with_entries(select(.key as $k | $have | index($k) | not));
      (($seedVars | missing) + $vars) as $v
      | (($seedSecrets | missing) + $secrets) as $s
      | (if $v == {} then {} else {vars: $v} end) + (if $s == {} then {} else {secrets: $s} end)' "$res")"
    ;;
  *) fail "config" "$status" ;;
esac

status="$(hatch_api POST register "$body")"
[ "$status" = "200" ] || fail "register" "$status"
echo "registered ${ENV_ID}"

if [ "$patch" != '{}' ]; then
  status="$(hatch_api PATCH config "$patch")"
  [ "$status" = "200" ] || fail "config update" "$status"
  echo "updated Config Vars: $(jq -r '[(.vars // {} | keys[]), (.secrets // {} | keys[])] | join(", ")' <<<"$patch")"
fi
# Not ">> /dev/stdout": reopening stdout fails on Linux when it is a socket, as under a process that captures it.
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "env_existed=${env_existed}" >> "$GITHUB_OUTPUT"
else
  echo "env_existed=${env_existed}"
fi
