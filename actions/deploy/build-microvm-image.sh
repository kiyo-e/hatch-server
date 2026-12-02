#!/usr/bin/env bash
# Build or update a per-PR MicroVM image (subsequent runs add a new version under the same image name).
#
# By default (`WRAP_RUN_HOOK=true`), this script automatically wraps `CONTAINER_IMAGE`—without
# modifying the application's own Dockerfile—with the single static `hatch-run-hook` binary (no
# Node.js, Ruby, or libc required in the base image), wires interactive shells and
# `/usr/local/bin/hatch-exec` so `AWS_SHELL_INGRESS` sessions (`rails console`, etc.) inherit
# runtime Config Vars, and enables the Lambda MicroVMs `/ready` + `/run` hooks on port 9000.
#
# Required env vars:
#   AWS_REGION          e.g. ap-northeast-1
#   IMAGE_NAME          Per-PR MicroVM image name (e.g. preview-pr-123)
#   CONTAINER_IMAGE     Base container image in the same account's ECR (pinned by digest)
#                       e.g. 123456789012.dkr.ecr.ap-northeast-1.amazonaws.com/app-preview@sha256:...
#   ARTIFACT_BUCKET     S3 bucket for the zipped Dockerfile artifact
#   BUILD_ROLE_ARN      IAM role used by Lambda MicroVMs builder (S3 read, ECR pull, CloudWatch Logs)
# Optional:
#   LOCAL_IMAGE         Local Docker image tag/ID to inspect Entrypoint/Cmd/User before falling back to ECR
#   WRAP_RUN_HOOK       Wrap image entrypoint with hatch-run-hook and enable /run hook (default: true)
#   HATCH_RUN_HOOK_BIN  Path to a prebuilt linux/arm64 hatch-run-hook binary (skips `go build`)
#   HATCH_RUN_HOOK_ARCH Target GOARCH when building from source (default: arm64)
#   HATCH_HOOK_PORT     Hook listener port when WRAP_RUN_HOOK=true (default: 9000)
#   HATCH_RUN_HOOK_TIMEOUT_SECONDS  /run hook timeout in seconds, 1-60 (default: 60)
#   ENVIRONMENT_JSON    JSON env vars for the image (optional; keep secrets in hatch Config Vars)
#   EGRESS_CONNECTOR    Egress network connector ARN for VPC database access
#   HOOKS_JSON          Explicit JSON lifecycle hooks config override for Lambda MicroVMs
#   MINIMUM_MEMORY_MIB  Minimum memory for the MicroVM in MiB (e.g. 2048)
#
# Outputs: writes image_arn and image_version to GITHUB_OUTPUT (or stdout outside GitHub Actions).
set -euo pipefail

: "${AWS_REGION:?}" "${IMAGE_NAME:?}" "${CONTAINER_IMAGE:?}" "${ARTIFACT_BUCKET:?}" "${BUILD_ROLE_ARN:?}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
IMAGE_ARN="arn:aws:lambda:${AWS_REGION}:${ACCOUNT}:microvm-image:${IMAGE_NAME}"
BASE_IMAGE_ARN="arn:aws:lambda:${AWS_REGION}:aws:microvm-image:al2023-1"
# Not ">> /dev/stdout": reopening stdout fails on Linux when it is a socket, as under a process that captures it.
emit_output() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$1" >> "$GITHUB_OUTPUT"; else echo "$1"; fi
}
WRAP_RUN_HOOK="${WRAP_RUN_HOOK:-true}"
HOOK_PORT="${HATCH_HOOK_PORT:-9000}"
RUN_HOOK_TIMEOUT="${HATCH_RUN_HOOK_TIMEOUT_SECONDS:-60}"
HOOK_ARCH="${HATCH_RUN_HOOK_ARCH:-arm64}"

inspect_container_config() {
  local target="${LOCAL_IMAGE:-$CONTAINER_IMAGE}"
  if command -v docker >/dev/null 2>&1 && docker image inspect "$target" >/dev/null 2>&1; then
    docker image inspect --format '{{json .Config}}' "$target"
    return 0
  fi
  if [ -n "${LOCAL_IMAGE:-}" ] && command -v docker >/dev/null 2>&1 && docker image inspect "$CONTAINER_IMAGE" >/dev/null 2>&1; then
    docker image inspect --format '{{json .Config}}' "$CONTAINER_IMAGE"
    return 0
  fi

  # Fallback: read the OCI image config JSON blob directly from ECR without pulling image layers.
  local ref="${CONTAINER_IMAGE#*/}"
  local repo image_id
  if [[ "$ref" == *@* ]]; then
    repo="${ref%@*}"
    image_id="imageDigest=${ref#*@}"
  elif [[ "$ref" == *:* ]]; then
    repo="${ref%:*}"
    image_id="imageTag=${ref#*:}"
  else
    repo="$ref"
    image_id="imageTag=latest"
  fi

  local manifest
  manifest="$(aws ecr batch-get-image --repository-name "$repo" --image-ids "$image_id" \
    --query 'images[0].imageManifest' --output text)"
  if jq -e '.manifests != null' >/dev/null 2>&1 <<<"$manifest"; then
    local child_digest
    child_digest="$(jq -r '(.manifests[] | select(.platform.architecture == "arm64" and .platform.os == "linux") | .digest) // .manifests[0].digest' <<<"$manifest" | head -n 1)"
    manifest="$(aws ecr batch-get-image --repository-name "$repo" --image-ids "imageDigest=${child_digest}" \
      --query 'images[0].imageManifest' --output text)"
  fi
  local config_digest config_url
  config_digest="$(jq -r '.config.digest' <<<"$manifest")"
  config_url="$(aws ecr get-download-url-for-layer --repository-name "$repo" --layer-digest "$config_digest" \
    --query downloadUrl --output text)"
  curl -fsSL "$config_url" | jq '.config'
}

build_or_copy_hook_binary() {
  local dest="$1"
  if [ -n "${HATCH_RUN_HOOK_BIN:-}" ]; then
    cp "$HATCH_RUN_HOOK_BIN" "$dest"
    return 0
  fi
  if [ -f "$SCRIPT_DIR/hatch-run-hook" ] && [ -x "$SCRIPT_DIR/hatch-run-hook" ]; then
    cp "$SCRIPT_DIR/hatch-run-hook" "$dest"
    return 0
  fi
  if [ -f "$SCRIPT_DIR/hatch-run-hook/main.go" ]; then
    if ! command -v go >/dev/null 2>&1; then
      echo "::error::go is required to build hatch-run-hook from source (or pass HATCH_RUN_HOOK_BIN)" >&2
      exit 1
    fi
    (cd "$SCRIPT_DIR/hatch-run-hook" && CGO_ENABLED=0 GOOS=linux GOARCH="$HOOK_ARCH" go build -trimpath -ldflags="-s -w" -o "$dest" .)
    return 0
  fi
  echo "::error::Could not locate hatch-run-hook binary or source (${SCRIPT_DIR}/hatch-run-hook/main.go)" >&2
  exit 1
}

# Add a metadata file (and optional runtime hook wrapper) via COPY so OCI images pushed by docker
# buildx always have a new layer (a Dockerfile with only FROM can fail with "An unknown error occurred.").
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
printf 'image=%s\ncommit=%s\n' "$CONTAINER_IMAGE" "${GITHUB_SHA:-}" > "$WORK/hatch-image.txt"

if [ "$WRAP_RUN_HOOK" = "true" ]; then
  img_cfg="$(inspect_container_config)"
  orig_user="$(jq -r '(.User // .user // "")' <<<"$img_cfg" | tr -d '\r\n')"
  orig_workdir="$(jq -r '(.WorkingDir // .workingDir // "")' <<<"$img_cfg" | tr -d '\r\n')"
  has_base_env="$(jq -r '((.Env // .env) // []) | any(.[]; tostring | startswith("ENV="))' <<<"$img_cfg")"
  combined_argv="$(jq -c '((.Entrypoint // .entrypoint) // []) + ((.Cmd // .cmd) // [])' <<<"$img_cfg")"

  if [ "$combined_argv" = "[]" ]; then
    echo "::error::Cannot wrap ${CONTAINER_IMAGE}: base image defines neither ENTRYPOINT nor CMD." >&2
    exit 1
  fi
  already_wrapped="$(jq -r '((.[0] // "") | tostring) == "/opt/hatch/hatch-run-hook"' <<<"$combined_argv")"

  build_or_copy_hook_binary "$WORK/hatch-run-hook"

  cat > "$WORK/hatch-env.sh" <<'EOF'
# Sourced by interactive shells (/etc/profile.d, /etc/bash.bashrc, $ENV) and hatch-exec.
if [ -r "${HATCH_ENV_FILE:-/tmp/hatch-runtime-env.sh}" ]; then
  . "${HATCH_ENV_FILE:-/tmp/hatch-runtime-env.sh}"
fi
EOF

  cat > "$WORK/hatch-exec" <<'EOF'
#!/bin/sh
set -e
if [ -r "${HATCH_ENV_FILE:-/tmp/hatch-runtime-env.sh}" ]; then
  . "${HATCH_ENV_FILE:-/tmp/hatch-runtime-env.sh}"
fi
if [ "$PWD" = "/" ] && [ -n "${HATCH_WORKDIR:-}" ] && [ -d "$HATCH_WORKDIR" ]; then
  cd "$HATCH_WORKDIR"
fi
if [ "$#" -eq 0 ]; then
  exec "${SHELL:-/bin/sh}" -i
fi
exec "$@"
EOF

  chmod 0755 "$WORK/hatch-run-hook" "$WORK/hatch-exec"
  chmod 0644 "$WORK/hatch-env.sh"

  {
    printf 'FROM %s\n' "$CONTAINER_IMAGE"
    printf 'USER root\n'
    printf 'COPY hatch-image.txt /etc/hatch-image.txt\n'
    printf 'COPY hatch-run-hook hatch-env.sh hatch-exec /opt/hatch/\n'
    printf 'RUN mkdir -p /usr/local/bin /etc/profile.d && \\\n'
    printf '    chmod 0755 /opt/hatch/hatch-run-hook /opt/hatch/hatch-exec && \\\n'
    printf '    cp /opt/hatch/hatch-exec /usr/local/bin/hatch-exec && \\\n'
    printf '    cp /opt/hatch/hatch-env.sh /etc/profile.d/hatch-env.sh && \\\n'
    printf '    chmod 0644 /etc/profile.d/hatch-env.sh && \\\n'
    printf '    if [ -f /etc/bash.bashrc ] && ! grep -q "hatch-env.sh" /etc/bash.bashrc; then \\\n'
    printf '      printf "\\n[ -r /etc/profile.d/hatch-env.sh ] && . /etc/profile.d/hatch-env.sh\\n" >> /etc/bash.bashrc; \\\n'
    printf '    fi\n'
    env_pairs=()
    if [ "$has_base_env" != "true" ]; then
      env_pairs+=("ENV=/etc/profile.d/hatch-env.sh")
    fi
    if [ -n "$orig_workdir" ]; then
      env_pairs+=("HATCH_WORKDIR=$(jq -cn --arg wd "$orig_workdir" '$wd')")
    fi
    if [ "$HOOK_PORT" != "9000" ]; then
      env_pairs+=("HATCH_HOOK_PORT=${HOOK_PORT}")
    fi
    if [ "${#env_pairs[@]}" -gt 0 ]; then
      printf 'ENV %s\n' "${env_pairs[*]}"
    fi
    if [ -n "$orig_user" ]; then
      printf 'USER %s\n' "$orig_user"
    fi
    if [ "$already_wrapped" != "true" ]; then
      printf 'ENTRYPOINT ["/opt/hatch/hatch-run-hook","--"]\n'
      printf 'CMD %s\n' "$combined_argv"
    fi
  } > "$WORK/Dockerfile"

  (cd "$WORK" && zip -q artifact.zip Dockerfile hatch-image.txt hatch-run-hook hatch-env.sh hatch-exec)

  if [ -z "${HOOKS_JSON:-}" ]; then
    HOOKS_JSON="$(jq -cn \
      --argjson port "$HOOK_PORT" \
      --argjson timeout "$RUN_HOOK_TIMEOUT" \
      '{
        port: $port,
        microvmImageHooks: { ready: "ENABLED", readyTimeoutInSeconds: 60 },
        microvmHooks: { run: "ENABLED", runTimeoutInSeconds: $timeout }
      }')"
  fi
else
  printf 'FROM %s\nCOPY hatch-image.txt /etc/hatch-image.txt\n' "$CONTAINER_IMAGE" > "$WORK/Dockerfile"
  (cd "$WORK" && zip -q artifact.zip Dockerfile hatch-image.txt)
fi

KEY="${IMAGE_NAME}/${GITHUB_SHA:-$(date +%s)}.zip"
aws s3 cp "$WORK/artifact.zip" "s3://${ARTIFACT_BUCKET}/${KEY}" >/dev/null

args=(
  --code-artifact "uri=s3://${ARTIFACT_BUCKET}/${KEY}"
  --base-image-arn "$BASE_IMAGE_ARN"
  --build-role-arn "$BUILD_ROLE_ARN"
  --description "preview ${IMAGE_NAME} ${GITHUB_SHA:-}"
)
[ -n "${ENVIRONMENT_JSON:-}" ] && args+=(--environment-variables "$ENVIRONMENT_JSON")
[ -n "${EGRESS_CONNECTOR:-}" ] && args+=(--egress-network-connectors "$EGRESS_CONNECTOR")
[ -n "${HOOKS_JSON:-}" ] && args+=(--hooks "$HOOKS_JSON")
[ -n "${MINIMUM_MEMORY_MIB:-}" ] && args+=(--resources "minimumMemoryInMiB=${MINIMUM_MEMORY_MIB}")

if aws lambda-microvms get-microvm-image --image-identifier "$IMAGE_ARN" >/dev/null 2>&1; then
  # update-microvm-image replaces all fields (PUT semantics) and builds a new version.
  aws lambda-microvms update-microvm-image --image-identifier "$IMAGE_ARN" "${args[@]}" >/dev/null
  echo "updating ${IMAGE_NAME}"
else
  aws lambda-microvms create-microvm-image --name "$IMAGE_NAME" "${args[@]}" >/dev/null
  echo "creating ${IMAGE_NAME}"
fi
emit_output "image_arn=${IMAGE_ARN}"

# Wait up to 30 minutes for the image build to finish.
for _ in $(seq 1 120); do
  sleep 15
  versions="$(aws lambda-microvms list-microvm-image-versions --image-identifier "$IMAGE_ARN" \
    --query 'items[].[imageVersion,state,status]' --output text | sort -V)"
  echo "$(date +%H:%M:%S) ${versions//$'\n'/ | }"
  grep -qE 'PENDING|IN_PROGRESS' <<<"$versions" || break
done

latest="$(tail -n 1 <<<"$versions")"
read -r version state status <<<"$latest"
if [ "$state" != "SUCCESSFUL" ]; then
  echo "::error::MicroVM image build ${IMAGE_NAME} ${version} ended in ${state}. See CloudWatch Logs /aws/lambda-microvms/${IMAGE_NAME}" >&2
  exit 1
fi
echo "built ${IMAGE_NAME} ${version} (${status})"
emit_output "image_version=${version}"
