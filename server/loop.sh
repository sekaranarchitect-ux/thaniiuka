#!/usr/bin/env bash
# Runs the bot every BOT_INTERVAL_SECONDS and saves results to GitHub every BOT_PUSH_MINUTES.
INTERVAL=${BOT_INTERVAL_SECONDS:-60}
PUSH_EVERY=$(( ${BOT_PUSH_MINUTES:-5} * 60 ))
last_push=0
cd "$(dirname "$0")/.."
while true; do
  start=$(date +%s)
  git pull --rebase --quiet 2>/dev/null || { git rebase --abort 2>/dev/null; git pull --quiet --no-rebase -X ours 2>/dev/null || true; }
  timeout 300 node src/bot.js || echo "run failed, retrying next round"
  now=$(date +%s)
  if [ $(( now - last_push )) -ge $PUSH_EVERY ]; then
    git add data SUMMARY.md 2>/dev/null
    if ! git diff --cached --quiet; then
      git commit -q -m "Paper bot (server) $(date -u +%Y-%m-%dT%H:%MZ)"
      for i in 1 2 3; do git pull --rebase --quiet && git push --quiet && break; sleep 5; done
    fi
    last_push=$now
  fi
  took=$(( $(date +%s) - start ))
  [ $took -lt $INTERVAL ] && sleep $(( INTERVAL - took ))
done
