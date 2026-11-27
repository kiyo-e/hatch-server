#!/usr/bin/env bash
# Run the emulator tests in a throwaway container. AWS Emulator only ships for Linux, so this is
# the way to run them on macOS. The emulator package is downloaded once into .cache/.
# With TEST_DATABASE_URL set, hatch keeps its state in that PostgreSQL server instead of SQLite
# (the address has to be reachable from inside the container).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
IMAGE="node:$(cut -d. -f1 "$ROOT/.nvmrc")-slim"
ARCH="$(docker run --rm "$IMAGE" dpkg --print-architecture)"
CACHE="$ROOT/.cache/aws-emulator"
PACKAGE="$CACHE/aws-emulator_${ARCH}.deb"

if [ ! -f "$PACKAGE" ]; then
  mkdir -p "$CACHE"
  echo "Downloading AWS Emulator ($ARCH)..."
  curl -fSL --progress-bar -o "$PACKAGE.part" \
    "https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/latest/aws-emulator_${ARCH}.deb"
  mv "$PACKAGE.part" "$PACKAGE"
fi

docker run --rm \
  -v "$ROOT":/app:ro -v "$PACKAGE":/tmp/aws-emulator.deb:ro \
  -w /app -e HOME=/tmp/home -e npm_config_cache=/tmp/npm-cache -e npm_config_update_notifier=false \
  ${TEST_DATABASE_URL:+-e TEST_DATABASE_URL} \
  "$IMAGE" sh -c '
    set -e
    mkdir -p "$HOME"
    dpkg -i /tmp/aws-emulator.deb >/dev/null
    aws-emulator -v | head -n 1
    exec test/emulator/with-emulator.sh npm run test:emulator
  '
