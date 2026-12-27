#!/usr/bin/env bash
# Runs inside the Sprite. Installs dependencies and builds the uploaded release.
set -euo pipefail
cd /home/sprite/reelproof
npm ci --no-audit --no-fund
npm run build
if ! command -v ffprobe >/dev/null; then
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg >/dev/null
fi
node --version
ffprobe -version | head -1
