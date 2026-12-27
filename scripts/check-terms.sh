#!/usr/bin/env bash
# Runs inside the Sprite, once a day as the "check-terms" Automation. Exits 1 if any page could not be read.
cd /home/sprite/reelproof
DATA_DIR=/home/sprite/reelproof-data exec node --no-warnings dist/monitor-cli.js
