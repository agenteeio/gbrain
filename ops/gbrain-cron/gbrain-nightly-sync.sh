#!/bin/bash
# GBrain Nightly Data Sync — runs all data source imports
#
# Runs nightly at 2am (1 hour before dream cycle at 3am).
# Imports fresh data from all sources so dream cycle has new material to process.
#
# Sources:
#   1. Close CRM (companies, contacts, deals)
#   2. Linear (issues, projects)
#   3. Gmail (threads from last 2 days)
#   4. Slack (messages from last 2 days)
#   5. LangSmith (run summaries from last day)
#   6. Google Calendar (meetings from last 7 days)
#   7. Codex CLI sessions (rollouts from last 2 days)
#
# Note: Obsidian sessions + Notion are handled by the hourly gbrain-sync.sh
#
# Usage: ~/bin/gbrain-nightly-sync.sh

set -u
set -o pipefail

GBRAIN="bun /Users/danielstojanovic/code/gbrain/src/cli.ts"
LOG_DIR="$HOME/.gbrain/logs"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/nightly-sync-$(date +%Y-%m-%d).log"

# Preflight — fail loudly if gbrain DB is unreachable. Without this, every
# import silently no-ops and the log reads "no changes" daily (see 2026-04-22
# → 2026-05-05 outage that hid for 13 days behind misleading cron logs).
PREFLIGHT_OUT=$($GBRAIN stats 2>&1)
PREFLIGHT_EXIT=$?
if [ $PREFLIGHT_EXIT -ne 0 ] || ! echo "$PREFLIGHT_OUT" | grep -q "Pages:"; then
  {
    echo "=== GBrain Nightly Sync: $(date) ==="
    echo "FATAL: gbrain preflight failed (exit=$PREFLIGHT_EXIT). Aborting before any import runs."
    echo "Output was:"
    echo "$PREFLIGHT_OUT"
    echo "Likely causes: local Postgres service down, pgvector missing, or ~/.gbrain/config.json stale."
  } | tee -a "$LOG_FILE" >&2
  exit 1
fi

run_import() {
  local name="$1"
  local script="$2"
  shift 2
  local env_vars=("$@")

  echo "" | tee -a "$LOG_FILE"
  echo "=== $name ===" | tee -a "$LOG_FILE"
  START=$(date +%s)

  # Set env vars for this import (guard empty array — macOS bash 3.2 + set -u
  # errors on "${empty[@]}", which previously killed the whole run at Close CRM)
  if [ "${#env_vars[@]}" -gt 0 ]; then
    for ev in "${env_vars[@]}"; do
      export "$ev"
    done
  fi

  if python3 "$script" >> "$LOG_FILE" 2>&1; then
    # Find the output dir from the script (always /tmp/<something>-markdown)
    local out_dir
    out_dir=$(grep "^Output:" "$LOG_FILE" | tail -1 | awk '{print $2}')
    if [ -n "$out_dir" ] && [ -d "$out_dir" ]; then
      local file_count
      file_count=$(find "$out_dir" -name "*.md" | wc -l | tr -d ' ')
      echo "$name: $file_count files, importing..." | tee -a "$LOG_FILE"
      if ! $GBRAIN import "$out_dir" --no-embed --workers 4 >> "$LOG_FILE" 2>&1; then
        echo "$name: IMPORT FAILED — leaving $out_dir in place for re-run" | tee -a "$LOG_FILE" >&2
      else
        rm -rf "$out_dir"
      fi
    else
      echo "$name: no output dir found" | tee -a "$LOG_FILE"
    fi
  else
    echo "$name: FAILED (check log)" | tee -a "$LOG_FILE"
  fi

  END=$(date +%s)
  echo "$name: done in $((END - START))s" | tee -a "$LOG_FILE"
}

{
  echo "=== GBrain Nightly Sync: $(date) ==="

  # 1. Close CRM — full re-sync
  run_import "Close CRM" "$HOME/bin/gbrain-import-close.py"

  # 2. Linear — full re-sync
  run_import "Linear" "$HOME/bin/gbrain-import-linear.py"

  # 3. Gmail — last 2 days
  run_import "Gmail" "$HOME/bin/gbrain-import-gmail.py" "GMAIL_DAYS_BACK=2"

  # 4. Slack — last 2 days
  run_import "Slack" "$HOME/bin/gbrain-import-slack.py" "SLACK_DAYS_BACK=2"

  # 5. LangSmith — last day
  run_import "LangSmith" "$HOME/bin/gbrain-import-langsmith.py" "LANGSMITH_DAYS_BACK=1"

  # 6. Google Calendar — last 7 days (catches new/changed events)
  run_import "Google Calendar" "$HOME/bin/gbrain-import-calendar.py"

  # 7. Codex CLI sessions — last 2 days
  run_import "Codex" "$HOME/bin/gbrain-import-codex.py" "CODEX_DAYS_BACK=2"

  # 8. Embed any stale chunks from all imports
  echo "" | tee -a "$LOG_FILE"
  echo "=== Embedding stale chunks ===" | tee -a "$LOG_FILE"
  STALE=$($GBRAIN stats 2>/dev/null | awk '/Chunks/{chunks=$2} /Embedded/{emb=$2} END{print chunks-emb}')
  if [ "$STALE" -gt 0 ]; then
    echo "Embedding $STALE stale chunks..." | tee -a "$LOG_FILE"
    $GBRAIN embed --stale >> "$LOG_FILE" 2>&1
    echo "Embedding done" | tee -a "$LOG_FILE"
  else
    echo "No stale chunks" | tee -a "$LOG_FILE"
  fi

  echo ""
  echo "=== Nightly Sync finished: $(date) ==="

} 2>&1 | tee -a "$LOG_FILE"

# Keep only last 14 days of nightly sync logs
find "$LOG_DIR" -name "nightly-sync-*.log" -mtime +14 -delete 2>/dev/null
