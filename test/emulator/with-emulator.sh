#!/bin/sh
# Start AWS Emulator, point the environment at it, run the given command, and stop the emulator.
#   test/emulator/with-emulator.sh npm run test:emulator
# Needs `aws-emulator` on the PATH (Linux only; on macOS use test/emulator/run-in-docker.sh).
set -eu

PORT="${EMULATOR_PORT:-9297}"
DIR="$HOME/.aws/emulator/$PORT"
LOG="${TMPDIR:-/tmp}/aws-emulator-$PORT.log"

aws-emulator -p "$PORT" --telemetry off >"$LOG" 2>&1 &
EMULATOR_PID=$!
trap 'kill "$EMULATOR_PID" 2>/dev/null || true' EXIT

# The emulator generates its CA certificate and credentials on startup.
for _ in $(seq 1 60); do
  if [ -f "$DIR/ca.pem" ] && NODE_EXTRA_CA_CERTS="$DIR/ca.pem" node -e \
    "fetch('https://127.0.0.1:$PORT/__admin/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" 2>/dev/null; then
    READY=1
    break
  fi
  sleep 1
done
if [ "${READY:-0}" != 1 ]; then
  echo "AWS Emulator did not become healthy; log follows" >&2
  cat "$LOG" >&2
  exit 1
fi

export AWS_ENDPOINT_URL="https://127.0.0.1:$PORT"
export AWS_SHARED_CREDENTIALS_FILE="$DIR/emulator_credentials"
export AWS_CONFIG_FILE="$DIR/config"
export AWS_CA_BUNDLE="$DIR/ca.pem"
# Node.js reads its extra CA certificates once at startup, so this has to be set before it starts.
export NODE_EXTRA_CA_CERTS="$DIR/ca.pem"
export AWS_EC2_METADATA_DISABLED=true
export AWS_REGION="${AWS_REGION:-ap-northeast-1}"
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE

status=0
"$@" || status=$?
if [ "$status" != 0 ]; then
  echo "--- last lines of the emulator log ($LOG)" >&2
  tail -n 30 "$LOG" >&2
fi
exit "$status"
