#!/bin/bash
cd "$(dirname "$0")" || exit 1

export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
nvm use 2>/dev/null

npx tsx src/scraper.ts >> logs/cron.log 2>&1
