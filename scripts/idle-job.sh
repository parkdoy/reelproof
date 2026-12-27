#!/usr/bin/env bash
# Runs inside the Sprite: a 75 s job that logs a timestamp every 5 s.
# Usage: setsid -f idle-job.sh <new log file>
set -euo pipefail
log=$1
if [ -e "$log" ]; then
  echo "log already exists: $log" >&2
  exit 1
fi
for i in $(seq 1 15); do
  echo "$i $(date +%s)" >> "$log"
  sleep 5
done
echo "done $(date +%s)" >> "$log"
